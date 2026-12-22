import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import type { CalDavClient, CalendarInfo, CalendarObject } from "./caldav.ts";
import { allAttendees, hasOccurrences, parseRange, readEvent, readOccurrences } from "./ics-read.ts";
import { createIcs, deleteOccurrence, SCOPE_MESSAGE, splitSeries, updateIcs, withUid } from "./ics-write.ts";
import { CalendarError, type CalendarEvent, type EventInput, type EventPatch, type EventTime, type Range, type Scope } from "./types.ts";

export interface EventView extends CalendarEvent {
  id: string;
  /** Changes whenever the event changes; edits with an old version are refused. */
  version: string;
  calendarId: string;
  calendarName: string;
}
export interface EventList {
  events: EventView[];
  truncated: boolean;
  /** Damaged events that could not be shown. */
  skipped: number;
}
export interface FreeTimeQuery {
  /** First and last day, inclusive: "2026-12-14". */
  from: string;
  to: string;
  minutes: number;
  /** Part of each day to look at: "09:00", "24:00" for midnight. */
  dayStart: string;
  dayEnd: string;
  timezone: string;
  calendarIds?: string[];
}
export interface FreeTime {
  /** Local times in the requested zone. */
  slots: { start: string; end: string; minutes: number }[];
  allDay: EventView[];
  /** Counted as busy although someone, perhaps the person, declined them. */
  declined: EventView[];
  skipped: number;
}
export interface ChangeOptions {
  scope?: Scope;
  confirmAttendees?: boolean;
}

const DEFAULT_LIMIT = 100, MAX_LIMIT = 500, MAX_YEARS = 5, MAX_FREE_DAYS = 92;
const CALENDARS_TTL_MS = 5 * 60_000;

const sameVersion = (a: string, b: string) => a.replace(/^W\/|"/g, "") === b.replace(/^W\/|"/g, "") && a !== "";
const encodeId = (url: string, recurrenceId?: string) => Buffer.from(JSON.stringify({ u: url, r: recurrenceId })).toString("base64url");
const badId = () => new CalendarError("INVALID", "Unknown event id. List or search events again");

function instant(time: EventTime, timezone: string): number {
  return time.kind === "date"
    ? DateTime.fromISO(time.date, { zone: timezone }).toMillis()
    : DateTime.fromISO(time.local, { zone: time.timezone }).toMillis();
}

export class CalendarService {
  #client: CalDavClient;
  #timezone: string;
  #now: () => Date;
  #calendars?: { at: number; list: CalendarInfo[] };

  constructor(client: CalDavClient, timezone: string, now: () => Date = () => new Date()) {
    this.#client = client;
    this.#timezone = timezone;
    this.#now = now;
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const list = await this.#client.listCalendars();
    this.#calendars = { at: Date.now(), list };
    return list;
  }
  async #known(): Promise<CalendarInfo[]> {
    if (this.#calendars && Date.now() - this.#calendars.at < CALENDARS_TTL_MS) return this.#calendars.list;
    return this.listCalendars();
  }
  async #calendar(id: string): Promise<CalendarInfo> {
    const found = (await this.#known()).find((c) => c.id === id);
    if (!found) throw new CalendarError("INVALID", "Unknown calendar id. List the calendars again");
    return found;
  }

