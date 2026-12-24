import ICAL from "ical.js";
import { DateTime, IANAZone } from "luxon";
import { tzlib_get_ical_block } from "timezones-ical-library";
import {
  DAY, ianaZone, isRecurringMaster, MAX_INTERVAL, parseCalendar, readTime, ruleSlots, slotKey, slots, splitEvents, startOf, timeValues, toIcalTime, toIsoDate,
  type EventParts, type TimeValue, type Zone,
} from "./ics-common.ts";
import { durationOf, fixedAlarms, relativeAlarms, textOf, toOccurrence, TRAVEL, TRAVEL_START, travelOf } from "./ics-read.ts";
import { CalendarError, type EventInput, type EventPatch, type EventTime, type Recurrence, type Scope } from "./types.ts";

const invalid = (message: string) => new CalendarError("INVALID", message);
const notFound = () => new CalendarError("NOT_FOUND", "This event no longer exists");

// ---------- times ----------

/** A time ready to be written. `tzid` is the name used in the file; undefined means floating. */
interface Stamp extends TimeValue {
  tzid?: string;
}

function toStamp(time: EventTime): Stamp {
  if (time.kind === "date") {
    const wall = DateTime.fromFormat(time.date, "yyyy-MM-dd", { zone: "utc" });
    if (!wall.isValid) throw invalid(`Invalid date: ${time.date}`);
    return { isDate: true, wall, zone: ianaZone("UTC") };
  }
  const wall = DateTime.fromFormat(time.local, "yyyy-MM-dd'T'HH:mm", { zone: "utc" });
  if (!wall.isValid) throw invalid(`Invalid time: ${time.local}`);
  if (!IANAZone.isValidZone(time.timezone)) throw invalid(`Unknown time zone: ${time.timezone}`);
  return { isDate: false, wall, zone: ianaZone(time.timezone), tzid: time.timezone };
}

function checkPeriod(start: EventTime, end: EventTime): void {
  const from = toStamp(start), to = toStamp(end);
  if (from.isDate !== to.isDate) throw invalid("Start and end must both be dates or both be times");
  const ordered = from.isDate ? to.wall >= from.wall : to.zone.toMs(to.wall) >= from.zone.toMs(from.wall);
  if (!ordered) throw invalid("The event ends before it starts");
}

function ensureZone(root: ICAL.Component, tzid: string): void {
  if (root.getAllSubcomponents("vtimezone").some((z) => z.getFirstPropertyValue("tzid") === tzid)) return;
  const block = tzlib_get_ical_block(tzid);
  if (!Array.isArray(block)) throw invalid(`Time zone is not supported: ${tzid}`);
  const zone = new ICAL.Component(ICAL.parse(block[0]!) as never);
  zone.updatePropertyWithValue("tzid", tzid);
  root.addSubcomponent(zone);
}

function setTimes(component: ICAL.Component, root: ICAL.Component, name: string, stamps: Stamp[]): void {
  component.removeAllProperties(name);
  // All-day events have no travel time.
  if (name === "dtstart" && stamps[0]?.isDate) for (const travel of [TRAVEL, TRAVEL_START]) component.removeAllProperties(travel);
  for (const stamp of stamps) {
    const value = toIcalTime(stamp.wall, stamp.isDate);
    const prop = new ICAL.Property(name);
    if (stamp.isDate) prop.resetType("date");
    else if (stamp.tzid === "UTC") value.zone = ICAL.Timezone.utcTimezone;
    else if (stamp.tzid) {
      ensureZone(root, stamp.tzid);
      prop.setParameter("tzid", stamp.tzid);
    }
    prop.setValue(value);
    component.addProperty(prop);
  }
}

interface EndZone { zone: Zone; tzid?: string }

/** Length of an event: whole days for all-day events, milliseconds otherwise. */
function setEnd(component: ICAL.Component, root: ICAL.Component, start: Stamp, length: number, ownZone?: EndZone): void {
  component.removeAllProperties("duration");
  if (start.isDate) {
    setTimes(component, root, "dtend", [{ ...start, wall: start.wall.plus({ days: length }) }]);
    return;
  }
  const end = { ...start, ...ownZone };
  setTimes(component, root, "dtend", [{ ...end, wall: end.zone.toWall(start.zone.toMs(start.wall) + length) }]);
}

/** The zone of the end when it differs from the zone of the start, as for flights. */
function endZoneOf(event: ICAL.Component, root: ICAL.Component, timezone: string): EndZone | undefined {
  const start = startOf(event, root, timezone), end = readTime(event, "dtend", root, timezone);
  if (!end || end.isDate || start.isDate) return undefined;
  const tzid = tzidOf(event, "dtend", end);
  return tzid === tzidOf(event, "dtstart", start) ? undefined : { zone: end.zone, tzid };
}

