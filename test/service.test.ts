import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { CalDavClient } from "../src/calendar/caldav.ts";
import { CalendarService } from "../src/calendar/service.ts";
import type { EventTime } from "../src/calendar/types.ts";
import { FakeCalDav } from "./fake-caldav.ts";
import { daily5, december, ics, localStarts, PRAGUE } from "./helpers.ts";

const code = (c: string) => expect.objectContaining({ code: c });
const at = (local: string): EventTime => ({ kind: "datetime", local, timezone: PRAGUE });
const timed = (title: string, start: string, ...extra: string[]) => ics([`SUMMARY:${title}`, `DTSTART;TZID=Europe/Prague:${start}`, "DURATION:PT1H", ...extra]);
const people = ["ORGANIZER:mailto:me@example.com", "ATTENDEE;CN=Bob:mailto:bob@example.com"];
let fake: FakeCalDav, service: CalendarService;

beforeEach(async () => {
  fake = new FakeCalDav();
  const baseUrl = await fake.start();
  fake.addCalendar("home", { name: "Home", isDefault: true });
  fake.addCalendar("work", { name: "Work" });
  fake.addCalendar("holidays", { name: "Holidays", writable: false });
  const client = new CalDavClient({ appleId: "me@example.com", appPassword: fake.password }, { baseUrl, isAllowedHost: (u) => u.hostname === "127.0.0.1", retryDelayMs: 1 });
  service = new CalendarService(client, PRAGUE, () => new Date("2026-12-13T10:00:00Z"));
});
afterEach(() => fake.stop());
const id = (name: string) => `${fake.url}/123/calendars/${name}/`;
const only = async () => (await service.listEvents(december)).events[0]!;

describe("reading", () => {
  test("merges calendars in order of start and names them", async () => {
    fake.put("work", "a.ics", timed("Late", "20261215T090000"));
    fake.put("home", "b.ics", timed("Early", "20261214T090000"));
    const { events } = await service.listEvents(december);
    expect(events.map((e) => [e.title, e.calendarName])).toEqual([["Early", "Home"], ["Late", "Work"]]);
    expect((await service.listEvents({ ...december, calendarIds: [id("work")] })).events).toHaveLength(1);
  });
  test("skips a corrupt event and counts it", async () => {
    fake.put("home", "a.ics", timed("One", "20261214T090000"));
    fake.put("home", "bad.ics", "BEGIN:VCALENDAR\r\nbroken");
    fake.put("home", "c.ics", timed("Two", "20261215T090000"));
    const result = await service.listEvents(december);
    expect(result.events).toHaveLength(2);
    expect(result.skipped).toBe(1);
  });
  test("sets truncated when limit is hit", async () => {
    fake.put("home", "a.ics", ics(daily5));
    expect(await service.listEvents({ ...december, limit: 3 })).toMatchObject({ truncated: true, events: { length: 3 } });
    expect((await service.listEvents({ ...december, limit: 5 })).truncated).toBe(false);
  });
  test("search covers a year each way, any case, title, place and notes", async () => {
    fake.put("home", "a.ics", timed("Встреча с Анной", "20260115T090000"));
    fake.put("home", "b.ics", timed("x", "20271201T090000", "LOCATION:у АННЫ дома"));
    fake.put("home", "c.ics", timed("y", "20261214T090000", "DESCRIPTION:подарок для анны"));
    fake.put("home", "d.ics", timed("Анна давно", "20251101T090000"));
    expect((await service.searchEvents({ text: " анн " })).events.map((e) => localStarts([e])[0])).toEqual(["2026-01-15T09:00", "2026-12-14T09:00", "2027-12-01T09:00"]);
    await expect(service.searchEvents({ text: "  " })).rejects.toThrowError(code("INVALID"));
  });
  test("getEvent returns the chosen occurrence", async () => {
    fake.put("home", "a.ics", ics(daily5));
    const third = (await service.listEvents(december)).events[2]!;
    expect(await service.getEvent(third.id)).toEqual(third);
  });
  test("rejects an id outside the account's calendars", async () => {
    const forge = (u: string) => Buffer.from(JSON.stringify({ u })).toString("base64url");
    for (const bad of [forge("https://evil.example/x.ics"), forge(`${fake.url}/999/x.ics`), forge(id("home") + "../../principal/"), forge(id("home")), "garbage"]) {
      await expect(service.getEvent(bad)).rejects.toThrowError(code("INVALID"));
    }
  });
});

