import { describe, expect, test } from "vitest";
import { readEvent, readOccurrences } from "../src/calendar/ics-read.ts";
import { daily5, december, ics, localStarts, PRAGUE } from "./helpers.ts";

describe("readOccurrences", () => {
  test("keeps 09:00 local across DST", () => {
    const text = ics(["SUMMARY:Standup", "DTSTART;TZID=Europe/Prague:20260322T090000", "DTEND;TZID=Europe/Prague:20260322T093000", "RRULE:FREQ=WEEKLY"]);
    const events = readOccurrences(text, { from: "2026-03-22T00:00:00+01:00", to: "2026-04-06T00:00:00+02:00" }, PRAGUE);
    expect(localStarts(events)).toEqual(["2026-03-22T09:00", "2026-03-29T09:00", "2026-04-05T09:00"]);
    expect(events.map((e) => e.recurrenceId)).toEqual(["2026-03-22T08:00:00Z", "2026-03-29T07:00:00Z", "2026-04-05T07:00:00Z"]);
  });

  test("all-day event keeps its date west of UTC", () => {
    const text = ics(["SUMMARY:Holiday", "DTSTART;VALUE=DATE:20261214", "DTEND;VALUE=DATE:20261215"]);
    const range = { from: "2026-12-14T00:00:00-08:00", to: "2026-12-15T00:00:00-08:00" };
    const [event] = readOccurrences(text, range, "America/Los_Angeles");
    expect(event!.start).toEqual({ kind: "date", date: "2026-12-14" });
    expect(event!.end).toEqual({ kind: "date", date: "2026-12-14" });
    const nextDay = { from: "2026-12-15T00:00:00-08:00", to: "2026-12-16T00:00:00-08:00" };
    expect(readOccurrences(text, nextDay, "America/Los_Angeles")).toEqual([]);
  });

  test("skips EXDATE and applies overrides", () => {
    const text = ics([...daily5, "EXDATE;TZID=Europe/Prague:20261208T090000"], [
      "SUMMARY:Moved", "RECURRENCE-ID;TZID=Europe/Prague:20261209T090000",
      "DTSTART;TZID=Europe/Prague:20261209T110000", "DTEND;TZID=Europe/Prague:20261209T120000",
    ]);
    const events = readOccurrences(text, december, PRAGUE);
    expect(localStarts(events)).toEqual(["2026-12-07T09:00", "2026-12-09T11:00", "2026-12-10T09:00", "2026-12-11T09:00"]);
    expect(events.map((e) => e.title)).toEqual(["Daily", "Moved", "Daily", "Daily"]);
    expect(events.every((e) => e.isRecurring)).toBe(true);
  });

  test("EXDATE written in UTC still matches", () => {
    const events = readOccurrences(ics([...daily5, "EXDATE:20261208T080000Z"]), december, PRAGUE);
    expect(events).toHaveLength(4);
  });

  test("finds an override moved into the range", () => {
    const text = ics(daily5, [
      "SUMMARY:Moved", "RECURRENCE-ID;TZID=Europe/Prague:20261209T090000",
      "DTSTART;TZID=Europe/Prague:20261220T110000", "DTEND;TZID=Europe/Prague:20261220T120000",
    ]);
    const events = readOccurrences(text, { from: "2026-12-20T00:00:00+01:00", to: "2026-12-21T00:00:00+01:00" }, PRAGUE);
    expect(events.map((e) => [e.title, e.recurrenceId])).toEqual([["Moved", "2026-12-09T08:00:00Z"]]);
  });

  test("includes events overlapping the range start but not those ending at it", () => {
    const text = ics(["SUMMARY:Night", "DTSTART;TZID=Europe/Prague:20261213T230000", "DTEND;TZID=Europe/Prague:20261214T010000"]);
    expect(readOccurrences(text, { from: "2026-12-14T00:00:00+01:00", to: "2026-12-15T00:00:00+01:00" }, PRAGUE)).toHaveLength(1);
    expect(readOccurrences(text, { from: "2026-12-14T01:00:00+01:00", to: "2026-12-15T00:00:00+01:00" }, PRAGUE)).toHaveLength(0);
  });

  test("endless rule stops at range end", () => {
    const text = ics(["SUMMARY:Pill", "DTSTART;TZID=Europe/Prague:20200101T080000", "DURATION:PT5M", "RRULE:FREQ=DAILY"]);
    expect(readOccurrences(text, { from: "2026-12-07T00:00:00+01:00", to: "2026-12-14T00:00:00+01:00" }, PRAGUE)).toHaveLength(7);
  });

  test("UNTIL in UTC includes the last occurrence in its own zone", () => {
    const text = ics(["SUMMARY:LA", "DTSTART;TZID=America/Los_Angeles:20261207T200000", "DURATION:PT1H", "RRULE:FREQ=DAILY;UNTIL=20261210T040000Z"]);
    expect(readOccurrences(text, december, PRAGUE)).toHaveLength(3);
  });

  test("understands a custom timezone defined only in the file", () => {
    const text = ics(["SUMMARY:Custom", "DTSTART;TZID=Europe/Prague:20261214T090000", "DURATION:PT1H"]).replaceAll("Europe/Prague", "My Office Zone");
    const [event] = readOccurrences(text, december, "UTC");
    expect(event!.start).toEqual({ kind: "datetime", local: "2026-12-14T08:00", timezone: "UTC" });
  });

  test("malformed calendar throws INVALID", () => {
    expect(() => readOccurrences("BEGIN:VCALENDAR\r\nnonsense", december, PRAGUE)).toThrowError(expect.objectContaining({ code: "INVALID" }));
  });
});