function lengthOf(start: EventTime, end: EventTime): number {
  const from = toStamp(start), to = toStamp(end);
  return from.isDate ? Math.round(to.wall.diff(from.wall).as("days")) + 1 : to.zone.toMs(to.wall) - from.zone.toMs(from.wall);
}

/** New start and length after a patch, or undefined when the patch does not touch them. */
function patchedTimes(current: { start: EventTime; end: EventTime }, patch: EventPatch): { start: EventTime; length: number; endZone?: EndZone } | undefined {
  if (patch.start === null || patch.end === null) throw invalid("Start and end cannot be cleared");
  if (!patch.start && !patch.end) return undefined;
  const start = patch.start ?? current.start;
  if (patch.end) {
    checkPeriod(start, patch.end);
    const end = toStamp(patch.end);
    return { start, length: lengthOf(start, patch.end), ...(start.kind === "datetime" && end.tzid !== start.timezone && { endZone: end }) };
  }
  toStamp(start);
  if (start.kind === current.start.kind) return { start, length: lengthOf(current.start, current.end) };
  return { start, length: start.kind === "date" ? 1 : 3_600_000 };
}

// ---------- recurrence ----------

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function utcUntil(ms: number): ICAL.Time {
  const t = toIcalTime(DateTime.fromMillis(ms, { zone: "utc" }), false);
  t.zone = ICAL.Timezone.utcTimezone;
  return t;
}

/** Whether a date is "MO", "2MO" or "-1FR" of its month. */
function fallsOn(wall: DateTime, byDay: string): boolean {
  if (WEEKDAYS[wall.weekday % 7] !== byDay.slice(-2)) return false;
  const n = Number(byDay.slice(0, -2));
  return n === 0 || n === (n > 0 ? Math.ceil(wall.day / 7) : -Math.ceil((wall.daysInMonth! - wall.day + 1) / 7));
}

function setRecurrence(event: ICAL.Component, recurrence: Recurrence, start: TimeValue): void {
  const { frequency, interval, count, until, byDay } = recurrence;
  if (count !== undefined && until !== undefined) throw invalid("Use either a number of repeats or an end date, not both");
  if (count !== undefined && (!Number.isInteger(count) || count < 1)) throw invalid("The number of repeats must be 1 or more");
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 1 || interval > MAX_INTERVAL)) throw invalid(`The repeat interval must be from 1 to ${MAX_INTERVAL}`);
  if (byDay?.some((d) => !/^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/.test(d))) throw invalid("Weekdays must look like MO, 2MO or -1FR");
  if (["daily", "weekly"].includes(frequency) && byDay?.some((d) => d.length > 2)) throw invalid("Numbered weekdays work only for monthly and yearly repeats");
  if (frequency === "yearly" && byDay?.some((d) => d.length === 2)) throw invalid("Yearly repeats need numbered weekdays such as 4TH or -1MO");
  // The start always takes place, so one outside the rule would be an extra event.
  if (byDay?.length && !byDay.some((d) => fallsOn(start.wall, d))) {
    throw invalid(`The first event is on ${toIsoDate(start.wall)}, which is not one of the repeat days (${byDay.join(", ")}). Pass a start on one of them`);
  }
  const data: Record<string, unknown> = { freq: frequency.toUpperCase() };
  if (interval && interval > 1) data.interval = interval;
  if (count) data.count = count;
  if (byDay?.length) data.byday = byDay;
  // Without a month "4TH" would mean the fourth Thursday of the year.
  if (byDay?.length && frequency === "yearly") data.bymonth = start.wall.month;
  const rule = ICAL.Recur.fromData(data as never);
  if (until !== undefined) {
    const last = toStamp({ kind: "date", date: until }).wall;
    if (last < start.wall.startOf("day")) throw invalid("The repeats end before the event starts");
    rule.until = start.isDate ? toIcalTime(last, true) : utcUntil(start.zone.toMs(last.set({ hour: 23, minute: 59, second: 59 })));
  }
  event.removeAllProperties("rrule");
  event.updatePropertyWithValue("rrule", rule);
}

const shiftWeekday = (day: string, days: number) => WEEKDAYS[(((WEEKDAYS.indexOf(day) + days) % 7) + 7) % 7]!;

