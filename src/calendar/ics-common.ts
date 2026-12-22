import ICAL from "ical.js";
import { DateTime, IANAZone } from "luxon";
import { CalendarError } from "./types.ts";

/**
 * Wall-clock times are luxon DateTimes pinned to UTC: "09:00 on the clock", with no real instant.
 * A Zone turns them into instants. This keeps repeats at the same clock time across DST.
 */
export interface Zone {
  /** undefined when the zone exists only in the calendar file and has no IANA name. */
  iana?: string;
  toMs(wall: DateTime): number;
  toWall(ms: number): DateTime;
}
export interface TimeValue {
  isDate: boolean;
  wall: DateTime;
  zone: Zone;
}

export const DAY = 86_400_000;

export function ianaZone(name: string): Zone {
  return {
    iana: name,
    toMs: (wall) => wall.setZone(name, { keepLocalTime: true }).toMillis(),
    toWall: (ms) => DateTime.fromMillis(ms, { zone: name }).setZone("utc", { keepLocalTime: true }),
  };
}

function fileZone(tz: ICAL.Timezone): Zone {
  const toMs = (wall: DateTime) => {
    const t = toIcalTime(wall, false);
    t.zone = tz;
    return t.toUnixTime() * 1000;
  };
  return {
    toMs,
    toWall: (ms) => {
      const t = ICAL.Time.fromJSDate(new Date(ms), true).convertToZone(tz);
      return fromIcalTime(t);
    },
  };
}

const ZONE_PARTS: Record<string, number> = { BYMONTH: 1, BYDAY: 1, BYMONTHDAY: 7 };

/** ical.js expands zone rules without a limit, so one that changes the clock every second would hang the whole server. */
function checkZoneRules(zone: ICAL.Component): void {
  for (const part of zone.getAllSubcomponents()) {
    for (const prop of part.getAllProperties("rrule")) {
      const rule = prop.getFirstValue() as unknown as ICAL.Recur;
      const parts = Object.entries(rule.parts as Record<string, unknown[]>);
      if (rule.freq !== "YEARLY" || parts.some(([name, values]) => values.length > (ZONE_PARTS[name] ?? 0))) {
        throw new CalendarError("INVALID", "The event has a time zone that cannot be read");
      }
    }
  }
}

export function resolveZone(tzid: string | undefined, root: ICAL.Component, fallback: string): Zone {
  if (!tzid) return ianaZone(fallback);
  const candidates = [tzid, tzid.split("/").slice(-2).join("/")];
  const iana = candidates.find((name) => IANAZone.isValidZone(name));
  if (iana) return ianaZone(iana);
  const block = root.getAllSubcomponents("vtimezone").find((c) => c.getFirstPropertyValue("tzid") === tzid);
  if (!block) throw new CalendarError("INVALID", `Unknown time zone in the event: ${tzid}`);
  checkZoneRules(block);
  return fileZone(new ICAL.Timezone({ component: block, tzid }));
}

export function toIcalTime(wall: DateTime, isDate: boolean): ICAL.Time {
  return new ICAL.Time({
    year: wall.year, month: wall.month, day: wall.day,
    hour: isDate ? 0 : wall.hour, minute: isDate ? 0 : wall.minute, second: isDate ? 0 : wall.second, isDate,
  }, undefined as unknown as ICAL.Timezone);
}
export function fromIcalTime(t: ICAL.Time): DateTime {
  const wall = DateTime.utc(t.year, t.month, t.day, t.isDate ? 0 : t.hour, t.isDate ? 0 : t.minute, t.isDate ? 0 : t.second);
  if (!wall.isValid) throw new CalendarError("INVALID", "The event contains an invalid date");
  return wall;
}

/** Reads every date or time value of a property such as DTSTART or EXDATE. */
export function timeValues(prop: ICAL.Property, root: ICAL.Component, fallback: string): TimeValue[] {
  return prop.getValues().map((raw: unknown) => {
    const t = raw instanceof ICAL.Period ? raw.start : raw;
    if (!(t instanceof ICAL.Time)) throw new CalendarError("INVALID", `The event has an invalid ${prop.name}`);
    const zone = t.isDate ? ianaZone(fallback)
      : t.zone === ICAL.Timezone.utcTimezone ? ianaZone("UTC")
      : resolveZone(prop.getFirstParameter("tzid"), root, fallback);
    return { isDate: t.isDate, wall: fromIcalTime(t), zone };
  });
}

export const toIsoDate = (wall: DateTime): string => wall.toFormat("yyyy-MM-dd");

/** Stable identity of an occurrence: its original start. */
export function slotKey(v: TimeValue): string {
  return v.isDate ? toIsoDate(v.wall) : new Date(v.zone.toMs(v.wall)).toISOString().replace(".000Z", "Z");
}

export function parseCalendar(text: string): ICAL.Component {
  try {
    const root = new ICAL.Component(ICAL.parse(text) as never);
    if (root.name !== "vcalendar") throw new Error("not a calendar");
    return root;
  } catch {
    throw new CalendarError("INVALID", "The event data is damaged and cannot be read");
  }
}

export interface EventParts {
  root: ICAL.Component;
  master?: ICAL.Component;
  overrides: ICAL.Component[];
}
export function splitEvents(root: ICAL.Component): EventParts {
  const events = root.getAllSubcomponents("vevent");
  return {
    root,
    master: events.find((e) => !e.hasProperty("recurrence-id")),
    overrides: events.filter((e) => e.hasProperty("recurrence-id")),
  };
}