describe("creating", () => {
  const input = { title: "Dinner", start: at("2026-12-18T19:00"), end: at("2026-12-18T21:00") };
  test("uses the default calendar and returns an editable event", async () => {
    const { event, overlaps } = await service.createEvent(input);
    expect(event).toMatchObject({ title: "Dinner", calendarName: "Home" });
    expect(overlaps).toEqual([]);
    expect((await service.updateEvent(event.id, event.version, { title: "Lunch" }, {})).title).toBe("Lunch");
  });
  test("several calendars without default ask which one", async () => {
    fake.calendars.get("/123/calendars/home/")!.isDefault = false;
    const error = await service.createEvent(input).catch((e) => e);
    expect(error).toEqual(code("CALENDAR_REQUIRED"));
    expect(error.message).toContain("Home");
    expect(error.message).toContain("Work");
    expect(error.message).not.toContain("Holidays");
    expect(fake.writes()).toEqual([]);
  });
  test("read-only and unknown calendars are refused", async () => {
    await expect(service.createEvent({ ...input, calendarId: id("holidays") })).rejects.toThrowError(code("READ_ONLY"));
    await expect(service.createEvent({ ...input, calendarId: "https://evil.example/" })).rejects.toThrowError(code("INVALID"));
    expect(fake.writes()).toEqual([]);
  });
  test("reports overlaps but still creates; all-day and adjacent events do not count", async () => {
    fake.put("work", "a.ics", timed("Call", "20261218T203000"));
    fake.put("work", "b.ics", ics(["SUMMARY:Birthday", "DTSTART;VALUE=DATE:20261218"]));
    fake.put("work", "c.ics", timed("After", "20261218T210000"));
    const { overlaps } = await service.createEvent(input);
    expect(overlaps.map((e) => e.title)).toEqual(["Call"]);
    expect(fake.writes()).toHaveLength(1);
  });
});