/** Moves a rule's weekdays together with the start of the series. Its end is set afterwards. */
function shiftRule(master: ICAL.Component, days: number): void {
  const prop = master.getFirstProperty("rrule");
  if (!prop) return;
  const rule = (prop.getFirstValue() as unknown as ICAL.Recur).clone();
  const parts = rule.parts as Record<string, unknown[] | undefined>;
  const names = Object.keys(parts).filter((name) => parts[name]?.length);
  const plainWeekdays = rule.freq === "WEEKLY" && names.every((n) => n === "BYDAY");
  if (names.some((n) => ["BYHOUR", "BYMINUTE", "BYSECOND"].includes(n)) || (days !== 0 && names.length > 0 && !plainWeekdays)) {
    throw invalid("This series repeats on specific days. Pass the new repeat rule together with the new date");
  }
  if (days !== 0 && plainWeekdays) {
    if (parts.BYDAY) parts.BYDAY = (parts.BYDAY as string[]).map((d) => shiftWeekday(d, days));
    rule.wkst = ICAL.Recur.icalDayToNumericDay(shiftWeekday(ICAL.Recur.numericDayToIcalDay(rule.wkst), days)) as typeof rule.wkst;
  }
  setRule(master, rule, null);
}

function setRule(master: ICAL.Component, rule: ICAL.Recur, until: ICAL.Time | null): void {
  rule.until = until as never;
  master.removeAllProperties("rrule");
  master.updatePropertyWithValue("rrule", rule);
}

// ---------- fields ----------

const TEXT_FIELDS = { title: "summary", location: "location", notes: "description", url: "url" } as const;

/** Control characters could break out of the value and add properties such as ATTENDEE. */
function clean(name: string, value: string): string {
  if (name === "url") {
    if (/[\u0000-\u0020\u007f]/.test(value.trim())) throw invalid("The link contains spaces or control characters");
    return value.trim();
  }
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

function setText(event: ICAL.Component, name: string, value: string | null): void {
  const text = value && clean(name, value);
  event.removeAllProperties(name);
  if (text) event.addPropertyWithValue(name, text);
}

function setReminders(event: ICAL.Component, minutes: number[]): void {
  for (const { alarm } of [...relativeAlarms(event), ...fixedAlarms(event)]) event.removeSubcomponent(alarm);
  for (const before of minutes) {
    if (!Number.isInteger(before)) throw invalid("Reminders must be whole minutes");
    const alarm = new ICAL.Component("valarm");
    alarm.addPropertyWithValue("action", "DISPLAY");
    alarm.addPropertyWithValue("description", "Reminder");
    alarm.addPropertyWithValue("trigger", ICAL.Duration.fromSeconds(-before * 60));
    event.addSubcomponent(alarm);
  }
}

const MAX_TRAVEL = 24 * 60;

function setTravel(event: ICAL.Component, minutes: number | null): void {
  event.removeAllProperties(TRAVEL);
  if (!minutes) {
    event.removeAllProperties(TRAVEL_START);
    return;
  }
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_TRAVEL) throw invalid("Travel time must be whole minutes, one day at most");
  if (event.getFirstProperty("dtstart")?.type === "date") throw invalid("All-day events cannot have travel time");
  const prop = new ICAL.Property(TRAVEL);
  prop.resetType("duration");
  prop.setValue(ICAL.Duration.fromSeconds(minutes * 60));
  event.addProperty(prop);
}

const remindersKey = (event: ICAL.Component) =>
  [relativeAlarms(event).map((a) => a.minutes), fixedAlarms(event).map((a) => a.ms)].map((l) => l.sort((a, b) => a - b).join()).join("|");

/** Remembers where each event starts; the returned function moves its fixed-time reminders by the same amount. */
function followStarts(root: ICAL.Component, timezone: string): () => void {
  const msOf = (event: ICAL.Component) => { const s = startOf(event, root, timezone); return (s.isDate ? ianaZone(timezone) : s.zone).toMs(s.wall); };
  const before = root.getAllSubcomponents("vevent").map((event) => ({ event, ms: msOf(event), alarms: fixedAlarms(event) })).filter((e) => e.alarms.length);
  return () => {
    const left = new Set(root.getAllSubcomponents("vevent"));
    for (const { event, ms, alarms } of before) {
      const shift = left.has(event) ? msOf(event) - ms : 0;
      const kept = new Set(event.getAllSubcomponents("valarm"));
      if (shift) for (const a of alarms) if (kept.has(a.alarm)) a.alarm.getFirstProperty("trigger")!.setValue(utcUntil(a.ms + shift));
    }
  };
}

