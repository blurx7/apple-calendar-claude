import ICAL from "ical.js";
import { DateTime } from "luxon";
import {
  DAY, ianaZone, isRecurringMaster, parseCalendar, readTime, slotKey, slots, splitEvents, startOf, toIsoDate, untilWall, type TimeValue,
} from "./ics-common.ts";
import { CalendarError, type CalendarEvent, type EventTime, type Range, type Recurrence } from "./types.ts";

/** All-day: whole days. Timed: milliseconds. */
export function durationOf(event: ICAL.Component, root: ICAL.Component, timezone: string): number {
  const start = startOf(event, root, timezone);
  const end = readTime(event, "dtend", root, timezone);
  if (start.isDate) {
    if (end) return Math.max(1, Math.round(end.wall.diff(start.wall).as("days")));
    const days = (event.getFirstPropertyValue("duration") as ICAL.Duration | null)?.toSeconds() ?? 86_400;
    return Math.max(1, Math.round(days / 86_400));
  }
  if (end) return Math.max(0, end.zone.toMs(end.wall) - start.zone.toMs(start.wall));
  return Math.max(0, ((event.getFirstPropertyValue("duration") as ICAL.Duration | null)?.toSeconds() ?? 0) * 1000);
}

export function readRecurrence(event: ICAL.Component, start: TimeValue): Recurrence | undefined {
  const rule = event.getFirstPropertyValue("rrule") as unknown as ICAL.Recur | null;
  if (!rule) return undefined;
  const result: Recurrence = { frequency: rule.freq.toLowerCase() as Recurrence["frequency"], rule: rule.toString() };
  if (rule.interval > 1) result.interval = rule.interval;
  if (rule.count) result.count = rule.count;
  const until = untilWall(rule, start);
  if (until) result.until = toIsoDate(until);
  if (rule.parts.BYDAY?.length) result.byDay = [...rule.parts.BYDAY];
  return result;
}

/** Alarms the plugin understands: shown or played at an offset from the start. */
export function relativeAlarms(event: ICAL.Component): { alarm: ICAL.Component; minutes: number }[] {
  return event.getAllSubcomponents("valarm").flatMap((alarm) => {
    const action = String(alarm.getFirstPropertyValue("action") ?? "").toUpperCase();
    const trigger = alarm.getFirstProperty("trigger");
    const value = trigger?.getFirstValue() as unknown;
    if (!["DISPLAY", "AUDIO"].includes(action) || !(value instanceof ICAL.Duration)) return [];
    if (String(trigger!.getFirstParameter("related") ?? "START").toUpperCase() === "END") return [];
    const minutes = Math.round(-value.toSeconds() / 60);
    return [{ alarm, minutes: minutes === 0 ? 0 : minutes }];
  });
}

/** Alarms set to an exact moment. They do not follow the event by themselves. */
export function fixedAlarms(event: ICAL.Component): { alarm: ICAL.Component; ms: number }[] {
  return event.getAllSubcomponents("valarm").flatMap((alarm) => {
    const action = String(alarm.getFirstPropertyValue("action") ?? "").toUpperCase();
    const value = alarm.getFirstPropertyValue("trigger") as unknown;
    // A snoozed reminder is linked to the original one.
    if (!["DISPLAY", "AUDIO"].includes(action) || !(value instanceof ICAL.Time) || alarm.hasProperty("related-to")) return [];
    return [{ alarm, ms: value.toUnixTime() * 1000 }];
  });
}
const YEAR_MINUTES = 366 * 1440;

export function textOf(event: ICAL.Component, name: string): string | undefined {
  const value = event.getFirstPropertyValue(name);
  return value === null || value === undefined || value === "" ? undefined : String(value);
}

export const TRAVEL = "x-apple-travel-duration", TRAVEL_START = "x-apple-travel-start";

export function travelOf(event: ICAL.Component): number | undefined {
  const value = event.getFirstPropertyValue(TRAVEL) as unknown;
  const minutes = value instanceof ICAL.Duration ? Math.round(value.toSeconds() / 60) : 0;
  return minutes > 0 ? minutes : undefined;
}

function people(event: ICAL.Component, status?: string): string[] {
  const all = event.getAllProperties("attendee");
  return all.filter((p) => !status || String(p.getFirstParameter("partstat") ?? "").toUpperCase() === status).map((p) => {
    const address = String(p.getFirstValue()).replace(/^mailto:/i, "");
    const name = p.getFirstParameter("cn");
    return name && name !== address ? `${name} <${address}>` : address;
  });
}

export interface Occurrence { event: CalendarEvent; startMs: number; endMs: number }