describe("changing", () => {
  test("stale version means CONFLICT and nothing is written", async () => {
    fake.put("home", "a.ics", timed("Old", "20261214T090000"));
    const event = await only();
    fake.put("home", "a.ics", timed("From phone", "20261214T090000"));
    await expect(service.updateEvent(event.id, event.version, { title: "Mine" }, {})).rejects.toThrowError(code("CONFLICT"));
    await expect(service.deleteEvent(event.id, event.version, {})).rejects.toThrowError(code("CONFLICT"));
    expect((await only()).title).toBe("From phone");
    expect(fake.writes()).toEqual([]);
  });
  test("recurring without scope means SCOPE_REQUIRED", async () => {
    fake.put("home", "a.ics", ics(daily5));
    const event = await only();
    await expect(service.updateEvent(event.id, event.version, { title: "x" }, {})).rejects.toThrowError(code("SCOPE_REQUIRED"));
    await expect(service.deleteEvent(event.id, event.version, {})).rejects.toThrowError(code("SCOPE_REQUIRED"));
    expect(fake.writes()).toEqual([]);
  });
  test("attendees need confirmation, and the message names them", async () => {
    fake.put("home", "a.ics", timed("Meeting", "20261214T090000", ...people));
    const event = await only();
    const error = await service.updateEvent(event.id, event.version, { title: "x" }, {}).catch((e) => e);
    expect(error).toEqual(code("ATTENDEES_CONFIRM"));
    expect(error.message).toContain("bob@example.com");
    await expect(service.deleteEvent(event.id, event.version, {})).rejects.toThrowError(code("ATTENDEES_CONFIRM"));
    expect(fake.writes()).toEqual([]);
    await service.deleteEvent(event.id, event.version, { confirmAttendees: true });
    expect((await service.listEvents(december)).events).toEqual([]);
  });
  test("a series change announces attendees invited to a single occurrence", async () => {
    fake.put("home", "a.ics", ics(daily5, ["SUMMARY:Guest day", "RECURRENCE-ID;TZID=Europe/Prague:20261209T090000", "DTSTART;TZID=Europe/Prague:20261209T090000", "DURATION:PT1H", ...people]));
    const first = await only();
    await expect(service.deleteEvent(first.id, first.version, { scope: "series" })).rejects.toThrowError(code("ATTENDEES_CONFIRM"));
    await service.deleteEvent(first.id, first.version, { scope: "one" });
  });
  test("changing one occurrence returns it", async () => {
    fake.put("home", "a.ics", ics(daily5));
    const third = (await service.listEvents(december)).events[2]!;
    const changed = await service.updateEvent(third.id, third.version, { start: at("2026-12-09T15:00") }, { scope: "one" });
    expect(changed).toMatchObject({ id: third.id, start: at("2026-12-09T15:00"), end: at("2026-12-09T16:00") });
  });
  test("delete one keeps the series, delete series removes it", async () => {
    fake.put("home", "a.ics", ics(daily5));
    const third = (await service.listEvents(december)).events[2]!;
    await service.deleteEvent(third.id, third.version, { scope: "one" });
    const left = (await service.listEvents(december)).events;
    expect(localStarts(left)).toEqual(["2026-12-07T09:00", "2026-12-08T09:00", "2026-12-10T09:00", "2026-12-11T09:00"]);
    await service.deleteEvent(left[0]!.id, left[0]!.version, { scope: "series" });
    expect(fake.calendars.get("/123/calendars/home/")!.objects.size).toBe(0);
  });
  test("deleting the last remaining occurrence removes the object", async () => {
    fake.put("home", "a.ics", ics(["SUMMARY:S", "DTSTART;TZID=Europe/Prague:20261207T090000", "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=1"]));
    const event = await only();
    await service.deleteEvent(event.id, event.version, { scope: "one" });
    expect(fake.calendars.get("/123/calendars/home/")!.objects.size).toBe(0);
  });
  test("read-only calendars are refused before any write", async () => {
    fake.put("holidays", "a.ics", timed("Xmas", "20261225T090000"));
    const event = await only();
    await expect(service.deleteEvent(event.id, event.version, {})).rejects.toThrowError(code("READ_ONLY"));
    expect(fake.writes()).toEqual([]);
  });
});

// Found by the final review.
test("events the server could not return are counted", async () => {
  fake.put("home", "a.ics", timed("One", "20261214T090000"));
  fake.intercept = (r, res) => r.method === "REPORT" && r.path.includes("home") && (res.writeHead(207).end(
    '<multistatus xmlns="DAV:"><response><href>/123/calendars/home/a.ics</href><propstat><prop><getetag/></prop><status>HTTP/1.1 500 Error</status></propstat></response></multistatus>'), true);
  expect(await service.listEvents(december)).toMatchObject({ events: [], skipped: 1 });
});
test("a saved event is reported as saved even when it cannot be read back", async () => {
  fake.sendEtagOnPut = false;
  fake.intercept = (r, res) => r.method === "GET" && (res.writeHead(200).end("garbage"), true);
  const { event } = await service.createEvent({ title: "Saved", start: at("2026-12-18T19:00"), end: at("2026-12-18T20:00") });
  expect(event.title).toBe("Saved");
});