/** `follows`: change a field only where it still equals the old value of this component. */
function applyFields(event: ICAL.Component, patch: EventPatch, follows?: ICAL.Component): void {
  if (patch.title !== undefined && !patch.title?.trim()) throw invalid("The event needs a title");
  for (const [field, name] of Object.entries(TEXT_FIELDS) as [keyof typeof TEXT_FIELDS, string][]) {
    const value = patch[field];
    if (value === undefined || (follows && textOf(event, name) !== textOf(follows, name))) continue;
    setText(event, name, value);
    // Apple keeps the map point separately; a stale one would contradict the new address.
    if (field === "location") event.removeAllProperties("x-apple-structured-location");
  }
  if (patch.reminderMinutes !== undefined && (!follows || remindersKey(event) === remindersKey(follows))) {
    setReminders(event, patch.reminderMinutes ?? []);
  }
  if (patch.travelMinutes !== undefined && (!follows || travelOf(event) === travelOf(follows))) setTravel(event, patch.travelMinutes);
}

function touch(event: ICAL.Component, now: Date): void {
  const stamp = utcUntil(now.getTime());
  event.updatePropertyWithValue("dtstamp", stamp);
  event.updatePropertyWithValue("last-modified", stamp);
  event.updatePropertyWithValue("sequence", Number(event.getFirstPropertyValue("sequence") ?? 0) + 1);
}

const copy = (component: ICAL.Component) => new ICAL.Component(structuredClone(component.toJSON()) as never);

// ---------- public ----------

export function createIcs(input: EventInput, uid: string, now: Date): string {
  checkPeriod(input.start, input.end);
  const root = new ICAL.Component("vcalendar");
  root.addPropertyWithValue("version", "2.0");
  root.addPropertyWithValue("prodid", "-//apple-calendar-claude//EN");
  const event = new ICAL.Component("vevent");
  event.addPropertyWithValue("uid", uid);
  const start = toStamp(input.start);
  setTimes(event, root, "dtstart", [start]);
  setEnd(event, root, start, lengthOf(input.start, input.end), patchedTimes(input, { end: input.end })!.endZone);
  const { title, location, notes, url, reminderMinutes, travelMinutes } = input;
  applyFields(event, { title, location, notes, url, reminderMinutes, travelMinutes });
  if (input.recurrence) setRecurrence(event, input.recurrence, start);
  const stamp = utcUntil(now.getTime());
  event.addPropertyWithValue("dtstamp", stamp);
  event.addPropertyWithValue("created", stamp);
  root.addSubcomponent(event);
  return root.toString() + "\r\n";
}

function findSlot(parts: EventParts, recurrenceId: string, timezone: string): TimeValue {
  const override = parts.overrides.map((o) => readTime(o, "recurrence-id", parts.root, timezone)!).find((s) => slotKey(s) === recurrenceId);
  if (override) return override;
  if (parts.master) {
    for (const slot of slots(parts.master, parts.root, timezone, new Date(recurrenceId).getTime() + 2 * DAY, new Date(recurrenceId).getTime() - 2 * DAY)) {
      if (slotKey(slot) === recurrenceId) return slot;
    }
  }
  throw notFound();
}

const tzidOf = (event: ICAL.Component, name: string, value: TimeValue): string | undefined =>
  event.getFirstProperty(name)?.getFirstParameter("tzid") ?? (value.zone.iana === "UTC" ? "UTC" : undefined);

function updateSingle(event: ICAL.Component, root: ICAL.Component, patch: EventPatch, timezone: string): void {
  const times = patchedTimes(toOccurrence(event, root, timezone, undefined, { recurring: false }).event, patch);
  if (times) {
    const start = toStamp(times.start);
    const endZone = patch.end ? times.endZone : endZoneOf(event, root, timezone);
    setTimes(event, root, "dtstart", [start]);
    setEnd(event, root, start, times.length, endZone);
  }
  applyFields(event, patch);
  if (patch.recurrence) setRecurrence(event, patch.recurrence, startOf(event, root, timezone));
}

function updateOne(parts: EventParts, patch: EventPatch, recurrenceId: string, timezone: string): ICAL.Component {
  if (patch.recurrence !== undefined) throw invalid("The repeat rule can be changed only for the whole series");
  const { root, master, overrides } = parts;
  const slot = findSlot(parts, recurrenceId, timezone);
  let event = overrides.find((o) => slotKey(readTime(o, "recurrence-id", root, timezone)!) === recurrenceId);
  if (!event) {
    event = copy(master!);
    for (const name of ["rrule", "rdate", "exdate", "exrule"]) event.removeAllProperties(name);
    for (const { alarm } of fixedAlarms(event)) event.removeSubcomponent(alarm); // it belongs to the first occurrence
    const start = startOf(master!, root, timezone);
    // An extra date may be stored in another zone than the series itself.
    const wall = slot.isDate || start.isDate ? slot.wall : start.zone.toWall(slot.zone.toMs(slot.wall));
    const stamp: Stamp = { ...start, isDate: slot.isDate, wall, tzid: slot.isDate ? undefined : tzidOf(master!, "dtstart", start) };
    setTimes(event, root, "recurrence-id", [stamp]);
    setTimes(event, root, "dtstart", [stamp]);
    setEnd(event, root, stamp, durationOf(master!, root, timezone), endZoneOf(master!, root, timezone));
    root.addSubcomponent(event);
  }
  updateSingle(event, root, patch, timezone);
  return event;
}

