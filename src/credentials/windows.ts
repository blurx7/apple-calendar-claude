import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CalendarError } from "../calendar/types.ts";
import { decode, encode, saveFailed, type CredentialStore, type Run } from "./store.ts";

const unreadable = () => new CalendarError("STORAGE", "The saved sign-in could not be read from the computer's protected storage");

/** DPAPI: only the same Windows user on the same computer can decrypt the file. */
const script = (method: "Protect" | "Unprotect") =>
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
  "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
  `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${method}($data,$null,'CurrentUser')))`;

export function windowsStore(dir: string, run: Run): CredentialStore {
  const file = path.join(dir, "credentials.dat");
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const dpapi = (method: "Protect" | "Unprotect", input: string) =>
    run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script(method)], input);
  return {
    async load() {
      const sealed = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw unreadable();
      });
      if (!sealed) return null;
      const { code, stdout } = await dpapi("Unprotect", sealed);
      if (code === -1) throw unreadable(); // says nothing about the file, so the sign-in must not look lost
      return code === 0 ? decode(stdout) : null;
    },
    async save(credentials) {
      const { code, stdout } = await dpapi("Protect", encode(credentials));
      if (code !== 0 || !stdout.trim()) throw saveFailed();
      await mkdir(dir, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, stdout.trim(), { mode: 0o600 });
      await rename(temporary, file);
    },
    clear: () => rm(file, { force: true }),
  };
}
