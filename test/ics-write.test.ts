import { describe, expect, test } from "vitest";
import { readEvent, readOccurrences } from "../src/calendar/ics-read.ts";
import { createIcs, deleteOccurrence, splitSeries, updateIcs } from "../src/calendar/ics-write.ts";
import type { EventInput, EventTime } from "../src/calendar/types.ts";
import { daily5, december, ics, localStarts, PRAGUE } from "./helpers.ts";

const now = new Date("2026-12-13T10:00:00Z");
const at = (local: string, timezone = PRAGUE): EventTime => ({ kind: "datetime", local, timezone });
const day = (date: string): EventTime => ({ kind: "date", date });
const list = (text: string) => readOccurrences(text, december, PRAGUE);
const single = ["SUMMARY:Dinner", "DTSTART;TZID=Europe/Prague:20261218T190000", "DTEND;TZID=Europe/Prague:20261218T203000"];
const code = (c: string) => expect.objectContaining({ code: c });
const slot3 = "2026-12-09T08:00:00Z";
const exceptions = ics([...daily5, "EXDATE;TZID=Europe/Prague:20261208T090000"], [
  "SUMMARY:Daily", "RECURRENCE-ID;TZID=Europe/Prague:20261209T090000",
  "DTSTART;TZID=Europe/Prague:20261209T110000", "DTEND;TZID=Europe/Prague:20261209T120000",
]);

describe("createIcs", () => {
  test("round-trips a created event", () => {
    const input: EventInput = {
      title: "Ужин; с друзьями, 19:00", start: at("2026-12-18T19:00"), end: at("2026-12-18T21:00"), location: "Кафе", notes: "a\nb",
      url: "https://example.com/?a=1,2;3", reminderMinutes: [60, 10], recurrence: { frequency: "weekly", interval: 2, byDay: ["FR"], until: "2027-01-31" },
    };
    const text = createIcs(input, "uid-1", now);
    expect(text).toContain("BEGIN:VTIMEZONE");
    const { recurrence, ...rest } = input;
    expect(readEvent(text, undefined, PRAGUE)).toMatchObject({ ...rest, uid: "uid-1", recurrence });
  });

  test("UNTIL keeps an evening event on the last day", () => {
    const text = createIcs({ title: "x", start: at("2026-12-07T23:00"), end: at("2026-12-07T23:30"), recurrence: { frequency: "daily", until: "2026-12-09" } }, "u", now);
    expect(localStarts(list(text))).toEqual(["2026-12-07T23:00", "2026-12-08T23:00", "2026-12-09T23:00"]);
  });

  test("writes exclusive DTEND for all-day", () => {
    const text = createIcs({ title: "Off", start: day("2026-12-14"), end: day("2026-12-14") }, "u", now);
    expect(text).toContain("DTSTART;VALUE=DATE:20261214");
    expect(text).toContain("DTEND;VALUE=DATE:20261215");
  });

  test("every timezone this computer can report is writable", () => {
    const failed = [...Intl.supportedValuesOf("timeZone"), "UTC"].filter((tz) => {
      try { createIcs({ title: "x", start: at("2026-12-18T19:00", tz), end: at("2026-12-18T20:00", tz) }, "u", now); return false; } catch { return true; }
    });
    expect(failed).toEqual([]);
  });

  test("rejects an empty title, a reversed or mixed period, and invalid dates", () => {
    const make = (start: EventTime, end: EventTime, title = "x") => () => createIcs({ title, start, end }, "u", now);
    expect(make(at("2026-12-18T19:00"), at("2026-12-18T18:00"))).toThrowError(code("INVALID"));
    expect(make(day("2026-12-18"), at("2026-12-18T18:00"))).toThrowError(code("INVALID"));
    expect(make(day("2026-02-30"), day("2026-02-30"))).toThrowError(code("INVALID"));
    expect(make(at("2026-12-18T19:00", "Mars/Base"), at("2026-12-18T20:00", "Mars/Base"))).toThrowError(code("INVALID"));
    expect(make(day("2026-12-18"), day("2026-12-18"), " ")).toThrowError(code("INVALID"));
  });
});