/**
 * Moves the series by the difference between the shown and the new time of one occurrence.
 * Deleted and changed occurrences are matched by position: the 3rd old repeat becomes the 3rd new one.
 * A fixed shift would be wrong across DST, time zones and months of different length.
 */
function moveSeries(parts: EventParts & { master: ICAL.Component }, patch: EventPatch, recurrenceId: string | undefined, timezone: string): void {
  const { root, master, overrides } = parts;
  const oldStart = startOf(master, root, timezone);
  const slotOf = (event: ICAL.Component) => readTime(event, "recurrence-id", root, timezone)!;
  const slot = recurrenceId ? findSlot(parts, recurrenceId, timezone) : oldStart;
  const picked = recurrenceId ? overrides.find((o) => slotKey(slotOf(o)) === recurrenceId) : undefined;
  const shown = toOccurrence(picked ?? master, root, timezone, slot, { recurring: true }).event;
  const times = patchedTimes(shown, patch);
  if (!times) return;
  const pickedStart = picked ? startOf(picked, root, timezone) : slot;
  if (pickedStart.isDate !== oldStart.isDate) throw invalid("This occurrence differs too much from its series. Choose another occurrence");

  // ----- lengths
  const target = toStamp(times.start);
  const sameKind = target.isDate === oldStart.isDate;
  const oldLength = durationOf(master, root, timezone), pickedLength = durationOf(picked ?? master, root, timezone);
  const grow = sameKind ? times.length - pickedLength : 0;
  const masterLength = sameKind ? oldLength + grow : times.length;
  if (masterLength < (target.isDate ? 1 : 0)) throw invalid("The events of this series would end before they start");
  const resized = (length: number) => (length === oldLength || length === pickedLength ? length + grow : length);

  // ----- new start of the series
  const shownZone = shown.start.kind === "datetime" ? shown.start.timezone : undefined;
  const keepsZone = sameKind && (target.isDate || target.tzid === shownZone);
  const zone = keepsZone ? oldStart.zone : target.zone;
  const tzid = keepsZone ? tzidOf(master, "dtstart", oldStart) : target.tzid;
  const oldZone = sameKind || !shownZone ? oldStart.zone : ianaZone(shownZone);
  const oldWall = (v: TimeValue) => {
    const wall = v.isDate ? v.wall : oldZone.toWall(v.zone.toMs(v.wall));
    return sameKind ? wall : wall.startOf("day");
  };
  const targetWall = target.isDate ? target.wall : zone.toWall(target.zone.toMs(target.wall));
  const shifted = (v: TimeValue): Stamp => ({ isDate: target.isDate, zone, tzid, wall: targetWall.plus(oldWall(v).diff(oldWall(pickedStart))) });
  const start = shifted(oldStart);
  const endZoneFor = (event: ICAL.Component) => {
    if (!patch.end) return keepsZone ? endZoneOf(event, root, timezone) : undefined;
    return times.endZone?.tzid === shownZone ? undefined : times.endZone;
  };

  const changed = overrides.map((event) => ({
    event, slot: slotOf(event), start: startOf(event, root, timezone), length: durationOf(event, root, timezone), endZone: endZoneFor(event),
    tzid: tzidOf(event, "dtstart", startOf(event, root, timezone)),
  }));
  const masterEnd = endZoneFor(master);
  if (keepsZone && start.wall.equals(oldStart.wall)) {
    if (grow || patch.end) {
      setEnd(master, root, start, masterLength, masterEnd);
      for (const o of changed) {
        if (o.start.isDate === oldStart.isDate) setEnd(o.event, root, { ...o.start, tzid: o.tzid }, resized(o.length), o.endZone);
      }
    }
    return;
  }

  // ----- match old repeats with new ones
  if (master.getAllProperties("rrule").length > 1 || master.hasProperty("exrule")) throw invalid("This series has several repeat rules and can be moved only on another device");
  const valuesOf = (name: string) => master.getAllProperties(name).flatMap((p) => timeValues(p, root, timezone));
  const exdates = valuesOf("exdate"), rdates = valuesOf("rdate");
  const extra = new Set(rdates.map(slotKey));
  const rule = master.getFirstPropertyValue("rrule") as unknown as ICAL.Recur | null;
  const hasUntil = !!rule?.until;
  let match = (v: TimeValue): Stamp | undefined => shifted(v);
  let old: TimeValue[] = [];
  if (!patch.recurrence) {
    const needed = [slot, ...exdates, ...changed.map((o) => o.slot)].map((v) => v.zone.toMs(v.wall));
    old = [...ruleSlots(master, root, timezone, hasUntil ? Infinity : Math.max(...needed) + 2 * DAY)];
    shiftRule(master, Math.round(start.wall.startOf("day").diff(oldWall(oldStart).startOf("day")).as("days")));
  }
  setTimes(master, root, "dtstart", [start]);
  setEnd(master, root, start, masterLength, masterEnd);
  if (!patch.recurrence) {
    const fresh: TimeValue[] = [];
    if (old.length) for (const v of ruleSlots(master, root, timezone, Infinity)) if (fresh.push(v) === old.length) break;
    const unclear = () => invalid("The deleted or changed repeats of this series cannot be moved to the new date safely. Pass a new repeat rule together with the new date, or change single occurrences");
    if (fresh.length !== old.length) throw unclear();
    const position = new Map(old.map((v, i) => [slotKey(v), i]));
    // Months differ in length, so monthly and yearly repeats may drift by a few days; others must not.
    const tolerance = rule && ["MONTHLY", "YEARLY"].includes(rule.freq) ? 4 * DAY : 0;
    match = (v) => {
      const i = position.get(slotKey(v));
      if (i === undefined) return extra.has(slotKey(v)) ? shifted(v) : undefined;
      const wall = fresh[i]!.wall;
      if (Math.abs(wall.toMillis() - shifted(v).wall.toMillis()) > tolerance) throw unclear();
      return { isDate: target.isDate, zone, tzid, wall };
    };
    const landed = match(slot);
    if (landed && !landed.wall.equals(shifted(slot).wall)) throw unclear();
    if (hasUntil) {
      // A skipped month must not make the series run longer than before.
      const limit = shifted(old.at(-1)!).wall.toMillis() + tolerance;
      const last = fresh.findLast((v) => v.wall.toMillis() <= limit) ?? start;
      const moved = master.getFirstPropertyValue("rrule") as unknown as ICAL.Recur;
      setRule(master, moved.clone(), last.isDate ? toIcalTime(last.wall, true) : utcUntil(last.zone.toMs(last.wall)));
    }
  }

  setTimes(master, root, "exdate", exdates.flatMap((v) => match(v) ?? []));
  setTimes(master, root, "rdate", rdates.map(shifted));
  for (const o of changed) {
    const slotStamp = match(o.slot) ?? shifted(o.slot);
    setTimes(o.event, root, "recurrence-id", [slotStamp]);
    if (sameKind && o.start.isDate === target.isDate) {
      // Keep its own distance from the original time, for example "two hours later than usual".
      const own: Stamp = { ...slotStamp, wall: slotStamp.wall.plus(oldWall(o.start).diff(oldWall(o.slot))) };
      setTimes(o.event, root, "dtstart", [own]);
      setEnd(o.event, root, own, resized(o.length), o.endZone);
    } else {
      const days = Math.round(slotStamp.wall.startOf("day").diff(oldWall(o.slot).startOf("day")).as("days"));
      const own: Stamp = { ...o.start, tzid: o.tzid, wall: o.start.wall.plus({ days }) };
      setTimes(o.event, root, "dtstart", [own]);
      setEnd(o.event, root, own, o.length, o.endZone);
    }
  }
}