describe("moving to another calendar", () => {
  const files = (name: string) => [...fake.calendars.get(`/123/calendars/${name}/`)!.objects.values()].map((o) => o.ics);
  const uidOf = (text: string) => /^UID:(.*)$/m.exec(text)![1]!.trim();
  const move = async (to = "work", options = {}) => { const e = await only(); return service.moveEvent(e.id, e.version, id(to), options); };

  test.each(["works", "ignored", "refused"] as const)("leaves exactly one event with all its data when the server's own move %s", async (mode) => {
    fake.move = mode;
    fake.put("home", "a.ics", timed("Trip", "20261214T090000", "X-CUSTOM:kept", "X-APPLE-TRAVEL-DURATION;VALUE=DURATION:PT30M"));
    const moved = await move();
    expect(moved).toMatchObject({ title: "Trip", calendarName: "Work", travelMinutes: 30 });
    expect(files("home")).toEqual([]);
    expect(files("work")).toHaveLength(1);
    expect(files("work")[0]).toContain("X-CUSTOM:kept");
    expect((await service.getEvent(moved.id)).version).toBe(moved.version);
    // iCloud refuses a second event with the same UID.
    expect(uidOf(files("work")[0]!) === "test-1").toBe(mode === "works");
  });
  test("a series moves as a whole, with its changed occurrences", async () => {
    fake.move = "refused";
    fake.put("home", "a.ics", ics(daily5, ["SUMMARY:Other", "RECURRENCE-ID;TZID=Europe/Prague:20261208T090000", "DTSTART;TZID=Europe/Prague:20261208T140000", "DURATION:PT1H"]));
    await expect(move()).rejects.toThrowError(code("INVALID"));
    expect(fake.writes()).toEqual([]);
    await move("work", { wholeSeries: true });
    const { events } = await service.listEvents(december);
    expect(events.map((e) => [e.title, e.calendarName])).toEqual([["Daily", "Work"], ["Other", "Work"], ["Daily", "Work"], ["Daily", "Work"], ["Daily", "Work"]]);
    expect(new Set(files("work")[0]!.match(/^UID:.*$/gm)).size).toBe(1);
  });
  test("is refused for a stale version, the same, an unknown or a read-only calendar", async () => {
    fake.put("home", "a.ics", timed("One", "20261214T090000"));
    const e = await only();
    await expect(service.moveEvent(e.id, '"old"', id("work"), {})).rejects.toThrowError(code("CONFLICT"));
    await expect(move("home")).rejects.toThrowError(code("INVALID"));
    await expect(move("nowhere")).rejects.toThrowError(code("INVALID"));
    await expect(move("holidays")).rejects.toThrowError(code("READ_ONLY"));
    fake.put("holidays", "h.ics", timed("H", "20261213T090000"));
    await expect(move()).rejects.toThrowError(code("READ_ONLY"));
    expect(fake.writes()).toEqual([]);
  });
  test("an event with attendees needs agreement and is never copied, which would send cancellations", async () => {
    fake.put("home", "a.ics", timed("Meeting", "20261214T090000", ...people));
    await expect(move()).rejects.toThrowError(code("ATTENDEES_CONFIRM"));
    fake.move = "refused";
    await expect(move("work", { confirmAttendees: true })).rejects.toThrowError(code("INVALID"));
    expect([files("home").length, files("work").length]).toEqual([1, 0]);
    expect(fake.writes().map((w) => w.method)).toEqual(["MOVE"]);
    fake.move = "works";
    expect((await move("work", { confirmAttendees: true })).calendarName).toBe("Work");
  });
  test("removes the copy when the original was changed in the meantime", async () => {
    fake.move = "refused";
    fake.put("home", "a.ics", timed("One", "20261214T090000"));
    fake.intercept = (r) => { if (r.method === "PUT") fake.put("home", "a.ics", timed("Changed", "20261214T100000")); return false; };
    await expect(move()).rejects.toThrowError(code("CONFLICT"));
    expect(files("work")).toEqual([]);
    expect(files("home")[0]).toContain("Changed");
  });
  test("keeps the copy and reports an unclear state when the answer to the deletion is lost", async () => {
    fake.move = "refused";
    fake.put("home", "a.ics", timed("One", "20261214T090000"));
    fake.intercept = (r, res) => r.method === "DELETE" && (res.destroy(), true);
    await expect(move()).rejects.toThrowError(expect.objectContaining({ code: "WRITE_UNKNOWN", message: expect.stringMatching(/both/) }));
    expect(files("work")).toHaveLength(1);
  });
  test("does not copy when the answer to the move is lost", async () => {
    fake.put("home", "a.ics", timed("One", "20261214T090000"));
    fake.intercept = (r, res) => r.method === "MOVE" && (res.destroy(), true);
    await expect(move()).rejects.toThrowError(code("WRITE_UNKNOWN"));
    expect(fake.writes().map((w) => w.method)).toEqual(["MOVE"]);
  });
  test("a refused copy leaves the original alone", async () => {
    fake.move = "refused";
    fake.put("home", "a.ics", timed("One", "20261214T090000"));
    fake.intercept = (r, res) => r.method === "PUT" && (res.writeHead(403).end(), true);
    await expect(move()).rejects.toThrowError(code("READ_ONLY"));
    expect(files("home")).toHaveLength(1);
  });
});
