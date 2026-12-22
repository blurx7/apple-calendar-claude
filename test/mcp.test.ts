import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CalDavClient, type Credentials } from "../src/calendar/caldav.ts";
import { CalendarService } from "../src/calendar/service.ts";
import { CalendarError, type ErrorCode } from "../src/calendar/types.ts";
import { createServer, HINTS } from "../src/mcp/tools.ts";
import { FakeCalDav } from "./fake-caldav.ts";
import { daily5, ics, PRAGUE } from "./helpers.ts";

const URL_ = "http://127.0.0.1:5000/?token=t";
let fake: FakeCalDav, saved: Credentials | null, client: Client, opened: number, made: number, outputs: string[], newer: () => Promise<string | undefined>, checks: number, unreadable: boolean;

beforeEach(async () => {
  fake = new FakeCalDav();
  const baseUrl = await fake.start();
  fake.addCalendar("home", { name: "Home", isDefault: true });
  saved = { appleId: "me@example.com", appPassword: fake.password };
  opened = made = 0;
  outputs = [];
  checks = 0;
  unreadable = false;
  newer = async () => undefined;
  const server = createServer({
    store: { load: async () => { if (unreadable) throw new CalendarError("STORAGE", "x"); return saved; }, save: async (c) => void (saved = c), clear: async () => void (saved = null) },
    connect: { start: async () => (opened++, URL_) },
    makeService: (c) => (made++, new CalendarService(new CalDavClient(c, { baseUrl, isAllowedHost: () => true, retryDelayMs: 1 }), PRAGUE, () => new Date("2026-12-13T10:00:00Z"))),
    timezone: PRAGUE,
    newerVersion: () => (checks++, newer()),
    now: () => new Date("2026-12-13T10:00:00Z"),
  });
  client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterEach(async () => {
  for (const text of outputs) expect(text).not.toContain(fake.password);
  await client.close();
  await fake.stop();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[]).map((c) => c.text).join("\n");
  outputs.push(text);
  return { text, isError: result.isError === true, json: () => JSON.parse(text) };
}
const dinner = { title: "Dinner", start: "2026-12-18T19:00" };

test("lists exactly eleven tools with annotations", async () => {
  const { tools } = await client.listTools();
  const kind = (t: (typeof tools)[number]) => (t.annotations?.readOnlyHint ? "read" : t.annotations?.destructiveHint ? "destructive" : "safe");
  expect(Object.fromEntries(tools.map((t) => [t.name, kind(t)]))).toEqual({
    connect: "safe", disconnect: "destructive", list_calendars: "read", list_events: "read", search_events: "read", get_event: "read", find_free_time: "read",
    create_event: "safe", update_event: "destructive", move_event: "destructive", delete_event: "destructive",
  });
});

test("not connected: opens the connect page and returns its address", async () => {
  saved = null;
  const result = await call("list_events");
  expect(result.isError).toBe(true);
  expect(result.text).toContain(URL_);
  expect(opened).toBe(1);
  expect(fake.seen).toEqual([]);
});

test("connecting later works without a restart", async () => {
  const creds = saved;
  saved = null;
  await call("list_calendars");
  saved = creds;
  expect((await call("list_calendars")).json().calendars[0].name).toBe("Home");
});

test("rejected password offers reconnecting, keeps the saved details and reads them again", async () => {
  saved = { appleId: "me@example.com", appPassword: "zzzz-zzzz-zzzz-zzzz" };
  const result = await call("list_events");
  expect(result.isError).toBe(true);
  expect(result.text).toContain("connect");
  expect(saved).not.toBeNull();
  saved = { appleId: "me@example.com", appPassword: fake.password };
  expect((await call("list_events")).isError).toBe(false);
});

test("connect reports a working connection and opens the page for a broken one", async () => {
  expect((await call("connect")).text).toContain("me@example.com");
  expect(opened).toBe(0);
  fake.password = "qqqq-qqqq-qqqq-qqqq";
  expect((await call("connect")).text).toContain(URL_);
  expect(opened).toBe(1);
});

test("connect with switch_account opens the page even when connected", async () => {
  expect((await call("connect", { switch_account: true })).text).toContain(URL_);
});

test("disconnect clears the details and mentions revoking", async () => {
  expect((await call("disconnect")).text).toContain("account.apple.com");
  expect(saved).toBeNull();
  expect((await call("list_events")).text).toContain(URL_);
});

test("every error code has an actionable hint", async () => {
  const codes: ErrorCode[] = ["NOT_CONNECTED", "AUTH", "NETWORK", "WRITE_UNKNOWN", "READ_ONLY", "NOT_FOUND", "CONFLICT", "SCOPE_REQUIRED", "ATTENDEES_CONFIRM", "CALENDAR_REQUIRED", "INVALID"];
  for (const c of codes) expect(HINTS[c].length).toBeGreaterThan(10);
  const result = await call("get_event", { event_id: "garbage" });
  expect(result).toMatchObject({ isError: true });
  expect(result.text).toContain("INVALID");
  expect(result.text).toContain(HINTS.INVALID);
});

test("unexpected failures do not leak details", async () => {
  fake.intercept = () => { throw new CalendarError("INVALID", "x"); };
  saved = { get appleId(): string { throw new Error("secret detail"); }, appPassword: "" };
  const result = await call("list_events");
  expect(result.isError).toBe(true);
  expect(result.text).not.toContain("secret detail");
});

test("lists today plus a week by default, with times marked", async () => {
  fake.put("home", "a.ics", ics(daily5));
  fake.put("home", "b.ics", ics(["SUMMARY:Off", "DTSTART;VALUE=DATE:20261214"]));
  fake.put("home", "c.ics", ics(["SUMMARY:Past", "DTSTART;TZID=Europe/Prague:20261212T090000", "DURATION:PT1H"]));
  fake.put("home", "d.ics", ics(["SUMMARY:Last", "DTSTART;TZID=Europe/Prague:20261219T230000", "DURATION:PT1H"]));
  fake.put("home", "e.ics", ics(["SUMMARY:Later", "DTSTART;TZID=Europe/Prague:20261220T090000", "DURATION:PT1H"]));
  const { events } = (await call("list_events")).json();
  expect(events.map((e: { title: string }) => e.title)).toEqual(["Off", "Last"]);
  for (const e of events) expect(e.all_day === true || typeof e.timezone === "string").toBe(true);
  expect(events[0]).toMatchObject({ all_day: true, start: "2026-12-14", end: "2026-12-14" });
  expect(events[1]).toMatchObject({ start: "2026-12-19T23:00", end: "2026-12-20T00:00", timezone: PRAGUE });
});

test("a period given as dates includes the last day", async () => {
  fake.put("home", "a.ics", ics(daily5));
  expect((await call("list_events", { from: "2026-12-08", to: "2026-12-09" })).json().events).toHaveLength(2);
});

test("long notes are shortened in lists and complete in get_event", async () => {
  fake.put("home", "a.ics", ics(["SUMMARY:N", "DTSTART;TZID=Europe/Prague:20261214T090000", `DESCRIPTION:${"я".repeat(2000)}`]));
  const [event] = (await call("list_events")).json().events;
  expect(event.notes.length).toBeLessThan(400);
  expect(event.notes_shortened).toBe(true);
  expect((await call("get_event", { event_id: event.event_id })).json().notes).toHaveLength(2000);
});

test("creates with sensible defaults, updates and deletes", async () => {
  const created = (await call("create_event", dinner)).json();
  expect(created.event).toMatchObject({ title: "Dinner", start: "2026-12-18T19:00", end: "2026-12-18T20:00", timezone: PRAGUE, calendar: "Home" });
  const { event_id, version } = created.event;
  const updated = (await call("update_event", { event_id, version, start: "2026-12-18T18:00", location: "Cafe" })).json();
  expect(updated.event).toMatchObject({ start: "2026-12-18T18:00", end: "2026-12-18T19:00", location: "Cafe" });
  const stale = await call("delete_event", { event_id, version });
  expect(stale.text).toContain("CONFLICT");
  expect((await call("delete_event", { event_id, version: updated.event.version })).json()).toEqual({ deleted: true });
});

test("all-day events and recurrence", async () => {
  const { event } = (await call("create_event", {
    title: "Trip", start: "2026-12-14", end: "2026-12-16", reminder_minutes: [900], recurrence: { frequency: "yearly", count: 3 },
  })).json();
  expect(event).toMatchObject({ all_day: true, start: "2026-12-14", end: "2026-12-16", reminder_minutes: [900], recurrence: { frequency: "yearly", count: 3 } });
});

test("a new time without a zone stays in the event's own zone", async () => {
  const { event } = (await call("create_event", { ...dinner, timezone: "America/New_York" })).json();
  const updated = (await call("update_event", { event_id: event.event_id, version: event.version, start: "2026-12-18T20:00" })).json();
  expect(updated.event).toMatchObject({ start: "2026-12-18T20:00", timezone: "America/New_York" });
});

test("an update with nothing to change is refused", async () => {
  const { event } = (await call("create_event", dinner)).json();
  expect((await call("update_event", { event_id: event.event_id, version: event.version })).text).toContain("INVALID");
});

test("a changed account is used from the very next call", async () => {
  await call("list_calendars");
  saved = { appleId: "other@example.com", appPassword: fake.password };
  expect((await call("list_calendars")).text).toContain("AUTH");
  saved = null;
  expect((await call("list_calendars")).text).toContain("NOT_CONNECTED");
});

test("reuses the connection between calls", async () => {
  await call("list_calendars");
  await call("list_calendars");
  expect(made).toBe(1);
});

// Found by the final review.
test("a new end is taken in the zone in which the end is shown", async () => {
  fake.put("home", "f.ics", ics(["SUMMARY:Flight", "DTSTART;TZID=Europe/Prague:20261218T100000", "DTEND;TZID=America/New_York:20261218T130000"]));
  const [event] = (await call("list_events")).json().events;
  expect(event).toMatchObject({ end: "2026-12-18T13:00", end_timezone: "America/New_York" });
  const updated = (await call("update_event", { event_id: event.event_id, version: event.version, end: "2026-12-18T14:00" })).json();
  expect(updated.event).toMatchObject({ start: "2026-12-18T10:00", timezone: PRAGUE, end: "2026-12-18T14:00", end_timezone: "America/New_York" });
});

test("travel time is passed both ways and cleared with null", async () => {
  const { event } = (await call("create_event", { ...dinner, travel_minutes: 30 })).json();
  expect(event.travel_minutes).toBe(30);
  const updated = (await call("update_event", { event_id: event.event_id, version: event.version, travel_minutes: null })).json().event;
  expect(updated.travel_minutes).toBeUndefined();
});
test("move_event moves an event and shows its new calendar", async () => {
  fake.addCalendar("work", { name: "Work" });
  const { event } = (await call("create_event", dinner)).json();
  const work = (await call("list_calendars")).json().calendars.find((c: { name: string }) => c.name === "Work").calendar_id;
  const moved = (await call("move_event", { event_id: event.event_id, version: event.version, calendar_id: work })).json().event;
  expect(moved).toMatchObject({ title: "Dinner", calendar: "Work" });
  expect((await call("list_events", { from: "2026-12-18", to: "2026-12-18" })).json().events).toHaveLength(1);
});

test("every reminder comes with the time at which it goes off", async () => {
  const times = async (args: Record<string, unknown>) => (await call("create_event", { title: "Doctor", ...args })).json().event.reminders_at;
  // With travel time Apple counts from the departure.
  expect(await times({ start: "2026-12-16T10:00", travel_minutes: 30, reminder_minutes: [1410, 30] })).toEqual(["2026-12-15T10:00", "2026-12-16T09:00"]);
  expect(await times({ start: "2026-12-16T10:00", reminder_minutes: [60] })).toEqual(["2026-12-16T09:00"]);
  expect(await times({ start: "2026-12-16T10:00", timezone: "America/New_York", reminder_minutes: [60] })).toEqual(["2026-12-16T09:00"]);
  // All-day events start at midnight: 900 minutes earlier is 9:00 the day before.
  expect(await times({ start: "2026-12-16", reminder_minutes: [900] })).toEqual(["2026-12-15T09:00"]);
  // The clocks change on 29 March 2026 in Prague. A day is stored as a calendar day, not as 24 hours.
  expect(await times({ start: "2026-03-29T10:00", reminder_minutes: [1440] })).toEqual(["2026-03-28T10:00"]);
  expect(await times({ start: "2026-12-16T10:00" })).toBeUndefined();
});

test("this and all following occurrences change from the chosen one on", async () => {
  fake.put("home", "a.ics", ics(daily5));
  const third = (await call("list_events", { from: "2026-12-09", to: "2026-12-09" })).json().events[0];
  const asked = await call("update_event", { event_id: third.event_id, version: third.version, title: "X" });
  expect(asked.text).toContain("following");
  const result = await call("update_event", { event_id: third.event_id, version: third.version, scope: "following", start: "2026-12-09T15:00" });
  expect(result.isError, result.text).toBe(false);
  expect(result.json().event.event_id).not.toBe(third.event_id);
  const starts = (await call("list_events", { from: "2026-12-07", to: "2026-12-13" })).json().events.map((e: { start: string }) => e.start);
  expect(starts).toEqual(["2026-12-07T09:00", "2026-12-08T09:00", "2026-12-09T15:00", "2026-12-10T15:00", "2026-12-11T15:00"]);
});

test("free time comes with the hours that were searched", async () => {
  await call("create_event", { ...dinner, travel_minutes: 30 });
  fake.put("home", "day.ics", ics(["SUMMARY:Holiday", "DTSTART;VALUE=DATE:20261218"]));
  const result = (await call("find_free_time", { minutes: 120, from: "2026-12-18", to: "2026-12-18" })).json();
  expect(result).toEqual({
    from: "2026-12-18", to: "2026-12-18", day_start: "09:00", day_end: "21:00", timezone: PRAGUE,
    free: [{ start: "2026-12-18T09:00", end: "2026-12-18T18:30", minutes: 570 }],
    all_day_events: [{ title: "Holiday", start: "2026-12-18", end: "2026-12-18", calendar: "Home" }],
  });
  const week = (await call("find_free_time", { minutes: 30, day_start: "18:00", day_end: "24:00" })).json();
  expect([week.from, week.to]).toEqual(["2026-12-13", "2026-12-19"]);
  expect(week.free.filter((s: { start: string }) => s.start.startsWith("2026-12-18"))).toEqual([
    { start: "2026-12-18T18:00", end: "2026-12-18T18:30", minutes: 30 }, { start: "2026-12-18T20:00", end: "2026-12-19T00:00", minutes: 240 },
  ]);
  expect((await call("find_free_time", { minutes: 30, day_start: "25:00" })).isError).toBe(true);
});

test("a new version is mentioned once", async () => {
  newer = async () => "9.1.0";
  const first = (await call("list_events")).json();
  expect(first.update_available).toMatchObject({ version: "9.1.0", page: "https://github.com/blurx7/apple-calendar-claude" });
  expect((await call("list_events")).json().update_available).toBeUndefined();
  expect(checks).toBe(1);
});

test("a slow or failed version check changes nothing", async () => {
  newer = () => new Promise(() => {});
  expect((await call("list_events")).json().update_available).toBeUndefined();
  expect((await call("list_calendars")).isError).toBe(false);
  expect(checks).toBe(1);
});

test("absurd reminder values are refused before anything is saved", async () => {
  for (const reminder_minutes of [[1e15], [525_601], Array.from({ length: 21 }, () => 10)]) {
    const result = await call("create_event", { ...dinner, reminder_minutes });
    expect(result.isError).toBe(true);
  }
});

test("switching the account works even if the saved sign-in cannot be read", async () => {
  unreadable = true;
  expect((await call("list_calendars")).text).toMatch(/^STORAGE/);
  expect(opened).toBe(0);
  expect((await call("connect", { switch_account: true })).isError).toBe(false);
  expect(opened).toBe(1);
});

test("lists shorten long texts and get_event returns them whole", async () => {
  const long = "x".repeat(5000), guests = Array.from({ length: 80 }, (_, i) => `ATTENDEE${i ? "" : ";PARTSTAT=DECLINED"}:mailto:g${i}@example.com`);
  fake.put("home", "a.ics", ics([`SUMMARY:${long}`, `LOCATION:${long}`, "DTSTART;TZID=Europe/Prague:20261214T090000", "TRANSP:TRANSPARENT", ...guests]));
  const listed = (await call("list_events")).json().events[0];
  expect(listed).toMatchObject({ shortened: true, shows_as_free: true, declined_by: ["g0@example.com"] });
  expect([listed.title.length, listed.location.length, listed.attendees.length]).toEqual([1001, 1001, 50]);
  const whole = (await call("get_event", { event_id: listed.event_id })).json();
  expect(whole.shortened).toBeUndefined();
  expect([whole.title.length, whole.attendees.length]).toEqual([5000, 80]);
});