function dropOrphans(parts: EventParts & { master: ICAL.Component }, timezone: string): void {
  const keyed = parts.overrides.map((event) => ({ event, slot: readTime(event, "recurrence-id", parts.root, timezone)! }));
  if (!keyed.length) return;
  const last = Math.max(...keyed.map((k) => k.slot.zone.toMs(k.slot.wall))) + 2 * DAY;
  const existing = new Set([...slots(parts.master, parts.root, timezone, last)].map(slotKey));
  for (const { event, slot } of keyed) if (!existing.has(slotKey(slot))) parts.root.removeSubcomponent(event);
}

function updateSeries(parts: EventParts, patch: EventPatch, recurrenceId: string | undefined, timezone: string): void {
  const { root, master, overrides } = parts;
  if (!master) throw invalid("Only this occurrence was shared with you, so the series cannot be changed");
  if (patch.recurrence === null) {
    // Keep the first occurrence that still takes place, not a deleted one.
    const ms = (v: TimeValue) => v.zone.toMs(v.wall);
    let first: TimeValue | undefined;
    // Extra dates come before the rule's own ones, and the rule may have no end: nothing after its first date can be earlier.
    const extra = new Set(master.getAllProperties("rdate").flatMap((p) => timeValues(p, root, timezone)).map(slotKey));
    for (const slot of slots(master, root, timezone, Infinity)) {
      if (!first || ms(slot) < ms(first)) first = slot;
      if (!extra.has(slotKey(slot))) break;
    }
    const own = first && overrides.find((o) => slotKey(readTime(o, "recurrence-id", root, timezone)!) === slotKey(first));
    if (own && String(own.getFirstPropertyValue("status") ?? "").toUpperCase() !== "CANCELLED") {
      // It was changed separately, and that is how the person sees it.
      const sequence = Math.max(...[master, own].map((e) => Number(e.getFirstPropertyValue("sequence") ?? 0)));
      own.updatePropertyWithValue("sequence", sequence);
      own.removeAllProperties("recurrence-id");
      for (const event of [master, ...overrides]) if (event !== own) root.removeSubcomponent(event);
      updateSingle(own, root, { ...patch, recurrence: undefined }, timezone);
      return;
    }
    const start = startOf(master, root, timezone);
    if (first && slotKey(first) !== slotKey(start)) {
      const stamp: Stamp = { ...start, wall: start.isDate ? first.wall : start.zone.toWall(first.zone.toMs(first.wall)), tzid: tzidOf(master, "dtstart", start) };
      const length = durationOf(master, root, timezone), endZone = endZoneOf(master, root, timezone);
      setTimes(master, root, "dtstart", [stamp]);
      setEnd(master, root, stamp, length, endZone);
    }
    for (const name of ["rrule", "rdate", "exdate", "exrule"]) master.removeAllProperties(name);
    for (const event of overrides) root.removeSubcomponent(event);
    updateSingle(master, root, { ...patch, recurrence: undefined }, timezone);
    return;
  }
  moveSeries({ root, master, overrides }, patch, recurrenceId, timezone);
  for (const event of overrides) applyFields(event, patch, master);
  applyFields(master, patch);
  if (patch.recurrence) {
    setRecurrence(master, patch.recurrence, startOf(master, root, timezone));
    dropOrphans({ root, master, overrides }, timezone);
  }
}