export function toOccurrence(
  component: ICAL.Component, root: ICAL.Component, timezone: string, slot: TimeValue | undefined, series: { master?: ICAL.Component; recurring: boolean },
): Occurrence {
  const isOverride = component.hasProperty("recurrence-id");
  const start = !isOverride && slot ? slot : startOf(component, root, timezone);
  const duration = durationOf(component, root, timezone);
  const user = ianaZone(timezone);
  const show = (ms: number, zone = start.zone): EventTime => {
    const shown = zone.iana && zone.iana !== "UTC" ? zone : user;
    return { kind: "datetime", local: shown.toWall(ms).toFormat("yyyy-MM-dd'T'HH:mm"), timezone: shown.iana! };
  };
  let times: { start: EventTime; end: EventTime; startMs: number; endMs: number };
  if (start.isDate) {
    const last = start.wall.plus({ days: duration - 1 });
    times = {
      start: { kind: "date", date: toIsoDate(start.wall) }, end: { kind: "date", date: toIsoDate(last) },
      startMs: user.toMs(start.wall), endMs: user.toMs(last.plus({ days: 1 })),
    };
  } else {
    const startMs = start.zone.toMs(start.wall);
    const endMs = startMs + duration;
    times = { start: show(startMs), end: show(endMs, readTime(component, "dtend", root, timezone)?.zone), startMs, endMs };
  }
  const event: CalendarEvent = {
    uid: textOf(component, "uid") ?? "",
    isRecurring: series.recurring,
    title: textOf(component, "summary") ?? "",
    start: times.start,
    end: times.end,
    reminderMinutes: relativeAlarms(component).map((a) => a.minutes),
    attendees: people(component),
  };
  // An exact moment comes once, so in a series it belongs to the first occurrence. Apple also stores a placeholder from 1976.
  if (isOverride || !slot || slotKey(slot) === slotKey(startOf(component, root, timezone))) {
    const base = times.startMs - (start.isDate ? 0 : (travelOf(component) ?? 0) * 60_000);
    const fixed = fixedAlarms(component).map((a) => Math.round((base - a.ms) / 60_000));
    event.reminderMinutes.push(...fixed.filter((m) => Math.abs(m) <= YEAR_MINUTES));
  }
  if (series.recurring && slot) event.recurrenceId = slotKey(slot);
  const location = textOf(component, "location"), notes = textOf(component, "description"), url = textOf(component, "url");
  if (location) event.location = location;
  if (notes) event.notes = notes;
  if (url) event.url = url;
  const declined = people(component, "DECLINED");
  if (declined.length) event.declinedBy = declined;
  const travel = travelOf(component);
  if (travel) event.travelMinutes = travel;
  if (String(component.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED") event.cancelled = true;
  if (String(component.getFirstPropertyValue("transp") ?? "").toUpperCase() === "TRANSPARENT") event.showsAsFree = true;
  const recurrence = series.master && readRecurrence(series.master, startOf(series.master, root, timezone));
  if (recurrence) event.recurrence = recurrence;
  return { event, startMs: times.startMs, endMs: times.endMs };
}

function* occurrences(text: string, timezone: string, untilMs: number, fromMs = -Infinity): Generator<Occurrence> {
  const { root, master, overrides } = splitEvents(parseCalendar(text));
  const replaced = new Set<string>();
  const recurring = overrides.length > 0 || (!!master && isRecurringMaster(master));
  for (const override of overrides) {
    const slot = readTime(override, "recurrence-id", root, timezone)!;
    replaced.add(slotKey(slot));
    yield toOccurrence(override, root, timezone, slot, { master, recurring });
  }
  if (!master) return;
  if (!recurring) {
    yield toOccurrence(master, root, timezone, undefined, { recurring });
    return;
  }
  // An occurrence that began before the period may still be running in it.
  const length = durationOf(master, root, timezone) * (startOf(master, root, timezone).isDate ? DAY : 1);
  for (const slot of slots(master, root, timezone, untilMs, fromMs - length - 2 * DAY)) {
    if (!replaced.has(slotKey(slot))) yield toOccurrence(master, root, timezone, slot, { master, recurring });
  }
}

export function parseRange(range: Range): { from: number; to: number } {
  const from = DateTime.fromISO(range.from).toMillis(), to = DateTime.fromISO(range.to).toMillis();
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw new CalendarError("INVALID", "The period is invalid: its end must be after its start");
  return { from, to };
}

export function readOccurrences(text: string, range: Range, timezone: string): CalendarEvent[] {
  const { from, to } = parseRange(range);
  return [...occurrences(text, timezone, to, from)]
    .filter((o) => o.startMs < to && (o.endMs > from || (o.endMs === o.startMs && o.startMs >= from)))
    .sort((a, b) => a.startMs - b.startMs)
    .map((o) => o.event);
}

/** Without `recurrenceId`: the event itself, or the first occurrence of a series. */
export function readEvent(text: string, recurrenceId: string | undefined, timezone: string): CalendarEvent {
  const slotMs = recurrenceId === undefined ? undefined : new Date(recurrenceId).getTime();
  if (recurrenceId === undefined) {
    const { root, master } = splitEvents(parseCalendar(text));
    if (master) return toOccurrence(master, root, timezone, undefined, { master, recurring: isRecurringMaster(master) }).event;
  }
  for (const o of occurrences(text, timezone, slotMs === undefined ? Infinity : slotMs + 2 * DAY, slotMs)) {
    if (recurrenceId === undefined || o.event.recurrenceId === recurrenceId) return o.event;
  }
  throw new CalendarError("NOT_FOUND", "This event no longer exists");
}

export function hasOccurrences(text: string, timezone: string): boolean {
  return !occurrences(text, timezone, Infinity).next().done;
}

/** Attendees of the event and of every separately changed occurrence. */
export function allAttendees(text: string): string[] {
  return [...new Set(parseCalendar(text).getAllSubcomponents("vevent").flatMap((event) => people(event)))];
}
