// Runs under Bun, the runtime shipped with the plugin. Started by bun.test.ts.
import { CalDavClient } from "../src/calendar/caldav.ts";
import { CalendarService } from "../src/calendar/service.ts";
import { ConnectServer } from "../src/connect/server.ts";
import { createStore, type Run } from "../src/credentials/store.ts";

const [baseUrl, dir, password] = process.argv.slice(2) as [string, string, string];
const options = { baseUrl, isAllowedHost: (u: URL) => u.hostname === "127.0.0.1", retryDelayMs: 1 };
// Elsewhere only the Windows encryption tool is replaced; everything around it is the same.
const fakeTool: Run = async (_file, _args, stdin) => ({ code: 0, stdout: [...stdin.trim()].reverse().join("") });
const store = createStore(process.platform === "win32" ? { dir } : { dir, platform: "win32", run: fakeTool });
const connect = new ConnectServer({ store, verify: (c) => new CalDavClient(c, options).verify(), openBrowser: () => {} });
const out: Record<string, unknown> = { bun: process.versions.bun };

const url = await connect.start();
console.log(url);
while (!(await store.load())) await new Promise((r) => setTimeout(r, 50));
const creds = (await store.load())!;
out.savedPasswordMatches = creds.appPassword === password;
const service = new CalendarService(new CalDavClient(creds, options), "Europe/Prague");
const range = { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" };
out.before = (await service.listEvents(range)).events.length;
const { event } = await service.createEvent({
  title: "Из Bun", start: { kind: "datetime", local: "2026-12-18T19:00", timezone: "Europe/Prague" }, end: { kind: "datetime", local: "2026-12-18T20:00", timezone: "Europe/Prague" },
  recurrence: { frequency: "daily", count: 3 },
});
const second = (await service.searchEvents({ ...range, text: "из bun" })).events[1]!;
await service.updateEvent(second.id, second.version, { title: "Изменено" }, { scope: "one" });
out.titles = (await service.listEvents(range)).events.map((e) => e.title);
out.stale = await service.deleteEvent(event.id, event.version, { scope: "series" }).catch((e) => e.code);
const fresh = (await service.listEvents(range)).events[0]!;
await service.deleteEvent(fresh.id, fresh.version, { scope: "series" });
out.after = (await service.listEvents(range)).events.length;
out.foreignHost = await new CalDavClient(creds, { ...options, isAllowedHost: () => false }).verify().catch((e) => e.code);
out.wrongPassword = await new CalDavClient({ ...creds, appPassword: "x" }, options).verify().catch((e) => e.code);
out.lostCreate = await service.createEvent({
  title: "drop", start: { kind: "date", date: "2026-12-20" }, end: { kind: "date", date: "2026-12-20" },
}).catch((e) => e.code);
await store.clear();
out.cleared = (await store.load()) === null;
console.log(JSON.stringify(out));
process.exit(0);
