import { spawn } from "node:child_process";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CalDavClient } from "./calendar/caldav.ts";
import { CalendarService } from "./calendar/service.ts";
import { ConnectServer } from "./connect/server.ts";
import { createStore } from "./credentials/store.ts";
import { createServer } from "./mcp/tools.ts";
import { findNewerVersion, VERSION } from "./update.ts";

function openBrowser(url: string): void {
  const [file, args] = process.platform === "win32"
    ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", url]]
    : ["/usr/bin/open", [url]];
  // The address is also returned to Claude, so a browser that does not open is not fatal.
  spawn(file as string, args as string[], { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const store = createStore();
const server = createServer({
  store,
  connect: new ConnectServer({ store, verify: (credentials) => new CalDavClient(credentials).verify(), openBrowser }),
  makeService: (credentials) => new CalendarService(new CalDavClient(credentials), timezone),
  timezone,
  newerVersion: () => findNewerVersion(VERSION),
});
// Claude closes stdin when the session ends; without this the process would stay behind.
process.stdin.on("end", () => process.exit(0)).on("close", () => process.exit(0));
void server.connect(new StdioServerTransport());