describe("updateIcs", () => {
  test("preserves unknown properties and alarms", () => {
    const text = updateIcs(ics([...single, "X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-TITLE=Cafe:geo:50.1,14.4",
      "BEGIN:VALARM", "ACTION:AUDIO", "TRIGGER:-PT5M", "X-CUSTOM:1", "END:VALARM"]), { title: "Supper" }, {}, now);
    expect(text).toMatch(/X-APPLE-STRUCTURED-LOCATION;(VALUE=URI;X-TITLE=Cafe|X-TITLE=Cafe;VALUE=URI):geo:50\.1,14\.4\r\n/);
    expect(text).toContain("X-CUSTOM:1");
    expect(text).toContain("SEQUENCE:1");
    expect(readEvent(text, undefined, PRAGUE).title).toBe("Supper");
  });

  test("moving start keeps duration", () => {
    const event = readEvent(updateIcs(ics(single), { start: at("2026-12-18T18:00") }, {}, now), undefined, PRAGUE);
    expect(event.end).toEqual(at("2026-12-18T19:30"));
  });

  test("turns a timed event into an all-day one and back", () => {
    const allDay = updateIcs(ics(single), { start: day("2026-12-18") }, {}, now);
    expect(readEvent(allDay, undefined, PRAGUE)).toMatchObject({ start: day("2026-12-18"), end: day("2026-12-18") });
    expect(readEvent(updateIcs(allDay, { start: at("2026-12-18T10:00") }, {}, now), undefined, PRAGUE).end).toEqual(at("2026-12-18T11:00"));
  });

  test("replaces reminders but keeps Apple's placeholder alarm", () => {
    const text = updateIcs(ics([...single, "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "END:VALARM",
      "BEGIN:VALARM", "ACTION:NONE", "TRIGGER;VALUE=DATE-TIME:19760401T005545Z", "END:VALARM"]), { reminderMinutes: [30] }, {}, now);
    expect(readEvent(text, undefined, PRAGUE).reminderMinutes).toEqual([30]);
    expect(text).toContain("19760401T005545Z");
  });

  test("edits one occurrence only", () => {
    const text = updateIcs(ics(daily5), { title: "Special", start: at("2026-12-09T15:00") }, { recurrenceId: slot3, scope: "one" }, now);
    expect(list(text).map((e) => e.title)).toEqual(["Daily", "Daily", "Special", "Daily", "Daily"]);
    expect(localStarts(list(text))[2]).toBe("2026-12-09T15:00");
    const again = updateIcs(text, { title: "Again" }, { recurrenceId: slot3, scope: "one" }, now);
    expect(list(again)).toHaveLength(5);
    expect(list(again)[2]).toMatchObject({ title: "Again", start: at("2026-12-09T15:00") });
  });

  test("moving a series shifts exceptions", () => {
    const text = updateIcs(exceptions, { start: at("2026-12-10T10:00") }, { recurrenceId: "2026-12-10T08:00:00Z", scope: "series" }, now);
    expect(localStarts(list(text))).toEqual(["2026-12-07T10:00", "2026-12-09T12:00", "2026-12-10T10:00", "2026-12-11T10:00"]);
  });

  test("moving a weekly series to another day moves its weekdays and end", () => {
    const weekly = ics(["SUMMARY:W", "DTSTART;TZID=Europe/Prague:20261207T090000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261216T080000Z"]);
    const text = updateIcs(weekly, { start: at("2026-12-08T09:00") }, { recurrenceId: "2026-12-07T08:00:00Z", scope: "series" }, now);
    expect(localStarts(list(text))).toEqual(["2026-12-08T09:00", "2026-12-10T09:00", "2026-12-15T09:00", "2026-12-17T09:00"]);
  });

  test("moving a 'second Monday' series to another day asks for a new rule", () => {
    const monthly = ics(["SUMMARY:M", "DTSTART;TZID=Europe/Prague:20261214T090000", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;BYDAY=2MO"]);
    const target = { recurrenceId: "2026-12-14T08:00:00Z", scope: "series" as const };
    expect(() => updateIcs(monthly, { start: at("2026-12-15T09:00") }, target, now)).toThrowError(code("INVALID"));
    const text = updateIcs(monthly, { start: at("2026-12-15T09:00"), recurrence: { frequency: "monthly", byDay: ["3TU"] } }, target, now);
    expect(localStarts(list(text))).toEqual(["2026-12-15T09:00"]);
  });

  test("a series rename reaches changed occurrences but keeps their own titles", () => {
    expect(list(updateIcs(exceptions, { title: "New" }, { scope: "series" }, now)).map((e) => e.title)).toEqual(["New", "New", "New", "New"]);
    const custom = updateIcs(ics(daily5), { title: "Own" }, { recurrenceId: slot3, scope: "one" }, now);
    expect(list(updateIcs(custom, { title: "New" }, { scope: "series" }, now)).map((e) => e.title)).toEqual(["New", "New", "Own", "New", "New"]);
  });

  test("clearing recurrence leaves a single event", () => {
    const text = updateIcs(exceptions, { recurrence: null }, { scope: "series" }, now);
    expect(list(text)).toHaveLength(1);
    expect(list(text)[0]!.isRecurring).toBe(false);
  });

  test("shortening a series drops changed occurrences that no longer exist", () => {
    const text = updateIcs(exceptions, { recurrence: { frequency: "daily", count: 2 } }, { scope: "series" }, now);
    expect(localStarts(list(text))).toEqual(["2026-12-07T09:00"]);
  });

  test("recurring without scope throws SCOPE_REQUIRED", () => {
    expect(() => updateIcs(ics(daily5), { title: "x" }, { recurrenceId: slot3 }, now)).toThrowError(code("SCOPE_REQUIRED"));
  });

  test("null clears location; null title and end before start throw INVALID", () => {
    expect(readEvent(updateIcs(ics([...single, "LOCATION:Here"]), { location: null }, {}, now), undefined, PRAGUE).location).toBeUndefined();
    expect(() => updateIcs(ics(single), { title: null }, {}, now)).toThrowError(code("INVALID"));
    expect(() => updateIcs(ics(single), { end: at("2026-12-18T18:00") }, {}, now)).toThrowError(code("INVALID"));
  });
});

describe("deleteOccurrence", () => {
  test("adds EXDATE and drops the override", () => {
    const text = deleteOccurrence(exceptions, slot3, now);
    expect(localStarts(list(text))).toEqual(["2026-12-07T09:00", "2026-12-10T09:00", "2026-12-11T09:00"]);
    expect(text).not.toContain("RECURRENCE-ID");
  });
  test("works for all-day series", () => {
    const text = deleteOccurrence(ics(["SUMMARY:A", "DTSTART;VALUE=DATE:20261207", "RRULE:FREQ=DAILY;COUNT=3"]), "2026-12-08", now);
    expect(localStarts(list(text))).toEqual(["2026-12-07", "2026-12-09"]);
  });
  test("missing occurrence throws NOT_FOUND", () => {
    expect(() => deleteOccurrence(ics(daily5), "2026-12-25T08:00:00Z", now)).toThrowError(code("NOT_FOUND"));
  });
});

// Found by the final review.
const year2026 = { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" };
const starts = (text: string, tz = PRAGUE) => localStarts(readOccurrences(text, year2026, tz));
const series = (text: string, recurrenceId: string, patch: Parameters<typeof updateIcs>[1], tz = PRAGUE) =>
  updateIcs(text, patch, { recurrenceId, scope: "series" }, now, tz);

describe("moving a series keeps its exceptions", () => {
  const utc = ics(["SUMMARY:U", "DTSTART:20260302T080000Z", "DTEND:20260302T090000Z", "RRULE:FREQ=WEEKLY;COUNT=6", "EXDATE:20260330T080000Z"],
    ["SUMMARY:U", "RECURRENCE-ID:20260406T080000Z", "DTSTART:20260406T120000Z", "DTEND:20260406T130000Z"]);

  test("stored in UTC", () => {
    expect(starts(series(utc, "2026-03-02T08:00:00Z", { start: at("2026-03-02T10:00") })))
      .toEqual(["2026-03-02T10:00", "2026-03-09T10:00", "2026-03-16T10:00", "2026-03-23T10:00", "2026-04-06T15:00"]);
  });
  test("stored in UTC, only the end changes", () => {
    const text = series(utc, "2026-03-02T08:00:00Z", { end: at("2026-03-02T10:30") });
    expect(starts(text)).toEqual(starts(utc));
    expect(readOccurrences(text, year2026, PRAGUE).map((e) => e.end.kind === "datetime" && e.end.local.slice(11))).toEqual(["10:30", "10:30", "10:30", "10:30", "15:30"]);
  });
  test("to another time zone", () => {
    const text = ics(["SUMMARY:Z", "DTSTART;TZID=Europe/Prague:20260302T090000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;COUNT=5", "EXDATE;TZID=Europe/Prague:20260316T090000"]);
    expect(starts(series(text, "2026-03-02T08:00:00Z", { start: at("2026-03-02T09:00", "America/New_York") })))
      .toEqual(["2026-03-02T09:00", "2026-03-09T09:00", "2026-03-23T09:00", "2026-03-30T09:00"]);
  });
  test("across a month end", () => {
    const text = ics(["SUMMARY:M", "DTSTART;TZID=Europe/Prague:20260128T090000", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;COUNT=5", "EXDATE;TZID=Europe/Prague:20260228T090000"],
      ["SUMMARY:M", "RECURRENCE-ID;TZID=Europe/Prague:20260428T090000", "DTSTART;TZID=Europe/Prague:20260428T150000", "DURATION:PT1H"]);
    expect(starts(series(text, "2026-01-28T08:00:00Z", { start: at("2026-02-02T09:00") })))
      .toEqual(["2026-02-02T09:00", "2026-04-02T09:00", "2026-05-02T15:00", "2026-06-02T09:00"]);
  });
  test("keeps the last occurrence of a series with an end date", () => {
    const text = ics(["SUMMARY:E", "DTSTART:20260928T080000Z", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;UNTIL=20261109T080000Z"]);
    const moved = starts(series(text, "2026-09-28T08:00:00Z", { start: at("2026-09-28T11:00") }));
    expect(moved).toHaveLength(7);
    expect(moved.at(-1)).toBe("2026-11-09T10:00");
  });
  test("a series with an end date does not run longer when a month is skipped", () => {
    const text = ics(["SUMMARY:E", "DTSTART;TZID=Europe/Prague:20260125T090000", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;UNTIL=20260625T070000Z"]);
    expect(starts(series(text, "2026-01-25T08:00:00Z", { start: at("2026-01-29T09:00") })))
      .toEqual(["2026-01-29T09:00", "2026-03-29T09:00", "2026-04-29T09:00", "2026-05-29T09:00", "2026-06-29T09:00"]);
  });
  test("refuses when an exception has no clear counterpart", () => {
    const text = ics(["SUMMARY:31", "DTSTART;TZID=Europe/Prague:20260131T090000", "DURATION:PT1H", "RRULE:FREQ=MONTHLY;COUNT=5", "EXDATE;TZID=Europe/Prague:20260531T090000"]);
    expect(() => series(text, "2026-01-31T08:00:00Z", { start: at("2026-01-30T09:00") })).toThrowError(code("INVALID"));
  });
  test("refuses when the chosen occurrence would land on another day", () => {
    const text = ics(["SUMMARY:M", "DTSTART;TZID=Europe/Prague:20260128T090000", "DURATION:PT1H", "RRULE:FREQ=MONTHLY"]);
    expect(() => series(text, "2026-02-28T08:00:00Z", { start: at("2026-03-02T09:00") })).toThrowError(code("INVALID"));
  });
  test("to all-day when the deleted occurrence is stored in UTC near midnight", () => {
    const text = ics(["SUMMARY:N", "DTSTART;TZID=Europe/Prague:20261207T003000", "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=5", "EXDATE:20261207T233000Z"]);
    expect(starts(series(text, "2026-12-06T23:30:00Z", { start: day("2026-12-07") }))).toEqual(["2026-12-07", "2026-12-09", "2026-12-10", "2026-12-11"]);
  });
});

describe("changing a series from an occurrence that was already moved", () => {
  const moved = ics(["SUMMARY:W", "DTSTART;TZID=Europe/Prague:20261207T090000", "DTEND;TZID=Europe/Prague:20261207T100000", "RRULE:FREQ=WEEKLY;COUNT=3"],
    ["SUMMARY:W", "RECURRENCE-ID;TZID=Europe/Prague:20261214T090000", "DTSTART;TZID=Europe/Prague:20261215T110000", "DTEND;TZID=Europe/Prague:20261215T120000"]);
  test("moves everything by the difference the person asked for", () => {
    expect(starts(series(moved, "2026-12-14T08:00:00Z", { start: at("2026-12-15T12:00") }))).toEqual(["2026-12-07T10:00", "2026-12-15T12:00", "2026-12-21T10:00"]);
  });
  test("extends everything by the difference the person asked for", () => {
    const events = readOccurrences(series(moved, "2026-12-14T08:00:00Z", { end: at("2026-12-15T12:30") }), year2026, PRAGUE);
    expect(events.map((e) => e.end)).toEqual([at("2026-12-07T10:30"), at("2026-12-15T12:30"), at("2026-12-21T10:30")]);
  });
});

test("an end in another time zone stays there when the start moves", () => {
  const flight = ics(["SUMMARY:Flight", "DTSTART;TZID=Europe/Prague:20261218T100000", "DTEND;TZID=America/New_York:20261218T130000"]);
  const event = readEvent(updateIcs(flight, { start: at("2026-12-18T11:00") }, {}, now), undefined, PRAGUE);
  expect(event.end).toEqual(at("2026-12-18T14:00", "America/New_York"));
});

test("creating keeps a separate end time zone", () => {
  const text = createIcs({ title: "Flight", start: at("2026-12-18T10:00"), end: at("2026-12-18T13:00", "America/New_York") }, "u", now);
  expect(readEvent(text, undefined, PRAGUE).end).toEqual(at("2026-12-18T13:00", "America/New_York"));
});

test("an extra date stored in UTC can be changed without duplicating it", () => {
  const text = ics([...daily5, "RDATE:20261220T080000Z"]);
  const events = list(updateIcs(text, { title: "New" }, { recurrenceId: "2026-12-20T08:00:00Z", scope: "one" }, now));
  expect(events.slice(5).map((e) => [e.title, localStarts([e])[0]])).toEqual([["New", "2026-12-20T09:00"]]);
});

test("stopping the repeats does not bring back a deleted first occurrence", () => {
  const text = updateIcs(ics([...daily5, "EXDATE;TZID=Europe/Prague:20261207T090000"]), { recurrence: null }, { scope: "series" }, now);
  expect(localStarts(list(text))).toEqual(["2026-12-08T09:00"]);
});

test("text cannot add calendar properties", () => {
  const input = { title: "a\r\nATTENDEE:mailto:x@x.com", start: day("2026-12-18"), end: day("2026-12-18") };
  expect(() => createIcs({ ...input, url: "https://x/\r\nATTENDEE:mailto:victim@x.com" }, "u", now)).toThrowError(code("INVALID"));
  const text = createIcs({ ...input, notes: "one\r\ntwo\rthree\u0000\tfour" }, "u", now);
  expect(text).not.toMatch(/^ATTENDEE/m);
  expect(readEvent(text, undefined, PRAGUE).notes).toBe("one\ntwo\nthree\tfour");
});

describe("travel time", () => {
  const input = { title: "Lunch", start: at("2026-12-18T12:00"), end: at("2026-12-18T13:00") };
  test("is written the way iPhone stores it and read back", () => {
    const text = createIcs({ ...input, travelMinutes: 30 }, "u", now);
    expect(text).toContain("X-APPLE-TRAVEL-DURATION;VALUE=DURATION:PT30M\r\n");
    expect(readEvent(text, undefined, PRAGUE).travelMinutes).toBe(30);
  });
  test("can be changed, kept and removed", () => {
    const text = createIcs({ ...input, travelMinutes: 30 }, "u", now).replace("SUMMARY:", "X-APPLE-TRAVEL-START;X-TITLE=Home:\r\nSUMMARY:");
    const travel = (patch: Parameters<typeof updateIcs>[1]) => readEvent(updateIcs(text, patch, {}, now), undefined, PRAGUE).travelMinutes;
    expect(travel({ travelMinutes: 75 })).toBe(75);
    expect(travel({ title: "New" })).toBe(30);
    expect(travel({ travelMinutes: 0 })).toBeUndefined();
    expect(updateIcs(text, { travelMinutes: null }, {}, now)).not.toContain("TRAVEL");
  });
  test("changes one occurrence or the series", () => {
    const one = updateIcs(ics(daily5), { travelMinutes: 15 }, { recurrenceId: "2026-12-08T08:00:00Z", scope: "one" }, now);
    expect(list(one).map((e) => e.travelMinutes)).toEqual([undefined, 15, undefined, undefined, undefined]);
    expect(list(updateIcs(ics(daily5), { travelMinutes: 15 }, { scope: "series" }, now)).map((e) => e.travelMinutes)).toEqual([15, 15, 15, 15, 15]);
  });
  test("is refused for all-day events and impossible values", () => {
    const allDay = { title: "D", start: day("2026-12-18"), end: day("2026-12-18") };
    expect(() => createIcs({ ...allDay, travelMinutes: 30 }, "u", now)).toThrowError(code("INVALID"));
    expect(() => updateIcs(createIcs(allDay, "u", now), { travelMinutes: 30 }, {}, now)).toThrowError(code("INVALID"));
    for (const travelMinutes of [-5, 1.5, 100_000]) expect(() => createIcs({ ...input, travelMinutes }, "u", now)).toThrowError(code("INVALID"));
  });
});

describe("reminders at a fixed time", () => {
  const alarm = (trigger: string, ...more: string[]) => ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:R", `TRIGGER;VALUE=DATE-TIME:${trigger}`, ...more, "END:VALARM"];
  const event = (...extra: string[]) => ics(["SUMMARY:E", "DTSTART;TZID=Europe/Prague:20261218T120000", "DURATION:PT1H", ...extra]);
  const read = (text: string) => readEvent(text, undefined, PRAGUE).reminderMinutes;
  test("are shown in minutes before the start, or before the departure", () => {
    expect(read(event(...alarm("20261218T103000Z")))).toEqual([30]);
    expect(read(event("X-APPLE-TRAVEL-DURATION;VALUE=DURATION:PT20M", ...alarm("20261218T103000Z")))).toEqual([10]);
  });
  test("ignores snoozed reminders and Apple's placeholder from 1976", () => {
    expect(read(event(...alarm("20261218T103000Z", "RELATED-TO;RELTYPE=SNOOZE:x"), ...alarm("19760401T005545Z")))).toEqual([]);
  });
  test("move together with the event", () => {
    const moved = updateIcs(event(...alarm("20261218T103000Z")), { start: at("2026-12-20T15:00") }, {}, now, PRAGUE);
    expect(read(moved)).toEqual([30]);
    expect(moved).toContain("TRIGGER;VALUE=DATE-TIME:20261220T133000Z");
  });
  test("stay when only the title changes and are replaced or cleared on request", () => {
    const text = event(...alarm("20261218T103000Z"));
    expect(updateIcs(text, { title: "New" }, {}, now, PRAGUE)).toContain("20261218T103000Z");
    expect(read(updateIcs(text, { reminderMinutes: [15] }, {}, now, PRAGUE))).toEqual([15]);
    expect(updateIcs(text, { reminderMinutes: null }, {}, now, PRAGUE)).not.toContain("VALARM");
  });
  test("in a series belong to the first occurrence and are not repeated by changing another one", () => {
    const text = ics([...daily5, ...alarm("20261207T073000Z")]);
    expect(list(text).map((e) => e.reminderMinutes)).toEqual([[30], [], [], [], []]);
    const changed = updateIcs(text, { title: "X" }, { recurrenceId: "2026-12-09T08:00:00Z", scope: "one" }, now, PRAGUE);
    expect(changed.match(/BEGIN:VALARM/g)).toHaveLength(1);
    expect(list(updateIcs(text, { start: at("2026-12-07T11:00") }, { recurrenceId: "2026-12-07T08:00:00Z", scope: "series" }, now, PRAGUE))[0]!.reminderMinutes).toEqual([30]);
  });
});

describe("splitting a series", () => {
  const split = (text: string, id: string) => splitSeries(text, id, "tail-1", now, PRAGUE);
  const both = (text: string, id: string) => { const { head, tail } = split(text, id); return [starts(head!), starts(tail)]; };
  const S = (rule: string, ...extra: string[]) => ["SUMMARY:S", "DTSTART;TZID=Europe/Prague:20260302T090000", "DURATION:PT1H", `RRULE:${rule}`, ...extra];

  test("by count, with deleted and changed occurrences on both sides", () => {
    const text = ics(S("FREQ=WEEKLY;COUNT=6", "EXDATE;TZID=Europe/Prague:20260309T090000", "EXDATE;TZID=Europe/Prague:20260330T090000"),
      ["SUMMARY:C", "RECURRENCE-ID;TZID=Europe/Prague:20260406T090000", "DTSTART;TZID=Europe/Prague:20260406T140000", "DURATION:PT1H"]);
    expect(both(text, "2026-03-16T08:00:00Z")).toEqual([["2026-03-02T09:00"], ["2026-03-16T09:00", "2026-03-23T09:00", "2026-04-06T14:00"]]);
    const { head, tail } = split(text, "2026-03-16T08:00:00Z");
    expect(head).not.toContain("COUNT");
    expect(tail).toContain("COUNT=4");
    expect(new Set(tail.match(/^UID:.*$/gm))).toEqual(new Set(["UID:tail-1"]));
    expect(head).toContain("UID:test-1");
    expect(head).not.toContain("SUMMARY:C");
  });
  test("with an end date, every other week and several weekdays", () => {
    const text = ics(S("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20260408T070000Z"));
    const all = starts(text);
    const [head, tail] = both(text, "2026-03-18T08:00:00Z");
    expect([...head!, ...tail!]).toEqual(all);
    expect(tail![0]).toBe("2026-03-18T09:00");
  });
  test("endless and all-day", () => {
    const text = ics(["SUMMARY:D", "DTSTART;VALUE=DATE:20261201", "RRULE:FREQ=WEEKLY"]);
    expect(both(text, "2026-12-15")).toEqual([["2026-12-01", "2026-12-08"], ["2026-12-15", "2026-12-22", "2026-12-29"]]);
  });
  test("from an occurrence that was moved", () => {
    const text = ics(S("FREQ=WEEKLY;COUNT=4"), ["SUMMARY:S", "RECURRENCE-ID;TZID=Europe/Prague:20260316T090000", "DTSTART;TZID=Europe/Prague:20260317T110000", "DURATION:PT1H"]);
    expect(both(text, "2026-03-16T08:00:00Z")).toEqual([["2026-03-02T09:00", "2026-03-09T09:00"], ["2026-03-17T11:00", "2026-03-23T09:00"]]);
  });
  test("has no first part when nothing takes place before", () => {
    expect(split(ics(S("FREQ=WEEKLY;COUNT=4")), "2026-03-02T08:00:00Z").head).toBeUndefined();
    expect(split(ics(S("FREQ=WEEKLY;COUNT=4", "EXDATE;TZID=Europe/Prague:20260302T090000")), "2026-03-09T08:00:00Z").head).toBeUndefined();
  });
  test("is refused when the parts would not add up to the same series", () => {
    const text = ics(S("FREQ=WEEKLY;INTERVAL=2;COUNT=6", "RDATE;TZID=Europe/Prague:20260324T090000"));
    expect(() => split(text, "2026-03-24T08:00:00Z")).toThrowError(code("INVALID"));
  });
});

describe("repeat days", () => {
  const input = (start: string, recurrence: EventInput["recurrence"]): EventInput => ({ title: "T", start: at(`${start}T18:00`), end: at(`${start}T19:00`), recurrence });
  const starts = (text: string) => localStarts(readOccurrences(text, { from: "2026-01-01T00:00:00Z", to: "2029-12-31T00:00:00Z" }, PRAGUE)).map((s) => s.slice(0, 10));
  test("a yearly weekday stays in the month of the start", () => {
    const text = createIcs(input("2026-11-26", { frequency: "yearly", byDay: ["4TH"] }), "u", now);
    expect(starts(text)).toEqual(["2026-11-26", "2027-11-25", "2028-11-23", "2029-11-22"]);
    const last = createIcs(input("2026-05-25", { frequency: "yearly", byDay: ["-1MO"], count: 3 }), "u", now);
    expect(starts(last)).toEqual(["2026-05-25", "2027-05-31", "2028-05-29"]);
  });
  test("a changed rule uses the month of the new start", () => {
    const text = createIcs(input("2026-11-26", { frequency: "yearly", count: 2 }), "u", now);
    const moved = updateIcs(text, { start: at("2026-10-08T18:00"), recurrence: { frequency: "yearly", byDay: ["2TH"], count: 2 } }, { scope: "series" }, now, PRAGUE);
    expect(starts(moved)).toEqual(["2026-10-08", "2027-10-14"]);
  });
  test.each([
    ["2026-12-21", { frequency: "weekly", byDay: ["TU"], count: 3 }],
    ["2026-12-21", { frequency: "monthly", byDay: ["2MO"] }],
    ["2026-12-21", { frequency: "monthly", byDay: ["-1MO"] }],
    ["2026-12-21", { frequency: "yearly", byDay: ["MO"] }],
    ["2026-12-21", { frequency: "daily", byDay: ["3MO"] }],
  ] as const)("a start %s that does not fit %o is refused", (start, recurrence) => {
    expect(() => createIcs(input(start, { ...recurrence, byDay: [...recurrence.byDay] }), "u", now)).toThrowError(code("INVALID"));
  });
  test("a start on any of the days is accepted", () => {
    expect(starts(createIcs(input("2026-12-23", { frequency: "weekly", byDay: ["MO", "WE"], count: 3 }), "u", now))).toEqual(["2026-12-23", "2026-12-28", "2026-12-30"]);
    expect(starts(createIcs(input("2026-12-28", { frequency: "monthly", byDay: ["-1MO"], count: 2 }), "u", now))).toEqual(["2026-12-28", "2027-01-25"]);
  });
});

test("travel time disappears when an event becomes all-day", () => {
  const travel = ["X-APPLE-TRAVEL-DURATION;VALUE=DURATION:PT30M", "X-APPLE-TRAVEL-START:x"];
  expect(updateIcs(ics([...single, ...travel]), { start: day("2026-12-19") }, {}, now, PRAGUE)).not.toContain("X-APPLE-TRAVEL");
  const series = updateIcs(ics([...daily5, ...travel]), { start: day("2026-12-08") }, { scope: "series" }, now, PRAGUE);
  expect(series).not.toContain("X-APPLE-TRAVEL");
  expect(updateIcs(ics([...single, ...travel]), { start: at("2026-12-19T10:00") }, {}, now, PRAGUE)).toContain("X-APPLE-TRAVEL-DURATION");
});

test("stopping the repeats keeps the earliest event, not an extra date added later", () => {
  const series = (extra: string) => ics([...daily5, extra]);
  const stop = (text: string) => readEvent(updateIcs(text, { recurrence: null }, { scope: "series" }, now), undefined, "Europe/Prague").start;
  const first = stop(ics(daily5));
  expect(stop(series("RDATE;TZID=Europe/Prague:20270320T090000"))).toEqual(first);
  expect(stop(series("RDATE;TZID=Europe/Prague:20261101T090000"))).toMatchObject({ local: "2026-11-01T09:00" });
});

test("stopping the repeats keeps what was changed in the first event", () => {
  const first = list(ics(daily5))[0]!.recurrenceId;
  const change = (patch: Parameters<typeof updateIcs>[1]) => updateIcs(ics(daily5), patch, { recurrenceId: first, scope: "one" }, now);
  const own = change({ title: "Own", start: at("2026-12-07T15:00") });
  const stopped = list(updateIcs(own, { recurrence: null }, { scope: "series" }, now));
  expect(stopped.map((e) => [e.title, e.isRecurring, localStarts([e])[0]])).toEqual([["Own", false, "2026-12-07T15:00"]]);
  const renamed = list(updateIcs(own, { recurrence: null, title: "New" }, { scope: "series" }, now));
  expect(renamed.map((e) => [e.title, localStarts([e])[0]])).toEqual([["New", "2026-12-07T15:00"]]);
  // A cancelled first event must not be all that is left.
  const cancelled = change({ title: "Own" }).replace("SUMMARY:Own", "SUMMARY:Own\r\nSTATUS:CANCELLED");
  expect(list(updateIcs(cancelled, { recurrence: null }, { scope: "series" }, now))[0]!.cancelled).toBeUndefined();
});
