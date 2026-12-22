import { afterEach, beforeEach, expect, test } from "vitest";
import { CalDavClient, decode, isICloudUrl } from "../src/calendar/caldav.ts";
import { FakeCalDav } from "./fake-caldav.ts";
import { december, ics } from "./helpers.ts";

const creds = { appleId: "me@example.com", appPassword: "aaaa-bbbb-cccc-dddd" };
const event = ics(["SUMMARY:A & B", "DTSTART;TZID=Europe/Prague:20261214T090000", "DURATION:PT1H"]);
const code = (c: string) => expect.objectContaining({ code: c });
let fake: FakeCalDav, client: CalDavClient;
const local = (url: URL) => url.hostname === "127.0.0.1";

beforeEach(async () => {
  fake = new FakeCalDav();
  const baseUrl = await fake.start();
  fake.addCalendar("home", { name: "Дом & сад", isDefault: true });
  fake.addCalendar("shared", { name: "Shared", writable: false });
  fake.addCalendar("tasks", { name: "Tasks", components: ["VTODO"] });
  client = new CalDavClient(creds, { baseUrl, isAllowedHost: local, retryDelayMs: 1 });
});
afterEach(() => fake.stop());
const home = () => `${fake.url}/123/calendars/home/`;

test("lists event calendars with access and default", async () => {
  expect(await client.listCalendars()).toEqual([
    { id: home(), name: "Дом & сад", color: "#FF2968", readOnly: false, isDefault: true },
    { id: `${fake.url}/123/calendars/shared/`, name: "Shared", color: "#FF2968", readOnly: true, isDefault: false },
  ]);
});

test("discovers calendars through a redirect and keeps the method", async () => {
  fake.redirectTo = `${fake.url}/root/`;
  expect(await client.listCalendars()).toHaveLength(2);
  expect(fake.seen.slice(0, 2).map((s) => [s.method, s.path])).toEqual([["PROPFIND", "/"], ["PROPFIND", "/root/"]]);
});

test("refuses to send credentials to a foreign host", async () => {
  const other = new FakeCalDav();
  const url = await other.start();
  fake.redirectTo = url.replace("127.0.0.1", "localhost") + "/";
  await expect(client.verify()).rejects.toThrowError(code("NETWORK"));
  expect(other.seen).toEqual([]);
  await other.stop();
});

test("only https iCloud addresses are allowed", () => {
  const ok = (u: string) => isICloudUrl(new URL(u));
  expect(ok("https://caldav.icloud.com/")).toBe(true);
  expect(ok("https://p72-caldav.icloud.com:443/")).toBe(true);
  expect(ok("http://caldav.icloud.com/")).toBe(false);
  expect(ok("https://icloud.com.evil.example/")).toBe(false);
  expect(ok("https://evilicloud.com/")).toBe(false);
  expect(ok("https://caldav.icloud.com:8443/")).toBe(false);
});

test.each([401, 403])("%i during discovery means AUTH", async (status) => {
  fake.intercept = (_r, res) => (res.writeHead(status).end(), true);
  await expect(client.verify()).rejects.toThrowError(code("AUTH"));
});

test("creates, reads, updates and deletes", async () => {
  const created = await client.createObject(home(), "uid/1", event);
  expect(created.url.startsWith(home())).toBe(true);
  expect(await client.getObject(created.url)).toEqual(created);
  const changed = await client.updateObject(created.url, created.etag, event.replace("A & B", "C"));
  expect(changed.etag).not.toBe(created.etag);
  expect((await client.queryObjects(home(), december))[0]!.ics).toContain("SUMMARY:C");
  await client.deleteObject(changed.url, changed.etag);
  await expect(client.getObject(created.url)).rejects.toThrowError(code("NOT_FOUND"));
});

test("query covers a day more on each side, for all-day events in other zones", async () => {
  await client.queryObjects(home(), december);
  expect(fake.seen.at(-1)!.body).toContain('start="20261129T230000Z" end="20270101T230000Z"');
});

test("re-reads the object when the server sends no ETag", async () => {
  fake.sendEtagOnPut = false;
  expect((await client.createObject(home(), "u", event)).etag).toMatch(/^"e\d+"$/);
});

test("stale ETag means CONFLICT and changes nothing", async () => {
  const etag = fake.put("home", "a.ics", event);
  fake.put("home", "a.ics", event.replace("A & B", "Phone"));
  await expect(client.updateObject(home() + "a.ics", etag, event)).rejects.toThrowError(code("CONFLICT"));
  await expect(client.deleteObject(home() + "a.ics", etag)).rejects.toThrowError(code("CONFLICT"));
  expect((await client.getObject(home() + "a.ics")).ics).toContain("Phone");
});

