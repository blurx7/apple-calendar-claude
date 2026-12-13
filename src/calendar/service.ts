import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import type { CalDavClient, CalendarInfo, CalendarObject } from "./caldav.ts";
import { allAttendees, hasOccurrences, parseRange, readEvent, readOccurrences } from "./ics-read.ts";
import { createIcs, deleteOccurrence, SCOPE_MESSAGE, updateIcs, withUid } from "./ics-write.ts";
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
export interface ChangeOptions {
  scope?: Scope;
  confirmAttendees?: boolean;
}

const DEFAULT_LIMIT = 100, MAX_LIMIT = 500, MAX_YEARS = 5;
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

  async #collect(range: Range, calendarIds: string[] | undefined, limit = DEFAULT_LIMIT, keep: (e: CalendarEvent) => boolean = () => true): Promise<EventList> {
    const { from, to } = parseRange(range);
    if (to - from > MAX_YEARS * 366 * 86_400_000) throw new CalendarError("INVALID", `The period is too long. Ask for ${MAX_YEARS} years at most`);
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
    found.sort((a, b) => a.at - b.at || a.view.title.localeCompare(b.view.title));
    const max = Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
    return { events: found.slice(0, max).map((f) => f.view), truncated: found.length > max, skipped };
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
    return this.#collect(range, query.calendarIds, query.limit, (e) => [e.title, e.location, e.notes].some((t) => t && fold(t).includes(needle)));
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

  async #overlaps({ start, end }: EventInput): Promise<EventView[]> {
    if (start.kind === "date") return [];
    const from = instant(start, this.#timezone), to = Math.max(instant(end, this.#timezone), from + 60_000);
    const range = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
    return (await this.#collect(range, undefined, MAX_LIMIT, (e) => e.start.kind === "datetime" && !e.cancelled)).events;
  }

  /** Everything that must hold before an existing event may be changed. */
  async #forChange(id: string, version: string, options: ChangeOptions) {
    const located = await this.#locate(id);
    const { object, calendar, recurrenceId } = located;
    if (calendar.readOnly) throw new CalendarError("READ_ONLY", `The calendar "${calendar.name}" is read-only`);
    if (!sameVersion(object.etag, version)) throw new CalendarError("CONFLICT", "The event was changed on another device in the meantime");
    const event = readEvent(object.ics, recurrenceId, this.#timezone);
    if (event.isRecurring && !options.scope) throw new CalendarError("SCOPE_REQUIRED", SCOPE_MESSAGE);
    const attendees = options.scope === "one" ? event.attendees : allAttendees(object.ics);
    if (attendees.length && !options.confirmAttendees) {
      throw new CalendarError("ATTENDEES_CONFIRM", `iCloud may notify the attendees about this change: ${attendees.join(", ")}`);
    }
    return { ...located, event };
  }

  async updateEvent(id: string, version: string, patch: EventPatch, options: ChangeOptions): Promise<EventView> {
    const { object, calendar, recurrenceId, event } = await this.#forChange(id, version, options);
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
    const copy = await this.#client.createObject(target.id, uid, withUid(object.ics, uid));
    const both = () => new CalendarError("WRITE_UNKNOWN", `The event was copied to "${target.name}", but it is unknown whether the original was deleted, so it may now be in both calendars`);
    try {
      await this.#client.deleteObject(object.url, object.etag);
    } catch (error) {
      if (!(error instanceof CalendarError) || error.code === "WRITE_UNKNOWN") throw both();
      // The original was certainly not deleted: take the copy back.
      try {
        await this.#client.deleteObject(copy.url, copy.etag || (await this.#client.getObject(copy.url)).etag);
      } catch {
        throw both();
      }
      throw error;
    }
    return copy;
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
    await this.#client.deleteObject(object.url, object.etag);
  }
}