describe("readEvent", () => {
  test("reads reminders, attendees, url, notes and recurrence", () => {
    const event = readEvent(ics([
      "SUMMARY:Review\\, Q4", "DTSTART;TZID=Europe/Prague:20261214T140000", "DTEND;TZID=Europe/Prague:20261214T150000",
      "LOCATION:Room 1", "DESCRIPTION:Line 1\\nLine 2", "URL;VALUE=URI:https://example.com/x", "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;UNTIL=20270131T225959Z",
      "ORGANIZER;CN=Ann:mailto:ann@example.com", "ATTENDEE;CN=Bob:mailto:bob@example.com", "ATTENDEE:mailto:eve@example.com",
      "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:r", "TRIGGER:-PT15M", "END:VALARM",
      "BEGIN:VALARM", "ACTION:NONE", "TRIGGER;VALUE=DATE-TIME:19760401T005545Z", "END:VALARM",
    ]), undefined, PRAGUE);
    expect(event).toMatchObject({
      uid: "test-1", title: "Review, Q4", location: "Room 1", notes: "Line 1\nLine 2", url: "https://example.com/x", isRecurring: true,
      reminderMinutes: [15], attendees: ["Bob <bob@example.com>", "eve@example.com"],
      recurrence: { frequency: "weekly", interval: 2, byDay: ["MO"], until: "2027-01-31" },
    });
  });

  test("reads one occurrence by its original start", () => {
    expect(readEvent(ics(daily5), "2026-12-09T08:00:00Z", PRAGUE).start).toEqual({ kind: "datetime", local: "2026-12-09T09:00", timezone: PRAGUE });
  });

  test("missing occurrence throws NOT_FOUND", () => {
    expect(() => readEvent(ics(daily5), "2026-12-25T08:00:00Z", PRAGUE)).toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));
  });
});

