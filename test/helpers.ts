import { tzlib_get_ical_block } from "timezones-ical-library";

/** Wraps VEVENT bodies (one array of lines per VEVENT) into a calendar with the zones it uses. */
export function ics(...events: string[][]): string {
  const body = events.map((lines) => ["BEGIN:VEVENT", "UID:test-1", "DTSTAMP:20260101T000000Z", ...lines, "END:VEVENT"].join("\r\n"));
  const zones = [...new Set(body.join("\n").match(/TZID=[^:;]+/g) ?? [])].map((z) => (tzlib_get_ical_block(z.slice(5)) as string[])[0]);
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...zones, ...body, "END:VCALENDAR", ""].join("\r\n");
}
export const PRAGUE = "Europe/Prague";
export const daily5 = [
  "SUMMARY:Daily", "DTSTART;TZID=Europe/Prague:20261207T090000", "DTEND;TZID=Europe/Prague:20261207T100000", "RRULE:FREQ=DAILY;COUNT=5",
];
export const december = { from: "2026-12-01T00:00:00+01:00", to: "2027-01-01T00:00:00+01:00" };
export const localStarts = (events: { start: import("../src/calendar/types.ts").EventTime }[]) =>
  events.map((e) => (e.start.kind === "date" ? e.start.date : e.start.local));