export const SCOPE_MESSAGE = "This event repeats. Choose scope \"one\" for this occurrence, \"following\" for this and all later ones, or \"series\" for all of them";

export function updateIcs(
  text: string, patch: EventPatch, target: { recurrenceId?: string; scope?: Scope }, now: Date, timezone = "UTC",
): string {
  const parts = splitEvents(parseCalendar(text));
  const { root, master, overrides } = parts;
  const recurring = overrides.length > 0 || (!!master && isRecurringMaster(master));
  const moveFixedAlarms = followStarts(root, timezone);
  if (!recurring) {
    if (!master) throw notFound();
    updateSingle(master, root, patch, timezone);
    touch(master, now);
  } else if (!target.scope) {
    throw new CalendarError("SCOPE_REQUIRED", SCOPE_MESSAGE);
  } else if (target.scope === "following") {
    throw invalid("Split the series first");
  } else if (target.scope === "one") {
    if (!target.recurrenceId) throw invalid("Choose which occurrence to change");
    touch(updateOne(parts, patch, target.recurrenceId, timezone), now);
  } else {
    updateSeries(parts, patch, target.recurrenceId, timezone);
    for (const event of root.getAllSubcomponents("vevent")) touch(event, now);
  }
  moveFixedAlarms();
  return root.toString() + "\r\n";
}

const SPLIT_CHECK = 5 * 366 * DAY;

/**
 * Cuts a series before the given occurrence. `head` keeps the old UID and ends there, `tail` goes on from it under a new UID.
 * Without `head` nothing takes place earlier, so the whole series is meant.
 */