// Found by the final review.
describe("strange and long rules", () => {
  const rule = (r: string, start = "20260101T090000") => ics(["SUMMARY:R", `DTSTART;TZID=Europe/Prague:${start}`, "DURATION:PT1H", `RRULE:${r}`]);
  test.each(["FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30", "FREQ=SECONDLY", "FREQ=MINUTELY", "FREQ=HOURLY"])("%s is refused quickly", (r) => {
    const began = performance.now();
    expect(() => readOccurrences(rule(r), december, PRAGUE)).toThrowError(expect.objectContaining({ code: "INVALID" }));
    expect(performance.now() - began).toBeLessThan(1000);
  });
  test.each(["FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30", "FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30"])("%s never hangs", (r) => {
    const began = performance.now();
    try { readOccurrences(rule(r), december, PRAGUE); } catch { /* either answer is fine */ }
    expect(performance.now() - began).toBeLessThan(1000);
  });
  test("leap day repeats are still found", () => {
    const events = readOccurrences(rule("FREQ=YEARLY", "20240229T090000"), { from: "2025-01-01T00:00:00Z", to: "2029-01-01T00:00:00Z" }, PRAGUE);
    expect(localStarts(events)).toEqual(["2028-02-29T09:00"]);
  });
  test("monthly repeats on the 31st skip shorter months", () => {
    expect(localStarts(readOccurrences(rule("FREQ=MONTHLY;COUNT=4", "20260131T090000"), { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }, PRAGUE)))
      .toEqual(["2026-01-31T09:00", "2026-03-31T09:00", "2026-05-31T09:00", "2026-07-31T09:00"]);
  });
  test("a ten-year daily series is read fast", () => {
    const text = rule("FREQ=DAILY", "20160101T090000");
    const day = { from: "2026-12-14T00:00:00+01:00", to: "2026-12-15T00:00:00+01:00" };
    readOccurrences(text, day, PRAGUE);
    const began = performance.now();
    expect(readOccurrences(text, day, PRAGUE)).toHaveLength(1);
    expect(performance.now() - began).toBeLessThan(200);
  });
  test("a long event that began before the period is still found in a series", () => {
    const text = ics(["SUMMARY:Trip", "DTSTART;VALUE=DATE:20260101", "DTEND;VALUE=DATE:20260121", "RRULE:FREQ=MONTHLY"]);
    expect(localStarts(readOccurrences(text, { from: "2026-12-20T00:00:00+01:00", to: "2026-12-20T12:00:00+01:00" }, PRAGUE))).toEqual(["2026-12-01"]);
  });
});

describe("time zones from the event file", () => {
  const zoned = (rule: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:x", "BEGIN:VTIMEZONE", "TZID:Custom",
    "BEGIN:STANDARD", "DTSTART:16010101T030000", `RRULE:${rule};BYMONTH=10`, "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", `RRULE:${rule};BYMONTH=3`, "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "END:DAYLIGHT", "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:z", "SUMMARY:Z", "DTSTART;TZID=Custom:20260710T100000", "DURATION:PT1H", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  test("with ordinary yearly rules are used", () => {
    for (const rule of ["FREQ=YEARLY;BYDAY=-1SU", "FREQ=YEARLY;BYDAY=SU;BYMONTHDAY=25,26,27,28,29,30,31"]) {
      expect(readEvent(zoned(rule), undefined, "Europe/Prague").start).toMatchObject({ kind: "datetime", local: "2026-07-10T10:00" });
    }
  });
  test("with rules that would never finish are refused", () => {
    for (const rule of ["FREQ=SECONDLY", "FREQ=DAILY", "FREQ=YEARLY;BYHOUR=1,2,3;BYMINUTE=1,2,3"]) {
      expect(() => readEvent(zoned(rule), undefined, "Europe/Prague")).toThrowError(/time zone that cannot be read/);
    }
  });
});

test.each(["DAILY;INTERVAL=1000000000", "WEEKLY;INTERVAL=1000000000"])("a huge interval is refused at once: %s", (rule) => {
  const started = Date.now();
  expect(() => readOccurrences(ics(["DTSTART:20260101T090000Z", `RRULE:FREQ=${rule}`]), december, PRAGUE)).toThrowError(expect.objectContaining({ code: "INVALID" }));
  expect(readOccurrences(ics(["DTSTART:20240318T090000Z", "RRULE:FREQ=DAILY;INTERVAL=1000"]), december, PRAGUE)).toHaveLength(1);
  expect(Date.now() - started).toBeLessThan(2000);
});
