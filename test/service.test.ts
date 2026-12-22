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

describe("this and all following occurrences", () => {
  const weekly = (...extra: string[]) => timed("Gym", "20261207T180000", "RRULE:FREQ=WEEKLY;COUNT=4", ...extra);
  const files = () => [...fake.calendars.get("/123/calendars/home/")!.objects.values()].map((o) => o.ics);
  const second = async () => (await service.listEvents(december)).events[1]!;
  const shown = async () => localStarts((await service.listEvents(december)).events);

  test("change from here on, earlier ones stay", async () => {
    fake.put("home", "a.ics", weekly());
    const e = await second();
    const view = await service.updateEvent(e.id, e.version, { start: at("2026-12-14T19:00"), title: "Late gym" }, { scope: "following" });
    expect(view).toMatchObject({ title: "Late gym", isRecurring: true, start: at("2026-12-14T19:00") });
    expect(await shown()).toEqual(["2026-12-07T18:00", "2026-12-14T19:00", "2026-12-21T19:00", "2026-12-28T19:00"]);
    expect((await service.listEvents(december)).events.map((x) => x.title)).toEqual(["Gym", "Late gym", "Late gym", "Late gym"]);
    expect((await service.getEvent(view.id)).version).toBe(view.version);
  });
  test("from the first occurrence the whole series changes in place", async () => {
    fake.put("home", "a.ics", weekly());
    const e = await only();
    await service.updateEvent(e.id, e.version, { title: "New" }, { scope: "following" });
    expect(files()).toHaveLength(1);
    expect((await service.listEvents(december)).events.map((x) => x.title)).toEqual(["New", "New", "New", "New"]);
  });
  test("delete from here on", async () => {
    fake.put("home", "a.ics", weekly());
    const e = await second();
    await service.deleteEvent(e.id, e.version, { scope: "following" });
    expect(await shown()).toEqual(["2026-12-07T18:00"]);
    const first = await only();
    await service.deleteEvent(first.id, first.version, { scope: "following" });
    expect(files()).toEqual([]);
  });
  test("meetings with attendees are not split, but can end early after agreement", async () => {
    fake.put("home", "a.ics", weekly(...people));
    const e = await second();
    await expect(service.updateEvent(e.id, e.version, { title: "X" }, { scope: "following", confirmAttendees: true })).rejects.toThrowError(code("INVALID"));
    await expect(service.deleteEvent(e.id, e.version, { scope: "following" })).rejects.toThrowError(code("ATTENDEES_CONFIRM"));
    expect(fake.writes()).toEqual([]);
    await service.deleteEvent(e.id, e.version, { scope: "following", confirmAttendees: true });
    expect(await shown()).toEqual(["2026-12-07T18:00"]);
  });
  test("takes the new part back when the series was changed meanwhile", async () => {
    fake.put("home", "a.ics", weekly());
    const e = await second();
    let armed = true;
    fake.intercept = (r) => { if (r.method === "PUT" && armed) { armed = false; fake.put("home", "a.ics", weekly("LOCATION:Changed")); } return false; };
    await expect(service.updateEvent(e.id, e.version, { title: "X" }, { scope: "following" })).rejects.toThrowError(code("CONFLICT"));
    expect(files()).toHaveLength(1);
    expect(files()[0]).toContain("Changed");
  });
  test("reports an unclear state when the second answer is lost", async () => {
    fake.put("home", "a.ics", weekly());
    const e = await second();
    fake.intercept = (r, res) => r.method === "PUT" && r.path.endsWith("/a.ics") && (res.destroy(), true);
    await expect(service.updateEvent(e.id, e.version, { title: "X" }, { scope: "following" })).rejects.toThrowError(expect.objectContaining({ code: "WRITE_UNKNOWN", message: expect.stringMatching(/twice/) }));
  });
});