test("writing to a read-only calendar means READ_ONLY", async () => {
  await expect(client.createObject(`${fake.url}/123/calendars/shared/`, "u", event)).rejects.toThrowError(code("READ_ONLY"));
});

test("retries reads twice on 503", async () => {
  fake.intercept = (_r, res) => (res.writeHead(503).end(), true);
  await expect(client.getObject(home() + "a.ics")).rejects.toThrowError(code("NETWORK"));
  expect(fake.seen).toHaveLength(3);
});

test("never retries writes: a lost connection means WRITE_UNKNOWN", async () => {
  fake.intercept = (r, res) => r.method === "PUT" && (res.destroy(), true);
  await expect(client.createObject(home(), "u", event)).rejects.toThrowError(code("WRITE_UNKNOWN"));
  expect(fake.writes()).toHaveLength(1);
});

test("a write answered with 5xx is also WRITE_UNKNOWN", async () => {
  fake.intercept = (r, res) => r.method === "PUT" && (res.writeHead(502).end(), true);
  await expect(client.createObject(home(), "u", event)).rejects.toThrowError(code("WRITE_UNKNOWN"));
  expect(fake.writes()).toHaveLength(1);
});

test("a successful write survives a failed re-read", async () => {
  fake.sendEtagOnPut = false;
  fake.intercept = (r, res) => r.method === "GET" && (res.writeHead(503).end(), true);
  await expect(client.createObject(home(), "u", event)).resolves.toMatchObject({ etag: "" });
});

test("error messages do not contain the password", async () => {
  const wrong = new CalDavClient({ ...creds, appPassword: "zzzz-zzzz-zzzz-zzzz" }, { baseUrl: fake.url, isAllowedHost: local, retryDelayMs: 1 });
  const dead = new CalDavClient(creds, { baseUrl: "http://127.0.0.1:1", isAllowedHost: local, retryDelayMs: 1 });
  for (const [c, password] of [[wrong, "zzzz-zzzz-zzzz-zzzz"], [dead, creds.appPassword]] as const) {
    const error = await c.verify().catch((e) => e);
    const text = `${error.message}${error.stack}${JSON.stringify(error)}${String(error.cause)}`;
    expect(text).not.toContain(password);
    expect(text).not.toContain(Buffer.from(`${creds.appleId}:${password}`).toString("base64"));
  }
});

// Found by the final review.
test("a create answered with 412 is unknown, not a conflict: the first attempt may have been saved", async () => {
  fake.intercept = (r, res) => r.method === "PUT" && (res.writeHead(412).end(), true);
  await expect(client.createObject(home(), "u", event)).rejects.toThrowError(code("WRITE_UNKNOWN"));
});
test("an unreadable reply is an error, not an empty calendar", async () => {
  fake.intercept = (r, res) => r.method === "REPORT" && (res.writeHead(200).end("<html><body>Sign in</body></html>"), true);
  await expect(client.queryObjects(home(), december)).rejects.toThrowError(code("NETWORK"));
});

test("numeric references outside Unicode do not break reading", () => {
  expect(decode("a &#x110000; b &#99999999999; c &#x1F600; &amp; &lt;")).toBe("a &#x110000; b &#99999999999; c \u{1F600} & <");
});

test("text in a CDATA block is taken as written and cannot add fields", async () => {
  const data = ics(["SUMMARY:A &amp; B", "DTSTART:20261214T090000Z", "DESCRIPTION:hi&#10;LOCATION:fake"]);
  const reply = (body: string) => `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/123/calendars/home/x.ics</href><propstat><prop><getetag>"1"</getetag><calendar-data>${body}</calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`;
  const [head, tail] = [data.slice(0, 60), data.slice(60)];
  for (const body of [`<![CDATA[${data}]]>`, `\n<![CDATA[${head}]]><![CDATA[${tail}]]>\n`]) {
    fake.intercept = (r, res) => r.method === "REPORT" && (res.writeHead(207).end(reply(body)), true);
    const [object] = await client.queryObjects(home(), december);
    expect(object!.ics.replace(/\r/g, "").trim()).toBe(data.replace(/\r/g, "").trim());
  }
});

test("a refusal because of too many requests is not a wrong request", async () => {
  fake.intercept = (r, res) => r.method === "PUT" && (res.writeHead(429).end(), true);
  await expect(client.createObject(home(), "u", event)).rejects.toThrowError(code("NETWORK"));
  expect(fake.writes()).toHaveLength(1);
});
