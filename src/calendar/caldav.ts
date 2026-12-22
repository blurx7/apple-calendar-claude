import { XMLParser } from "fast-xml-parser";
import { DAY } from "./ics-common.ts";
import { parseRange } from "./ics-read.ts";
import { CalendarError, type ErrorCode, type Range } from "./types.ts";

export interface Credentials {
  appleId: string;
  appPassword: string;
}
export interface CalendarInfo {
  id: string;
  name: string;
  color?: string;
  readOnly: boolean;
  isDefault: boolean;
}
export interface CalendarObject {
  url: string;
  /** Empty when the server did not report a version after a write. */
  etag: string;
  ics: string;
}
export interface CalDavOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  isAllowedHost?: (url: URL) => boolean;
  retryDelayMs?: number;
}

/** The password gives access to more than the calendar, so it may go only to iCloud over HTTPS. */
export function isICloudUrl(url: URL): boolean {
  return url.protocol === "https:" && url.port === "" && (url.hostname === "icloud.com" || url.hostname.endsWith(".icloud.com"));
}

const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const READ_ATTEMPTS = 3;
const NETWORK = "iCloud is not responding. Check the internet connection and try again";
const UNKNOWN = "The connection broke while saving, so it is unknown whether iCloud applied the change. Check the calendar before trying again";

// ---------- XML ----------

type Node = Record<string, unknown>;
const parser = new XMLParser({
  removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: "@", parseTagValue: false, parseAttributeValue: false,
  processEntities: false, isArray: (name) => ["response", "propstat", "privilege", "comp"].includes(name),
});
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** A reference outside Unicode is left as written: String.fromCodePoint would throw and no list could be read. */
const codePoint = (n: number, all: string) => (n <= 0x10ffff ? String.fromCodePoint(n) : all);
export const decode = (s: string) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
  hex ? codePoint(parseInt(hex, 16), all) : dec ? codePoint(Number(dec), all) : (ENTITIES[name] ?? all));
const text = (value: unknown): string | undefined => {
  const raw = typeof value === "object" && value ? (value as Node)["#text"] : value;
  return typeof raw === "string" && raw !== "" ? decode(raw) : undefined;
};
const child = (node: unknown, name: string): unknown => (node && typeof node === "object" ? (node as Node)[name] : undefined);
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** CDATA is literal text. Escaping it lets everything be decoded once; otherwise "&#10;" in a note could add fields to the event. */
const unwrapCdata = (xml: string) => xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, literal: string) => escapeXml(literal));

interface DavItem { url: string; props: Node }
function parseMultistatus(xml: string, base: string): DavItem[] {
  let root: unknown;
  try {
    root = parser.parse(unwrapCdata(xml));
  } catch { /* reported below */ }
  // Without this check a broken reply would look like an empty calendar.
  if (!root || typeof root !== "object" || !("multistatus" in root)) throw new CalendarError("NETWORK", "iCloud sent a reply that cannot be read");
  return ((child(root.multistatus, "response") as Node[] | undefined) ?? []).flatMap((r) => {
    const href = text(r.href);
    if (!href) return [];
    const props: Node = {};
    for (const stat of (r.propstat as Node[] | undefined) ?? []) {
      if (/ 2\d\d /.test(`${text(stat.status)} `) && stat.prop && typeof stat.prop === "object") Object.assign(props, stat.prop);
    }
    return [{ url: new URL(href, base).href, props }];
  });
}

const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"';
const propfindBody = (props: string) => `<?xml version="1.0" encoding="utf-8"?><d:propfind ${NS}><d:prop>${props}</d:prop></d:propfind>`;
const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");

// ---------- client ----------

interface Reply { status: number; url: string; etag: string; body: string }
interface Call { method: string; url: string; headers?: Record<string, string>; body?: string }

export class CalDavClient {
  readonly #authorization: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #isAllowed: (url: URL) => boolean;
  readonly #retryDelay: number;
  #home?: Promise<{ home: string; inbox?: string }>;

  constructor(creds: Credentials, options: CalDavOptions = {}) {
    this.#authorization = "Basic " + Buffer.from(`${creds.appleId}:${creds.appPassword}`).toString("base64");
    this.#baseUrl = options.baseUrl ?? "https://caldav.icloud.com";
    this.#fetch = options.fetch ?? fetch;
    this.#isAllowed = options.isAllowedHost ?? isICloudUrl;
    this.#retryDelay = options.retryDelayMs ?? 500;
  }

