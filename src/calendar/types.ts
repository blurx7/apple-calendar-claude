export type EventTime =
  | { kind: "date"; date: string } // "2026-12-14"
  | { kind: "datetime"; local: string; timezone: string }; // "2026-12-14T19:00", IANA zone

export interface Recurrence {
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  interval?: number;
  count?: number;
  /** Last day on which the event may repeat, inclusive: "2027-01-31". */
  until?: string;
  /** "MO", or "2MO" / "-1FR" for monthly and yearly rules. */
  byDay?: string[];
  /** Full RRULE as stored. Filled when reading, ignored when writing. */
  rule?: string;
}

export interface CalendarEvent {
  uid: string;
  /** Original start of this occurrence: UTC ISO time, or a date for all-day events. */
  recurrenceId?: string;
  isRecurring: boolean;
  title: string;
  start: EventTime;
  /** For all-day events: the last day, inclusive. */
  end: EventTime;
  location?: string;
  notes?: string;
  url?: string;
  /** Minutes before the start; negative means after it. */
  reminderMinutes: number[];
  /** Time to get there, shown by Apple before the event. */
  travelMinutes?: number;
  recurrence?: Recurrence;
  attendees: string[];
  /** Those of the attendees who said no. The person may be one of them, under any of their addresses. */
  declinedBy?: string[];
  cancelled?: true;
  /** The event does not block the time. */
  showsAsFree?: true;
}

export interface EventInput {
  title: string;
  start: EventTime;
  end: EventTime;
  location?: string;
  notes?: string;
  url?: string;
  reminderMinutes?: number[];
  travelMinutes?: number;
  recurrence?: Recurrence;
}
/** Missing field: keep. null: clear. */
export type EventPatch = { [K in keyof EventInput]?: EventInput[K] | null };
export type Scope = "one" | "following" | "series";

/** ISO times with an offset; `to` is exclusive. */
export interface Range {
  from: string;
  to: string;
}

export type ErrorCode =
  | "NOT_CONNECTED" | "AUTH" | "NETWORK" | "WRITE_UNKNOWN" | "READ_ONLY" | "NOT_FOUND"
  | "CONFLICT" | "SCOPE_REQUIRED" | "ATTENDEES_CONFIRM" | "CALENDAR_REQUIRED" | "STORAGE" | "INVALID";

export class CalendarError extends Error {
  constructor(public code: ErrorCode, message: string) {
    super(message);
    this.name = "CalendarError";
  }
}