export function splitSeries(text: string, recurrenceId: string, uid: string, now: Date, timezone = "UTC"): { head?: string; tail: string } {
  const unclear = () => invalid("This series cannot be divided safely here. Change single occurrences or the whole series");
  const load = () => {
    const parts = splitEvents(parseCalendar(text));
    if (!parts.master) throw invalid("Only this occurrence was shared with you, so the series cannot be changed");
    return { ...parts, master: parts.master };
  };
  const ms = (v: TimeValue) => v.zone.toMs(v.wall);
  const whole = load();
  const start = startOf(whole.master, whole.root, timezone);
  const slot = findSlot(whole, recurrenceId, timezone);
  if (slot.isDate !== start.isDate || whole.master.getAllProperties("rrule").length > 1 || whole.master.hasProperty("exrule")) throw unclear();
  const cut = ms(slot), horizon = cut + SPLIT_CHECK;
  const keys = (p: { root: ICAL.Component; master: ICAL.Component }) => [...slots(p.master, p.root, timezone, horizon)].map(slotKey).sort();
  const before = slots(whole.master, whole.root, timezone, cut).next();
  if (before.done) return { tail: text };

  const rule = whole.master.getFirstPropertyValue("rrule") as unknown as ICAL.Recur | null;
  const tzid = tzidOf(whole.master, "dtstart", start);
  const stampOf = (v: TimeValue): Stamp => (start.isDate ? { ...v, tzid: undefined } : { isDate: false, zone: start.zone, tzid, wall: start.zone.toWall(ms(v)) });
  /** Keeps the dates and changed occurrences of one side. */
  const keep = (parts: ReturnType<typeof load>, mine: (at: number) => boolean) => {
    for (const name of ["exdate", "rdate"]) {
      const values = parts.master.getAllProperties(name).flatMap((p) => timeValues(p, parts.root, timezone));
      setTimes(parts.master, parts.root, name, values.filter((v) => mine(ms(v))).map(stampOf));
    }
    for (const event of parts.overrides) if (!mine(ms(readTime(event, "recurrence-id", parts.root, timezone)!))) parts.root.removeSubcomponent(event);
  };

  const head = load();
  if (rule) {
    const ended = rule.clone();
    ended.count = null as never;
    setRule(head.master, ended, start.isDate ? toIcalTime(slot.wall.minus({ days: 1 }), true) : utcUntil(cut - 1000));
  }
  keep(head, (at) => at < cut);

  const tail = load();
  const from = stampOf(slot), length = durationOf(tail.master, tail.root, timezone), endZone = endZoneOf(tail.master, tail.root, timezone);
  if (rule?.count) {
    const left = rule.count - [...ruleSlots(whole.master, whole.root, timezone, cut)].length;
    const rest = rule.clone();
    rest.count = left as never;
    if (left > 0) setRule(tail.master, rest, null);
    else tail.master.removeAllProperties("rrule");
  }
  for (const { alarm } of fixedAlarms(tail.master)) tail.master.removeSubcomponent(alarm); // it belongs to the first occurrence
  setTimes(tail.master, tail.root, "dtstart", [from]);
  setEnd(tail.master, tail.root, from, length, endZone);
  keep(tail, (at) => at >= cut);

  // Unusual rules count from their first day, so make sure nothing was lost, added or moved.
  if ([...keys(head), ...keys(tail)].sort().join() !== keys(whole).join()) throw unclear();
  for (const parts of [head, tail]) for (const event of parts.root.getAllSubcomponents("vevent")) touch(event, now);
  return { head: head.root.toString() + "\r\n", tail: withUid(tail.root.toString(), uid) };
}

/** The same event or series under another UID. */
export function withUid(text: string, uid: string): string {
  const root = parseCalendar(text);
  for (const event of root.getAllSubcomponents("vevent")) event.updatePropertyWithValue("uid", uid);
  return root.toString() + "\r\n";
}

/** The result has no VEVENT left when the only known occurrence was removed. */
export function deleteOccurrence(text: string, recurrenceId: string, now: Date, timezone = "UTC"): string {
  const parts = splitEvents(parseCalendar(text));
  const { root, master, overrides } = parts;
  const slot = findSlot(parts, recurrenceId, timezone);
  for (const event of overrides) {
    if (slotKey(readTime(event, "recurrence-id", root, timezone)!) === recurrenceId) root.removeSubcomponent(event);
  }
  if (master) {
    const start = startOf(master, root, timezone);
    const tzid = tzidOf(master, "dtstart", start);
    const old = master.getAllProperties("exdate").flatMap((p) => timeValues(p, root, timezone));
    const toMaster = (v: TimeValue): Stamp => (v.isDate || start.isDate
      ? { ...v, tzid } : { isDate: false, zone: start.zone, tzid, wall: start.zone.toWall(v.zone.toMs(v.wall)) });
    setTimes(master, root, "exdate", [...old, slot].map(toMaster));
    touch(master, now);
  }
  return root.toString() + "\r\n";
}