  /** One exchange, following redirects by hand so the password never leaves allowed hosts. */
  async #send(call: Call): Promise<Reply> {
    let url = new URL(call.url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!this.#isAllowed(url)) throw new CalendarError("NETWORK", `Refused to send the password to ${url.host}`);
      const response = await this.#fetch(url, {
        // Bun repeats a request by itself when a reused connection breaks; a fresh one per write prevents that.
        keepalive: !["PUT", "DELETE", "MOVE"].includes(call.method),
        method: call.method, body: call.body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { ...call.headers, Authorization: this.#authorization },
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, url);
        continue;
      }
      return { status: response.status, url: url.href, etag: response.headers.get("etag") ?? "", body: await response.text() };
    }
    throw new CalendarError("NETWORK", "iCloud redirected too many times");
  }

  async #read(call: Call, discovery = false): Promise<Reply> {
    for (let attempt = 1; ; attempt++) {
      let reply: Reply | undefined;
      try {
        reply = await this.#send(call);
      } catch (error) {
        if (error instanceof CalendarError) throw error;
      }
      if (reply && reply.status < 500 && reply.status !== 429) {
        if (reply.status >= 200 && reply.status < 300) return reply;
        throw this.#failure(reply.status, discovery ? "AUTH" : "NOT_FOUND");
      }
      if (attempt === READ_ATTEMPTS) throw new CalendarError("NETWORK", NETWORK);
      await new Promise((r) => setTimeout(r, this.#retryDelay * attempt));
    }
  }

  /** Never repeated: a second attempt could create a duplicate. */
  async #write(call: Call): Promise<Reply> {
    let reply: Reply;
    try {
      reply = await this.#send(call);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw new CalendarError("WRITE_UNKNOWN", UNKNOWN);
    }
    if (reply.status >= 500) throw new CalendarError("WRITE_UNKNOWN", UNKNOWN);
    if (reply.status >= 200 && reply.status < 300) return reply;
    throw this.#failure(reply.status, "READ_ONLY");
  }

  #failure(status: number, forbidden: ErrorCode): CalendarError {
    if (status === 401 || (status === 403 && forbidden === "AUTH")) {
      return new CalendarError("AUTH", "iCloud did not accept the Apple ID or the app-specific password");
    }
    if (status === 403 && forbidden === "READ_ONLY") return new CalendarError("READ_ONLY", "iCloud does not allow changes in this calendar");
    if (status === 403 || status === 404 || status === 410) return new CalendarError("NOT_FOUND", "This event or calendar no longer exists");
    if (status === 412 || status === 409) return new CalendarError("CONFLICT", "The event was changed on another device in the meantime");
    if (status === 429) return new CalendarError("NETWORK", "iCloud is receiving too many requests, so nothing was changed. Try again in a few minutes");
    return new CalendarError("INVALID", `iCloud rejected the request (code ${status})`);
  }

  async #propfind(url: string, depth: "0" | "1", props: string): Promise<DavItem[]> {
    const reply = await this.#read({
      method: "PROPFIND", url, headers: { Depth: depth, "Content-Type": "application/xml; charset=utf-8" }, body: propfindBody(props),
    }, true);
    return parseMultistatus(reply.body, reply.url);
  }

  #discover(): Promise<{ home: string; inbox?: string }> {
    this.#home ??= (async () => {
      const hrefOf = (items: DavItem[], name: string) => {
        for (const item of items) {
          const href = text(child(item.props[name], "href"));
          if (href) return new URL(href, item.url).href;
        }
        return undefined;
      };
      const principal = hrefOf(await this.#propfind(new URL("/", this.#baseUrl).href, "0", "<d:current-user-principal/>"), "current-user-principal");
      if (!principal) throw new CalendarError("NETWORK", "iCloud did not return the account address");
      const items = await this.#propfind(principal, "0", "<c:calendar-home-set/><c:schedule-inbox-URL/>");
      const home = hrefOf(items, "calendar-home-set");
      if (!home) throw new CalendarError("NETWORK", "iCloud did not return the calendar address");
      return { home, inbox: hrefOf(items, "schedule-inbox-URL") };
    })().catch((error) => {
      this.#home = undefined;
      throw error;
    });
    return this.#home;
  }

  async verify(): Promise<void> {
    const { home } = await this.#discover();
    await this.#propfind(home, "0", "<d:resourcetype/>");
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const { home, inbox } = await this.#discover();
    const [items, defaultId] = await Promise.all([
      this.#propfind(home, "1", "<d:displayname/><d:resourcetype/><d:current-user-privilege-set/><a:calendar-color/><c:supported-calendar-component-set/>"),
      this.#defaultCalendar(inbox),
    ]);
    return items.flatMap(({ url, props }) => {
      const type = props.resourcetype;
      if (!type || typeof type !== "object" || !("calendar" in type)) return [];
      const components = (child(props["supported-calendar-component-set"], "comp") as Node[] | undefined)?.map((c) => c["@name"]);
      if (components && !components.includes("VEVENT")) return [];
      const privileges = child(props["current-user-privilege-set"], "privilege") as Node[] | undefined;
      const canWrite = !privileges || privileges.some((p) => p && typeof p === "object" && ["all", "write", "write-content", "bind"].some((n) => n in p));
      const color = text(props["calendar-color"])?.slice(0, 7);
      return [{ id: url, name: text(props.displayname) ?? "Untitled", ...(color && { color }), readOnly: !canWrite, isDefault: url === defaultId }];
    });
  }

  /** Optional information: without it the person is simply asked which calendar to use. */
  async #defaultCalendar(inbox: string | undefined): Promise<string | undefined> {
    if (!inbox) return undefined;
    try {
      for (const item of await this.#propfind(inbox, "0", "<c:schedule-default-calendar-URL/>")) {
        const href = text(child(item.props["schedule-default-calendar-URL"], "href"));
        if (href) return new URL(href, item.url).href;
      }
    } catch { /* not available for this account */ }
    return undefined;
  }

  async queryObjects(calendarId: string, range: Range): Promise<CalendarObject[]> {
    // The server may place all-day events in another time zone. The exact period is applied when reading.
    const { from, to } = parseRange(range);
    const reply = await this.#read({
      method: "REPORT", url: calendarId, headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
      body: `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${NS}><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter>` +
        `<c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${escapeXml(utc(from - DAY))}" end="${escapeXml(utc(to + DAY))}"/></c:comp-filter></c:comp-filter>` +
        `</c:filter></c:calendar-query>`,
    });
    return parseMultistatus(reply.body, reply.url).flatMap(({ url, props }) => {
      if (url === calendarId) return [];
      // Empty data is passed on so that the event is counted as unreadable.
      return [{ url, etag: text(props.getetag) ?? "", ics: text(props["calendar-data"]) ?? "" }];
    });
  }

  async getObject(url: string): Promise<CalendarObject> {
    const reply = await this.#read({ method: "GET", url });
    return { url, etag: reply.etag, ics: reply.body };
  }

  async createObject(calendarId: string, uid: string, ics: string): Promise<CalendarObject> {
    const url = new URL(`${encodeURIComponent(uid)}.ics`, calendarId).href;
    try {
      return await this.#put(url, ics, { "If-None-Match": "*" });
    } catch (error) {
      // The name is random, so "already exists" can only mean that this very event was saved.
      if (error instanceof CalendarError && error.code === "CONFLICT") throw new CalendarError("WRITE_UNKNOWN", UNKNOWN);
      throw error;
    }
  }

  updateObject(url: string, etag: string, ics: string): Promise<CalendarObject> {
    return this.#put(url, ics, { "If-Match": etag });
  }

  async #put(url: string, ics: string, condition: Record<string, string>): Promise<CalendarObject> {
    const reply = await this.#write({ method: "PUT", url, headers: { ...condition, "Content-Type": "text/calendar; charset=utf-8" }, body: ics });
    if (reply.etag) return { url, etag: reply.etag, ics };
    // The change is saved at this point; a failed re-read must not look like a failed save.
    return this.getObject(url).catch(() => ({ url, etag: "", ics }));
  }

  /**
   * Moves an event to another calendar and checks where it ended up: iCloud may answer "done" without moving anything.
   * Returns undefined when the event certainly stayed where it was.
   */
  async moveObject(object: CalendarObject, calendarId: string): Promise<CalendarObject | undefined> {
    const destination = new URL(object.url.slice(object.url.lastIndexOf("/") + 1), calendarId).href;
    try {
      await this.#write({ method: "MOVE", url: object.url, headers: { Destination: destination, Overwrite: "F", "If-Match": object.etag } });
    } catch (error) {
      if (error instanceof CalendarError && ["READ_ONLY", "CONFLICT", "INVALID"].includes(error.code)) return undefined;
      throw error;
    }
    const at = (url: string) => this.getObject(url).catch((error) => {
      if (error instanceof CalendarError && error.code === "NOT_FOUND") return undefined;
      throw new CalendarError("WRITE_UNKNOWN", UNKNOWN);
    });
    const moved = await at(destination);
    if (moved) return moved;
    if (await at(object.url)) return undefined;
    throw new CalendarError("WRITE_UNKNOWN", UNKNOWN);
  }

  async deleteObject(url: string, etag: string): Promise<void> {
    await this.#write({ method: "DELETE", url, headers: { "If-Match": etag } });
  }
}
