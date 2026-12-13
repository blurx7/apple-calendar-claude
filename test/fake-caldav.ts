import http from "node:http";
import type { AddressInfo } from "node:net";
import ICAL from "ical.js";

export interface FakeCalendar { name: string; components?: string[]; writable?: boolean; isDefault?: boolean; objects: Map<string, { etag: string; ics: string }> }
export interface Seen { method: string; path: string; auth?: string; body: string }

/** In-memory CalDAV server shaped like iCloud: discovery on one host, data on another. */
export class FakeCalDav {
  calendars = new Map<string, FakeCalendar>();
  seen: Seen[] = [];
  password = "aaaa-bbbb-cccc-dddd";
  /** Return true when the hook answered (or killed) the request itself. */
  intercept?: (req: Seen, res: http.ServerResponse) => boolean;
  redirectTo?: string;
  sendEtagOnPut = true;
  /** "ignored" is what iCloud does within one calendar: it answers 201 and moves nothing. */
  move: "works" | "ignored" | "refused" = "works";
  private tag = 1;
  private server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => this.handle({ method: req.method!, path: decodeURI(req.url!), auth: req.headers.authorization, body }, req.headers, res));
  });

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    return (this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`);
  }
  url = "";
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise((r) => this.server.close(r)); }

  addCalendar(id: string, init: Partial<FakeCalendar> & { name: string }): FakeCalendar {
    const calendar = { objects: new Map(), ...init } as FakeCalendar;
    this.calendars.set(`/123/calendars/${id}/`, calendar);
    return calendar;
  }
  put(id: string, file: string, ics: string): string {
    const etag = `"e${this.tag++}"`;
    this.calendars.get(`/123/calendars/${id}/`)!.objects.set(file, { etag, ics });
    return etag;
  }
  writes(): Seen[] { return this.seen.filter((s) => ["PUT", "DELETE", "MOVE"].includes(s.method)); }

  private handle(req: Seen, headers: http.IncomingHttpHeaders, res: http.ServerResponse): void {
    this.seen.push(req);
    if (this.intercept?.(req, res)) return;
    const expected = "Basic " + Buffer.from(`me@example.com:${this.password}`).toString("base64");
    if (req.auth !== expected) { res.writeHead(401).end(); return; }
    if (this.redirectTo && req.path === "/") { res.writeHead(301, { Location: this.redirectTo }).end(); return; }
    const multi = (items: string[]) => res.writeHead(207, { "Content-Type": "text/xml" }).end(
      `<?xml version="1.0" encoding="UTF-8"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">${items.join("")}</multistatus>`);
    const item = (href: string, props: string) => `<response><href>${encodeURI(href)}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><displayname2/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response>`;
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

    if (req.method === "PROPFIND") {
      if (req.path === "/" || req.path === "/root/") return void multi([item(req.path, "<current-user-principal><href>/123/principal/</href></current-user-principal>")]);
      if (req.path === "/123/principal/") return void multi([item(req.path, `<C:calendar-home-set><href>${this.url}/123/calendars/</href></C:calendar-home-set><C:schedule-inbox-URL><href>/123/calendars/inbox/</href></C:schedule-inbox-URL>`)]);
      if (req.path === "/123/calendars/inbox/") {
        const def = [...this.calendars].find(([, c]) => c.isDefault)?.[0];
        return void multi([item(req.path, def ? `<C:schedule-default-calendar-URL><href>${def}</href></C:schedule-default-calendar-URL>` : "")]);
      }
      if (req.path === "/123/calendars/") {
        return void multi([
          item(req.path, "<resourcetype><collection/></resourcetype>"),
          item("/123/calendars/inbox/", "<resourcetype><collection/><C:schedule-inbox/></resourcetype>"),
          ...[...this.calendars].map(([path, c]) => item(path,
            `<displayname>${esc(c.name)}</displayname><resourcetype><collection/><C:calendar/></resourcetype><A:calendar-color>#FF2968FF</A:calendar-color>` +
            `<C:supported-calendar-component-set>${(c.components ?? ["VEVENT"]).map((n) => `<C:comp name="${n}"/>`).join("")}</C:supported-calendar-component-set>` +
            `<current-user-privilege-set><privilege><read/></privilege>${c.writable === false ? "" : "<privilege><write/></privilege>"}</current-user-privilege-set>`)),
        ]);
      }
      return void res.writeHead(404).end();
    }

    const dir = req.path.slice(0, req.path.lastIndexOf("/") + 1), file = req.path.slice(dir.length);
    const calendar = this.calendars.get(dir);
    if (!calendar) return void res.writeHead(404).end();
    if (req.method === "REPORT") {
      return void multi([...calendar.objects].map(([name, o]) => item(dir + name, `<getetag>${esc(o.etag)}</getetag><C:calendar-data>${esc(o.ics)}</C:calendar-data>`)));
    }
    const object = calendar.objects.get(file);
    if (req.method === "GET") return void (object ? res.writeHead(200, { ETag: object.etag }).end(object.ics) : res.writeHead(404).end());
    if (calendar.writable === false) return void res.writeHead(403).end();
    if (headers["if-none-match"] === "*" && object) return void res.writeHead(412).end();
    if (headers["if-match"] && headers["if-match"] !== object?.etag) return void res.writeHead(object ? 412 : 404).end();
    if (req.method === "MOVE") {
      if (this.move === "refused") return void res.writeHead(405).end();
      if (!object) return void res.writeHead(404).end();
      const to = decodeURI(new URL(String(headers.destination)).pathname), dir2 = to.slice(0, to.lastIndexOf("/") + 1);
      const target = this.calendars.get(dir2);
      if (!target || target.writable === false) return void res.writeHead(403).end();
      if (this.move === "works") { calendar.objects.delete(file); target.objects.set(to.slice(dir2.length), { etag: `"e${this.tag++}"`, ics: object.ics }); }
      return void res.writeHead(201).end();
    }
    if (req.method === "DELETE") { calendar.objects.delete(file); return void res.writeHead(204).end(); }
    if (req.method === "PUT") {
      ICAL.parse(req.body); // a real server refuses broken data
      const etag = `"e${this.tag++}"`;
      calendar.objects.set(file, { etag, ics: req.body });
      return void res.writeHead(object ? 204 : 201, this.sendEtagOnPut ? { ETag: etag } : {}).end();
    }
    res.writeHead(405).end();
  }
}
