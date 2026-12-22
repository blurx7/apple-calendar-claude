import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createStore, runProcess, type Run } from "../src/credentials/store.ts";

const creds = { appleId: "имя\"'$@example.com", appPassword: "abcd-efgh-ijkl-mnop" };
const b64 = (s: string) => Buffer.from(s).toString("base64");
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "cal-cred-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

test.runIf(process.platform === "win32")("round-trips on this OS, hides the password and clears twice", async () => {
  const store = createStore({ dir });
  expect(await store.load()).toBeNull();
  await store.save(creds);
  expect(await createStore({ dir }).load()).toEqual(creds);
  for (const file of await readdir(dir)) {
    const content = await readFile(path.join(dir, file), "utf8");
    for (const secret of [creds.appPassword, b64(creds.appPassword), b64(JSON.stringify(creds))]) expect(content).not.toContain(secret);
  }
  await store.clear();
  await store.clear();
  expect(await store.load()).toBeNull();
});

/** Behaves like the Windows tool closely enough to observe how the secret is passed. */
function recorder() {
  const calls: { file: string; args: string[]; stdin: string }[] = [];
  let saved: string | undefined;
  const run: Run = async (file, args, stdin) => {
    calls.push({ file, args, stdin });
    return { code: 0, stdout: [...stdin.trim()].reverse().join("") };
  };
  return { calls, run };
}

test.each(["win32"] as const)("secret never appears in process arguments on %s", async (platform) => {
  const { calls, run } = recorder();
  const store = createStore({ platform, dir, run });
  await store.save(creds);
  expect(await store.load()).toEqual(creds);
  const args = JSON.stringify(calls.map((c) => [c.file, c.args]));
  for (const secret of [creds.appPassword, b64(creds.appPassword), b64(JSON.stringify(creds)), Buffer.from(b64(JSON.stringify(creds))).toString("hex")]) {
    expect(args).not.toContain(secret);
  }
});

test("a file that cannot be decrypted counts as not connected", async () => {
  await writeFile(path.join(dir, "credentials.dat"), "AAAA");
  expect(await createStore({ platform: "win32", dir, run: async () => ({ code: 1, stdout: "" }) }).load()).toBeNull();
});

test.each(["win32"] as const)("a failed save on %s is reported without the secret", async (platform) => {
  const error = await createStore({ platform, dir, run: async () => ({ code: 1, stdout: "" }) }).save(creds).catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain(creds.appPassword);
});

test("other systems are refused clearly", () => {
  expect(() => createStore({ platform: "linux" })).toThrowError(/Windows only/);
});

test("a tool that does not run or a locked file is an error, not a missing sign-in", async () => {
  await writeFile(path.join(dir, "credentials.dat"), "AAAA");
  await expect(createStore({ platform: "win32", dir, run: async () => ({ code: -1, stdout: "" }) }).load()).rejects.toMatchObject({ code: "STORAGE" });
  await rm(path.join(dir, "credentials.dat"));
  await mkdir(path.join(dir, "credentials.dat")); // exists but cannot be read
  await expect(createStore({ platform: "win32", dir }).load()).rejects.toMatchObject({ code: "STORAGE" });
});

test("a tool that hangs is stopped", async () => {
  const started = Date.now();
  expect(await runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], "", 200)).toEqual({ code: -1, stdout: "" });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(await runProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], "ok")).toEqual({ code: 0, stdout: "ok" });
});
