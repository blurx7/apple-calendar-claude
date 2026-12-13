import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import type { Credentials } from "../calendar/caldav.ts";
import { CalendarError } from "../calendar/types.ts";
import { macosStore } from "./macos.ts";
import { windowsStore } from "./windows.ts";

export interface CredentialStore {
  load(): Promise<Credentials | null>;
  save(credentials: Credentials): Promise<void>;
  clear(): Promise<void>;
}
/** Secrets go through stdin only: arguments are visible to other programs. */
export type Run = (file: string, args: string[], stdin: string) => Promise<{ code: number; stdout: string }>;

const runProcess: Run = (file, args, stdin) => new Promise((resolve) => {
  const child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.on("error", () => resolve({ code: -1, stdout: "" }));
  child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
  child.stdin.on("error", () => {});
  child.stdin.end(stdin);
});

/** Not in AppData: Store apps on Windows see a private copy of it, so Cowork and Claude Code would not share the sign-in. */
export const defaultDir = (): string => path.join(homedir(), ".apple-calendar-claude");

export function createStore(
  options: { platform?: NodeJS.Platform; dir?: string; service?: string; run?: Run } = {},
): CredentialStore {
  const { platform = process.platform, dir = defaultDir(), service = "apple-calendar-claude", run = runProcess } = options;
  if (platform === "win32") return windowsStore(dir, run);
  if (platform === "darwin") return macosStore(service, run);
  throw new CalendarError("INVALID", "This plugin works on Windows and macOS only");
}

export const encode = (c: Credentials): string => Buffer.from(JSON.stringify(c)).toString("base64");
export function decode(text: string): Credentials | null {
  try {
    const data = JSON.parse(Buffer.from(text.trim(), "base64").toString()) as Partial<Credentials>;
    return typeof data.appleId === "string" && typeof data.appPassword === "string" ? { appleId: data.appleId, appPassword: data.appPassword } : null;
  } catch {
    return null;
  }
}
export const saveFailed = (): CalendarError => new CalendarError("INVALID", "The computer's protected storage did not accept the password, so nothing was saved");