describe("free time", () => {
  const free = (extra = {}) => service.findFreeTime({ from: "2026-12-14", to: "2026-12-14", minutes: 60, dayStart: "09:00", dayEnd: "18:00", timezone: PRAGUE, ...extra });
  const gaps = async (extra = {}) => (await free(extra)).slots.map((s) => `${s.start.slice(8)}-${s.end.slice(11)}`);
  test("is what is left between events, travel included", async () => {
    fake.put("home", "a.ics", timed("A", "20261214T100000"));
    fake.put("work", "b.ics", timed("B", "20261214T103000"));
    fake.put("home", "c.ics", timed("C", "20261214T150000", "X-APPLE-TRAVEL-DURATION;VALUE=DURATION:PT30M"));
    expect(await gaps()).toEqual(["14T09:00-10:00", "14T11:30-14:30", "14T16:00-18:00"]);
    expect(await gaps({ minutes: 150 })).toEqual(["14T11:30-14:30"]);
    expect(await gaps({ calendarIds: [id("work")] })).toEqual(["14T09:00-10:30", "14T11:30-18:00"]);
  });
  test("ignores cancelled events and those shown as free, and reports all-day events", async () => {
    fake.put("home", "a.ics", timed("A", "20261214T100000", "STATUS:CANCELLED"));
    fake.put("home", "b.ics", timed("B", "20261214T120000", "TRANSP:TRANSPARENT"));
    fake.put("home", "c.ics", ics(["SUMMARY:Holiday", "DTSTART;VALUE=DATE:20261214"]));
    fake.put("home", "bad.ics", "broken");
    const result = await free();
    expect(result.slots).toEqual([{ start: "2026-12-14T09:00", end: "2026-12-14T18:00", minutes: 540 }]);
    expect(result.allDay.map((e) => e.title)).toEqual(["Holiday"]);
    expect(result.skipped).toBe(1);
  });
  test("covers several days, night events and nothing in the past", async () => {
    fake.put("home", "a.ics", timed("Night", "20261214T230000").replace("PT1H", "PT11H"));
    expect(await gaps({ to: "2026-12-15" })).toEqual(["14T09:00-18:00", "15T10:00-18:00"]);
    // It is 11:00 in Prague on 13 December.
    expect(await gaps({ from: "2026-12-12", to: "2026-12-13" })).toEqual(["13T11:00-18:00"]);
    expect(await gaps({ dayStart: "22:00", dayEnd: "24:00" })).toEqual(["14T22:00-23:00"]);
  });
  test("counts more events than a list would return", async () => {
    fake.put("home", "a.ics", timed("Dense", "20260101T090000", "RRULE:FREQ=DAILY"));
    for (let i = 0; i < 12; i++) fake.put("home", `d${i}.ics`, timed("D", "20260101T090000", "RRULE:FREQ=DAILY"));
    expect(await gaps({ from: "2027-01-25", to: "2027-01-25" })).toEqual(["25T10:00-18:00"]);
    expect((await free({ from: "2026-12-14", to: "2027-02-10", dayEnd: "10:00", minutes: 30 })).slots).toEqual([]);
  });
  test("refuses impossible requests", async () => {
    for (const bad of [{ minutes: 0 }, { dayStart: "18:00", dayEnd: "09:00" }, { to: "2026-12-10" }, { to: "2027-12-14" }]) {
      await expect(free(bad)).rejects.toThrowError(code("INVALID"));
    }
  });
});

test("all-day events shown as free are still reported beside free time", async () => {
  fake.put("home", "a.ics", ics(["SUMMARY:Vacation", "DTSTART;VALUE=DATE:20261214", "DTEND;VALUE=DATE:20261217", "TRANSP:TRANSPARENT"]));
  const result = await service.findFreeTime({ from: "2026-12-14", to: "2026-12-14", minutes: 60, dayStart: "09:00", dayEnd: "18:00", timezone: PRAGUE });
  expect(result.allDay.map((e) => e.title)).toEqual(["Vacation"]);
  expect(result.slots).toHaveLength(1);
});

test("a search with too many matches keeps those nearest to now, in order", async () => {
  fake.put("home", "a.ics", timed("Anna", "20250101T090000", "RRULE:FREQ=DAILY"));
  const result = await service.searchEvents({ text: "anna", limit: 4 });
  expect(localStarts(result.events)).toEqual(["2026-12-12T09:00", "2026-12-13T09:00", "2026-12-14T09:00", "2026-12-15T09:00"]);
  expect(result.truncated).toBe(true);
});

test("a calendar removed in the meantime does not break lists", async () => {
  fake.put("home", "a.ics", timed("One", "20261214T090000"));
  await service.listCalendars();
  fake.calendars.delete("/123/calendars/work/");
  expect((await service.listEvents(december)).events.map((e) => e.title)).toEqual(["One"]);
  await service.listCalendars();
  fake.calendars.delete("/123/calendars/holidays/");
  await expect(service.listEvents({ ...december, calendarIds: [id("holidays")] })).rejects.toThrowError(code("INVALID"));
});

test("search looks at attendees too", async () => {
  fake.put("home", "a.ics", timed("Sync", "20261214T090000", ...people));
  expect((await service.searchEvents({ text: "bob" })).events).toHaveLength(1);
});

test("free time reports events that somebody declined", async () => {
  fake.put("home", "a.ics", timed("Sync", "20261214T120000", people[0]!, "ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com"));
  fake.put("home", "b.ics", timed("Later", "20261215T120000", people[0]!, "ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com"));
  const result = await service.findFreeTime({ from: "2026-12-14", to: "2026-12-14", minutes: 60, dayStart: "09:00", dayEnd: "18:00", timezone: PRAGUE });
  expect(result.declined.map((e) => [e.title, e.declinedBy])).toEqual([["Sync", ["me@example.com"]]]);
  expect(result.slots).toHaveLength(2);
});

test("overlaps count travel time on both sides", async () => {
  fake.put("home", "a.ics", timed("Before", "20261214T100000"));
  fake.put("home", "b.ics", timed("After", "20261214T130000", "X-APPLE-TRAVEL-DURATION;VALUE=DURATION:PT30M"));
  const overlaps = async (start: string, end: string, travelMinutes?: number) =>
    (await service.createEvent({ title: "New", start: at(start), end: at(end), travelMinutes, calendarId: id("work") })).overlaps.map((e) => e.title).filter((t) => t !== "New");
  expect(await overlaps("2026-12-14T11:10", "2026-12-14T12:30")).toEqual([]);
  expect(await overlaps("2026-12-14T11:10", "2026-12-14T12:45", 30)).toEqual(["Before", "After"]);
});
