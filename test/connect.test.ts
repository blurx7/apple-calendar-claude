import http from "node:http";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Credentials } from "../src/calendar/caldav.ts";
import { CalendarError } from "../src/calendar/types.ts";
import { ConnectServer } from "../src/connect/server.ts";

const APP = "abcd-efgh-ijkl-mnop";
let saved: Credentials | null, verified: Credentials[], opened: string[], failure: Error | undefined, server: ConnectServer;
const make = (ttlMs?: number) => new ConnectServer({
  store: { load: async () => saved, save: async (c) => void (saved = c), clear: async () => void (saved = null) },
  verify: async (c) => { verified.push(c); if (failure) throw failure; },
  openBrowser: (url) => void opened.push(url),
  ttlMs,
});
beforeEach(() => { saved = null; verified = []; opened = []; failure = undefined; server = make(); });
afterEach(() => server.stop());

const submit = (url: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) => {
  const u = new URL(url);
  return fetch(new URL("/connect", u), {
    method: "POST", headers: { Origin: u.origin, ...headers },
    body: new URLSearchParams({ token: u.searchParams.get("token")!, appleId: "me@example.com", password: APP, ...fields }),
  });
};
const raw = (url: string, headers: http.OutgoingHttpHeaders) => new Promise<number>((resolve, reject) =>
  http.get(url, { headers }, (r) => { r.resume(); resolve(r.statusCode!); }).on("error", reject));

test("opens a loopback page once and reuses the live link", async () => {
  const url = await server.start();
  expect(new URL(url).hostname).toBe("127.0.0.1");
  expect(await server.start()).toBe(url);
  expect(opened).toEqual([url, url]);
  const page = await fetch(url);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("https://account.apple.com");
});

test("saves only after verify succeeds, then the link is dead", async () => {
  const url = await server.start();
  const done = await submit(url);
  expect(done.status).toBe(200);
  expect(saved).toEqual({ appleId: "me@example.com", appPassword: APP });
  await new Promise((r) => setTimeout(r, 50));
  await expect(fetch(url)).rejects.toThrow();
  expect(await server.start()).not.toBe(url);
});

test("rejected sign-in saves nothing and can be tried again", async () => {
  const url = await server.start();
  failure = new CalendarError("AUTH", "no");
  const reply = await submit(url);
  expect(reply.status).toBe(400);
  expect(saved).toBeNull();
  failure = undefined;
  expect((await submit(url)).status).toBe(200);
  expect(saved).not.toBeNull();
});

test("the password is never echoed and the Apple ID is escaped", async () => {
  const url = await server.start();
  failure = new CalendarError("AUTH", "no");
  const html = await (await submit(url, { appleId: '"><script>x</script>' })).text();
  expect(html).not.toContain(APP);
  expect(html).not.toContain("<script>");
  expect(html).toContain("&quot;&gt;&lt;script&gt;");
});

test("accepts the password with spaces or without dashes", async () => {
  await submit(await server.start(), { password: "  ABCD efgh ijklmnop " });
  expect(saved!.appPassword).toBe(APP);
});

test("a main Apple password is rejected before it goes anywhere", async () => {
  const reply = await submit(await server.start(), { password: "MyRealPassw0rd!" });
  expect(reply.status).toBe(400);
  expect(verified).toEqual([]);
});

test("wrong token, foreign Origin, foreign Host and missing Origin are refused", async () => {
  const url = await server.start();
  expect((await fetch(url.replace(/token=.{5}/, "token=xxxxx"))).status).toBe(403);
  expect((await submit(url, { token: "nope" })).status).toBe(403);
  expect((await submit(url, {}, { Origin: "https://evil.example" })).status).toBe(403);
  expect((await submit(url, {}, { Origin: "null" })).status).toBe(403);
  expect(await raw(url, { Host: "evil.example" })).toBe(403);
  expect(verified).toEqual([]);
});

test("an expired link says so and a new one is issued", async () => {
  server = make(30);
  const url = await server.start();
  await new Promise((r) => setTimeout(r, 45));
  expect((await fetch(url)).status).toBe(410);
  expect((await submit(url)).status).toBe(410);
  expect(await server.start()).not.toBe(url);
});

test("oversized requests are cut off", async () => {
  const url = await server.start();
  const status = await submit(url, { appleId: "x".repeat(100_000) }).then((r) => r.status, () => 413);
  expect(status).toBe(413);
  expect(verified).toEqual([]);
});

test("sends protective headers", async () => {
  const { headers } = await fetch(await server.start());
  expect(headers.get("content-security-policy")).toMatch(/default-src 'none'.*form-action 'self'.*frame-ancestors 'none'/);
  expect(headers.get("referrer-policy")).toBe("same-origin");
  expect(headers.get("cache-control")).toBe("no-store");
  expect(headers.get("x-content-type-options")).toBe("nosniff");
});

test("picks Russian for a Russian browser, otherwise English", async () => {
  const url = await server.start();
  const page = async (lang: string) => (await fetch(url, { headers: { "Accept-Language": lang } })).text();
  expect(await page("ru-RU,ru;q=0.9,en;q=0.8")).toContain("Это страница плагина, а не Apple. Не вводите основной пароль Apple ID.");
  expect(await page("cs,ru;q=0.5")).toContain("This page belongs to the plugin, not to Apple. Do not enter your main Apple ID password.");
});

// Found by the final review.
test("parallel requests open one page", async () => {
  const urls = await Promise.all([server.start(), server.start(), server.start()]);
  expect(new Set(urls).size).toBe(1);
  expect(opened).toHaveLength(1);
});

test("without reopen a live page is not opened in another tab", async () => {
  const urls: string[] = [];
  const server = new ConnectServer({ store: { load: async () => null, save: async () => {}, clear: async () => {} }, verify: async () => {}, openBrowser: (url) => urls.push(url) });
  const url = await server.start(false);
  expect(await server.start(false)).toBe(url);
  expect(urls).toHaveLength(1);
  await server.start();
  expect(urls).toEqual([url, url]);
  await server.stop();
});