  #view(event: CalendarEvent, object: CalendarObject, calendar: CalendarInfo): EventView {
    return { id: encodeId(object.url, event.recurrenceId), version: object.etag, calendarId: calendar.id, calendarName: calendar.name, ...event };
  }

  /** The change is already saved here, so an unreadable reply must not turn it into an error. */
  #saved(sent: string, object: CalendarObject, calendar: CalendarInfo, recurrenceId?: string): EventView {
    try {
      return this.#view(readEvent(object.ics, recurrenceId, this.#timezone), object, calendar);
    } catch {
      return this.#view(readEvent(sent, recurrenceId, this.#timezone), { ...object, etag: "" }, calendar);
    }
  }

  /** With `near`, a list that is too long keeps the events closest to that moment instead of the earliest ones. */
  async #collect(
    range: Range, calendarIds: string[] | undefined, limit = DEFAULT_LIMIT, keep: (e: CalendarEvent) => boolean = () => true, near?: number,
  ): Promise<EventList> {
    const { from, to } = parseRange(range);
    if (to - from > MAX_YEARS * 366 * 86_400_000) throw new CalendarError("INVALID", `The period is too long. Ask for ${MAX_YEARS} years at most`);
    let { found, skipped } = await this.#query(range, calendarIds, keep).catch((error) => {
      if (!(error instanceof CalendarError) || error.code !== "NOT_FOUND") throw error;
      this.#calendars = undefined; // a calendar was removed after the list was read
      return this.#query(range, calendarIds, keep);
    });
    const max = limit === Infinity ? Infinity : Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
    const truncated = found.length > max;
    if (truncated && near !== undefined) found = found.sort((a, b) => Math.abs(a.at - near) - Math.abs(b.at - near)).slice(0, max);
    found.sort((a, b) => a.at - b.at || a.view.title.localeCompare(b.view.title));
    return { events: found.slice(0, max).map((f) => f.view), truncated, skipped };
  }

  async #query(range: Range, calendarIds: string[] | undefined, keep: (e: CalendarEvent) => boolean) {
    const calendars = calendarIds?.length ? await Promise.all(calendarIds.map((id) => this.#calendar(id))) : await this.#known();
    const found: { view: EventView; at: number }[] = [];
    let skipped = 0;
    await Promise.all(calendars.map(async (calendar) => {
      for (const object of await this.#client.queryObjects(calendar.id, range)) {
        try {
          for (const event of readOccurrences(object.ics, range, this.#timezone)) {
            if (keep(event)) found.push({ view: this.#view(event, object, calendar), at: instant(event.start, this.#timezone) });
          }
        } catch {
          skipped++;
        }
      }
    }));
    return { found, skipped };
  }

  listEvents(query: Range & { calendarIds?: string[]; limit?: number }): Promise<EventList> {
    return this.#collect({ from: query.from, to: query.to }, query.calendarIds, query.limit);
  }

  async searchEvents(query: Partial<Range> & { text: string; calendarIds?: string[]; limit?: number }): Promise<EventList> {
    const fold = (s: string) => s.normalize("NFKC").toLowerCase();
    const needle = fold(query.text).trim();
    if (!needle) throw new CalendarError("INVALID", "Enter the text to search for");
    const now = DateTime.fromJSDate(this.#now());
    const range = { from: query.from ?? now.minus({ years: 1 }).toISO()!, to: query.to ?? now.plus({ years: 1 }).toISO()! };
    return this.#collect(range, query.calendarIds, query.limit, (e) => [e.title, e.location, e.notes, ...e.attendees].some((t) => t && fold(t).includes(needle)), now.toMillis());
  }

  async findFreeTime(query: FreeTimeQuery): Promise<FreeTime> {
    const zone = query.timezone;
    const first = DateTime.fromISO(query.from, { zone }), last = DateTime.fromISO(query.to, { zone });
    const clock = (text: string) => { const [h, m] = text.split(":").map(Number); return h! * 60 + m!; };
    const opens = clock(query.dayStart), closes = clock(query.dayEnd);
    if (!first.isValid || !last.isValid || last < first) throw new CalendarError("INVALID", "The period is invalid: its last day must not be before the first");
    if (last.diff(first, "days").days >= MAX_FREE_DAYS) throw new CalendarError("INVALID", `The period is too long. Ask for ${MAX_FREE_DAYS} days at most`);
    if (!(opens >= 0 && closes <= 1440 && opens < closes)) throw new CalendarError("INVALID", "The day must end after it starts");
    if (!(Number.isInteger(query.minutes) && query.minutes > 0)) throw new CalendarError("INVALID", "The free time must be at least one minute long");

    // Apple shows all-day events as free by default, yet a trip or a day off matters, so they are always reported.
    // One more day: the way to an event may begin the evening before it.
    const range = { from: first.toISO()!, to: last.plus({ days: 2 }).toISO()! };
    const { events, skipped } = await this.#collect(range, query.calendarIds, Infinity, (e) => !e.cancelled && (e.start.kind === "date" || !e.showsAsFree));
    const busy = events.filter((e) => e.start.kind === "datetime").map((e) => ({
      from: instant(e.start, zone) - (e.travelMinutes ?? 0) * 60_000, to: instant(e.end, zone),
    })).sort((a, b) => a.from - b.from);
    const allDay = events.filter((e) => e.start.kind === "date" && e.start.date <= query.to);

    const after = last.plus({ days: 1 }).toMillis();
    const declined = events.filter((e) => e.start.kind === "datetime" && e.declinedBy && instant(e.start, zone) < after);
    const now = DateTime.fromJSDate(this.#now(), { zone }).startOf("minute").toMillis();
    const at = (day: DateTime, minutes: number) =>
      (minutes === 1440 ? day.plus({ days: 1 }) : day.set({ hour: Math.floor(minutes / 60), minute: minutes % 60 })).toMillis();
    const found: FreeTime["slots"] = [];
    for (let day = first; day <= last; day = day.plus({ days: 1 })) {
      const end = at(day, closes);
      let free = Math.max(at(day, opens), now);
      for (const gap of [...busy, { from: end, to: end }]) {
        const until = Math.min(gap.from, end), minutes = Math.floor((until - free) / 60_000);
        if (minutes >= query.minutes) {
          const local = (ms: number) => DateTime.fromMillis(ms, { zone }).toFormat("yyyy-MM-dd'T'HH:mm");
          found.push({ start: local(free), end: local(until), minutes });
        }
        free = Math.max(free, gap.to);
      }
    }
    return { slots: found, allDay, declined, skipped };
  }

  async #locate(id: string): Promise<{ object: CalendarObject; calendar: CalendarInfo; recurrenceId?: string }> {
    let url: URL, recurrenceId: string | undefined;
    try {
      const data = JSON.parse(Buffer.from(id, "base64url").toString()) as { u: string; r?: unknown };
      url = new URL(data.u);
      recurrenceId = typeof data.r === "string" ? data.r : undefined;
    } catch {
      throw badId();
    }
    const calendar = (await this.#known()).find((c) => url.href.startsWith(c.id));
    const file = calendar && url.href.slice(calendar.id.length);
    if (!file || file.includes("/")) throw badId();
    return { object: await this.#client.getObject(url.href), calendar, recurrenceId };
  }

  async getEvent(id: string): Promise<EventView> {
    const { object, calendar, recurrenceId } = await this.#locate(id);
    return this.#view(readEvent(object.ics, recurrenceId, this.#timezone), object, calendar);
  }

  async #target(calendarId: string | undefined): Promise<CalendarInfo> {
    if (calendarId) {
      const calendar = await this.#calendar(calendarId);
      if (calendar.readOnly) throw new CalendarError("READ_ONLY", `The calendar "${calendar.name}" is read-only`);
      return calendar;
    }
    const writable = (await this.#known()).filter((c) => !c.readOnly);
    const chosen = writable.find((c) => c.isDefault) ?? (writable.length === 1 ? writable[0] : undefined);
    if (chosen) return chosen;
    if (!writable.length) throw new CalendarError("READ_ONLY", "There is no calendar where events can be created");
    throw new CalendarError("CALENDAR_REQUIRED", `Choose a calendar: ${writable.map((c) => c.name).join(", ")}`);
  }

  async createEvent(input: EventInput & { calendarId?: string }): Promise<{ event: EventView; overlaps: EventView[] }> {
    const { calendarId, ...fields } = input;
    const calendar = await this.#target(calendarId);
    const uid = randomUUID().toUpperCase();
    const ics = createIcs(fields, uid, this.#now());
    const overlaps = await this.#overlaps(fields);
    const object = await this.#client.createObject(calendar.id, uid, ics);
    return { event: this.#saved(ics, object, calendar), overlaps };
  }

  /** Travel time counts on both sides. For a series only the first occurrence is checked. */
  async #overlaps({ start, end, travelMinutes }: EventInput): Promise<EventView[]> {
    if (start.kind === "date") return [];
    const leaves = (time: EventTime, travel = 0) => instant(time, this.#timezone) - travel * 60_000;
    const from = leaves(start, travelMinutes), to = Math.max(instant(end, this.#timezone), instant(start, this.#timezone) + 60_000);
    // One more day: the way to a later event may begin during this one.
    const range = { from: new Date(from).toISOString(), to: new Date(to + 86_400_000).toISOString() };
    return (await this.#collect(range, undefined, MAX_LIMIT, (e) => e.start.kind === "datetime" && !e.cancelled && leaves(e.start, e.travelMinutes) < to)).events;
  }

  /** Everything that must hold before an existing event may be changed. */
  async #forChange(id: string, version: string, options: ChangeOptions, splits = false) {
    const located = await this.#locate(id);
    const { object, calendar, recurrenceId } = located;
    if (calendar.readOnly) throw new CalendarError("READ_ONLY", `The calendar "${calendar.name}" is read-only`);
    if (!sameVersion(object.etag, version)) throw new CalendarError("CONFLICT", "The event was changed on another device in the meantime");
    const event = readEvent(object.ics, recurrenceId, this.#timezone);
    if (event.isRecurring && !options.scope) throw new CalendarError("SCOPE_REQUIRED", SCOPE_MESSAGE);
    const attendees = options.scope === "one" ? event.attendees : allAttendees(object.ics);
    if (attendees.length && splits && event.isRecurring && options.scope === "following") {
      throw new CalendarError("INVALID", "A series with attendees cannot be divided: they would get new invitations. Change single occurrences or the whole series");
    }
    if (attendees.length && !options.confirmAttendees) {
      throw new CalendarError("ATTENDEES_CONFIRM", `iCloud may notify the attendees about this change: ${attendees.join(", ")}`);
    }
    return { ...located, event };
  }

  /** Saves the copy first and then changes the original, so nothing can be lost. Takes the copy back if the original stayed as it was. */
  async #withCopy(calendarId: string, uid: string, ics: string, change: () => Promise<unknown>, unclear: string): Promise<CalendarObject> {
    const copy = await this.#client.createObject(calendarId, uid, ics);
    const unknown = () => new CalendarError("WRITE_UNKNOWN", unclear);
    try {
      await change();
    } catch (error) {
      if (!(error instanceof CalendarError) || error.code === "WRITE_UNKNOWN") throw unknown();
      try {
        await this.#client.deleteObject(copy.url, copy.etag || (await this.#client.getObject(copy.url)).etag);
      } catch {
        throw unknown();
      }
      throw error;
    }
    return copy;
  }

  async updateEvent(id: string, version: string, patch: EventPatch, options: ChangeOptions): Promise<EventView> {
    const { object, calendar, recurrenceId, event } = await this.#forChange(id, version, options, true);
    if (event.isRecurring && options.scope === "following") {
      if (!recurrenceId) throw new CalendarError("INVALID", "Choose the first occurrence to change");
      const uid = randomUUID().toUpperCase();
      const { head, tail } = splitSeries(object.ics, recurrenceId, uid, this.#now(), this.#timezone);
      if (head) {
        const ics = updateIcs(tail, patch, { recurrenceId, scope: "series" }, this.#now(), this.#timezone);
        const saved = await this.#withCopy(calendar.id, uid, ics, () => this.#client.updateObject(object.url, object.etag, head),
          "The changed part was saved as a new series, but it is unknown whether the old one was shortened, so later occurrences may now appear twice");
        return this.#saved(ics, saved, calendar);
      }
      options = { ...options, scope: "series" };
    }
    const ics = updateIcs(object.ics, patch, { recurrenceId, scope: options.scope }, this.#now(), this.#timezone);
    const saved = await this.#client.updateObject(object.url, object.etag, ics);
    const shown = event.isRecurring && options.scope === "one" ? recurrenceId : undefined;
    return this.#saved(ics, saved, calendar, shown);
  }

  async moveEvent(id: string, version: string, calendarId: string, options: { wholeSeries?: boolean; confirmAttendees?: boolean }): Promise<EventView> {
    const target = await this.#target(calendarId);
    const { object, calendar, event } = await this.#forChange(id, version, { scope: "series", confirmAttendees: options.confirmAttendees });
    if (target.id === calendar.id) throw new CalendarError("INVALID", `The event is already in the calendar "${calendar.name}"`);
    if (event.isRecurring && !options.wholeSeries) {
      throw new CalendarError("INVALID", "This event repeats and can be moved only together with all its repeats. Ask the person, then pass whole_series");
    }
    const moved = await this.#client.moveObject(object, target.id) ?? await this.#moveByCopy(object, target);
    return this.#saved(object.ics, moved, target);
  }

  /** The copy is saved before the original is deleted, so the event cannot be lost. */
  async #moveByCopy(object: CalendarObject, target: CalendarInfo): Promise<CalendarObject> {
    // Deleting the original would look like a cancelled meeting to everyone invited.
    if (allAttendees(object.ics).length) throw new CalendarError("INVALID", "iCloud did not move this event, and one with attendees cannot be copied safely. Nothing was changed. The person can move it on an Apple device");
    const uid = randomUUID().toUpperCase();
    return this.#withCopy(target.id, uid, withUid(object.ics, uid), () => this.#client.deleteObject(object.url, object.etag),
      `The event was copied to "${target.name}", but it is unknown whether the original was deleted, so it may now be in both calendars`);
  }

  async deleteEvent(id: string, version: string, options: ChangeOptions): Promise<void> {
    const { object, recurrenceId, event } = await this.#forChange(id, version, options);
    if (event.isRecurring && options.scope === "one") {
      if (!recurrenceId) throw new CalendarError("INVALID", "Choose which occurrence to delete");
      const ics = deleteOccurrence(object.ics, recurrenceId, this.#now(), this.#timezone);
      if (hasOccurrences(ics, this.#timezone)) {
        await this.#client.updateObject(object.url, object.etag, ics);
        return;
      }
    }
    if (event.isRecurring && options.scope === "following") {
      if (!recurrenceId) throw new CalendarError("INVALID", "Choose the first occurrence to delete");
      const { head } = splitSeries(object.ics, recurrenceId, event.uid, this.#now(), this.#timezone);
      if (head) {
        await this.#client.updateObject(object.url, object.etag, head);
        return;
      }
    }
    await this.#client.deleteObject(object.url, object.etag);
  }
}
