import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Credentials } from "../calendar/caldav.ts";
import { CalendarError } from "../calendar/types.ts";
import type { CredentialStore } from "../credentials/store.ts";
import { renderPage, type Lang, type PageState } from "./page.ts";

export interface ConnectOptions {
  store: CredentialStore;
  verify: (credentials: Credentials) => Promise<void>;
  openBrowser: (url: string) => void;
  ttlMs?: number;
}
interface Session { server: http.Server; url: string; origin: string; token: string; expiresAt: number; used: boolean }

const MAX_BODY = 8 * 1024;

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const language = (header: string | undefined): Lang => (/^\s*ru\b/i.test(header ?? "") ? "ru" : "en");

/** Returns the canonical form, or undefined when this cannot be an app-specific password. */
export function normalizeAppPassword(input: string): string | undefined {
  const letters = input.replace(/[\s\-\u2010-\u2015]/g, "").toLowerCase();
  return /^[a-z]{16}$/.test(letters) ? letters.match(/.{4}/g)!.join("-") : undefined;
}

function readBody(req: http.IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on("end", () => resolve(size > MAX_BODY ? undefined : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export class ConnectServer {
  #options: ConnectOptions;
  #session?: Session;
  #starting?: Promise<string>;

  constructor(options: ConnectOptions) {
    this.#options = options;
  }

  /**
   * Returns the address of the page and opens it in the browser. Parallel calls share one page.
   * With `reopen` false a page that is already open is not opened in another tab.
   */
  start(reopen = true): Promise<string> {
    this.#starting ??= this.#open(reopen).finally(() => (this.#starting = undefined));
    return this.#starting;
  }

  async #open(reopen: boolean): Promise<string> {
    const fresh = !this.#session || this.#session.used || Date.now() >= this.#session.expiresAt;
    if (fresh) {
      await this.stop();
      this.#session = await this.#listen();
    }
    const { url } = this.#session!;
    if (fresh || reopen) this.#options.openBrowser(url);
    return url;
  }

  async stop(): Promise<void> {
    const server = this.#session?.server;
    this.#session = undefined;
    if (!server?.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  async #listen(): Promise<Session> {
    const token = randomBytes(32).toString("base64url");
    const server = http.createServer((req, res) => {
      this.#handle(session, req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    server.unref();
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const session: Session = {
      server, origin, token, url: `${origin}/?token=${token}`, used: false, expiresAt: Date.now() + (this.#options.ttlMs ?? 10 * 60_000),
    };
    return session;
  }

  async #handle(session: Session, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const nonce = randomBytes(16).toString("base64");
    const lang = language(req.headers["accept-language"]);
    const reply = (status: number, state: Omit<PageState, "token" | "nonce">) => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
        // "no-referrer" would make browsers send "Origin: null" with our own form.
        "Referrer-Policy": "same-origin", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
      });
      res.end(renderPage(lang, { token: session.token, nonce, ...state }));
    };
    const url = new URL(req.url ?? "/", session.origin);
    if (`http://${req.headers.host}` !== session.origin) return reply(403, { closed: "forbidden" });

    if (req.method === "GET" && url.pathname === "/") {
      if (!same(url.searchParams.get("token") ?? "", session.token)) return reply(403, { closed: "forbidden" });
      if (session.used || Date.now() >= session.expiresAt) return reply(410, { closed: "expired" });
      return reply(200, {});
    }
    if (req.method !== "POST" || url.pathname !== "/connect") {
      res.writeHead(404).end();
      return;
    }

    if (req.headers.origin !== session.origin) return reply(403, { closed: "forbidden" });
    const body = await readBody(req);
    if (body === undefined) {
      res.writeHead(413, { Connection: "close" }).end();
      return;
    }
    const form = new URLSearchParams(body);
    if (!same(form.get("token") ?? "", session.token)) return reply(403, { closed: "forbidden" });
    if (session.used || Date.now() >= session.expiresAt) return reply(410, { closed: "expired" });

    const appleId = (form.get("appleId") ?? "").trim();
    const appPassword = normalizeAppPassword(form.get("password") ?? "");
    if (!appPassword || !appleId || appleId.includes(":")) return reply(400, { appleId, error: "format" });
    try {
      await this.#options.verify({ appleId, appPassword });
    } catch (error) {
      return reply(400, { appleId, error: error instanceof CalendarError && error.code === "AUTH" ? "auth" : "network" });
    }
    try {
      await this.#options.store.save({ appleId, appPassword });
    } catch {
      return reply(500, { appleId, error: "storage" });
    }
    session.used = true;
    res.once("finish", () => {
      session.server.close();
      setTimeout(() => session.server.closeAllConnections(), 20).unref();
    });
    reply(200, { done: true });
  }
}