export function readTime(event: ICAL.Component, name: string, root: ICAL.Component, fallback: string): TimeValue | undefined {
  const prop = event.getFirstProperty(name);
  return prop ? timeValues(prop, root, fallback)[0] : undefined;
}

export function startOf(event: ICAL.Component, root: ICAL.Component, fallback: string): TimeValue {
  const start = readTime(event, "dtstart", root, fallback);
  if (!start) throw new CalendarError("INVALID", "The event has no start");
  return start;
}

export const isRecurringMaster = (event: ICAL.Component): boolean => event.hasProperty("rrule") || event.hasProperty("rdate");

const MAX_STEPS = 50_000, MAX_TRIES = 20_000;
/** ical.js steps through long intervals day by day, so a huge one would hang the whole server. */
export const MAX_INTERVAL = 1000;
const tooOften = () => new CalendarError("INVALID", "The event has a repeat rule that cannot be read");

type Iterator = { next(): ICAL.Time | null; check_contracting_rules(): boolean };

/** ical.js searches for a match without a limit, so a rule such as "30 February" would hang the whole server. */
function boundedIterator(rule: ICAL.Recur, start: ICAL.Time): () => ICAL.Time | null {
  let iterator: Iterator;
  try {
    iterator = rule.iterator(start) as unknown as Iterator;
  } catch {
    return () => null; // the rule never matches
  }
  let tries = 0;
  const check = iterator.check_contracting_rules.bind(iterator);
  iterator.check_contracting_rules = () => {
    if (++tries > MAX_TRIES) throw tooOften();
    return check();
  };
  return () => {
    tries = 0;
    return iterator.next();
  };
}

const clock = (t: ICAL.Time) => Date.UTC(t.year, t.month - 1, t.day, t.isDate ? 0 : t.hour, t.isDate ? 0 : t.minute, t.isDate ? 0 : t.second);

/** UNTIL as a wall-clock time in the zone of the series. */
export function untilWall(rule: ICAL.Recur, start: TimeValue): DateTime | undefined {
  const until = rule.until;
  if (!until) return undefined;
  const wall = fromIcalTime(until);
  if (start.isDate) return wall.startOf("day");
  if (until.isDate) return wall.endOf("day").startOf("second");
  return until.zone === ICAL.Timezone.utcTimezone ? start.zone.toWall(wall.toMillis()) : wall;
}

/**
 * Original starts given by DTSTART and RRULE, in order, EXDATEs included, within [fromMs, untilMs).
 * Starts well before fromMs are skipped cheaply, without time zone work.
 */
export function* ruleSlots(master: ICAL.Component, root: ICAL.Component, fallback: string, untilMs: number, fromMs = -Infinity): Generator<TimeValue> {
  const start = startOf(master, root, fallback);
  const startMs = start.zone.toMs(start.wall);
  if (startMs >= untilMs) return;
  if (startMs >= fromMs) yield start;
  const skipBefore = Number.isFinite(fromMs) ? start.zone.toWall(fromMs).toMillis() - DAY : -Infinity;
  for (const prop of master.getAllProperties("rrule")) {
    const rule = (prop.getFirstValue() as unknown as ICAL.Recur).clone();
    if (["SECONDLY", "MINUTELY", "HOURLY"].includes(rule.freq) || rule.interval > MAX_INTERVAL) throw tooOften();
    const bound = Number.isFinite(untilMs) ? start.zone.toWall(untilMs).plus({ days: 1 }) : undefined;
    const until = untilWall(rule, start);
    const last = until && bound ? (until < bound ? until : bound) : (until ?? bound);
    rule.until = last ? toIcalTime(last, start.isDate) : (null as never);
    if (rule.freq === "YEARLY" && start.wall.month === 2 && start.wall.day === 29 && !Object.keys(rule.parts).length) {
      // Otherwise ical.js invents 1 March in common years.
      Object.assign(rule.parts, { BYMONTH: [2], BYMONTHDAY: [29] });
    }
    const next = boundedIterator(rule, toIcalTime(start.wall, start.isDate));
    for (let step = 0, value = next(); value; value = next()) {
      if (++step > MAX_STEPS) throw tooOften();
      const ms = clock(value);
      if (ms < skipBefore || ms === start.wall.toMillis()) continue;
      const slot = { ...start, wall: fromIcalTime(value) };
      const instant = slot.zone.toMs(slot.wall);
      if (instant >= untilMs) break;
      if (instant >= fromMs) yield slot;
    }
  }
}

/** Original starts of a series that still take place: rule and extra dates without EXDATEs. */
export function* slots(master: ICAL.Component, root: ICAL.Component, fallback: string, untilMs: number, fromMs = -Infinity): Generator<TimeValue> {
  const all = (name: string) => master.getAllProperties(name).flatMap((p) => timeValues(p, root, fallback));
  const done = new Set(all("exdate").map(slotKey));
  const extra = all("rdate").filter((v) => { const ms = v.zone.toMs(v.wall); return ms < untilMs && ms >= fromMs; });
  for (const source of [extra, ruleSlots(master, root, fallback, untilMs, fromMs)]) {
    for (const slot of source) {
      const key = slotKey(slot);
      if (done.has(key)) continue;
      done.add(key);
      yield slot;
    }
  }
}
