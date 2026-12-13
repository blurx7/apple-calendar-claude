import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { FakeCalDav } from "./fake-caldav.ts";

const bun = path.resolve("node_modules/bun/bin/bun.exe"); // the npm package uses this name on every system

test("connecting, storing, editing and deleting work under Bun", async () => {
  const fake = new FakeCalDav();
  const dir = await mkdtemp(path.join(tmpdir(), "cal-bun-"));
  let dropped = 0;
  fake.intercept = (r, res) => r.method === "PUT" && r.body.includes("SUMMARY:drop") && (dropped++, res.destroy(), true);
  const baseUrl = await fake.start();
  fake.addCalendar("home", { name: "Home", isDefault: true });
  const child = spawn(bun, ["test/bun-client.ts", baseUrl, dir, fake.password], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const exit = new Promise<number | null>((r) => child.on("exit", r));
  await expect.poll(() => out + err, { timeout: 10_000 }).toContain("token=");
  const url = new URL(out.trim());

  const foreignHost = await new Promise((r) => http.get(url, { headers: { Host: "evil.example" } }, (res) => { res.resume(); r(res.statusCode); }));
  expect(foreignHost).toBe(403);
  const submit = (origin: string) => fetch(new URL("/connect", url), {
    method: "POST", headers: { Origin: origin },
    body: new URLSearchParams({ token: url.searchParams.get("token")!, appleId: "me@example.com", password: fake.password }),
  });
  expect((await submit("https://evil.example")).status).toBe(403);
  const done = await submit(url.origin);
  expect(done.status).toBe(200);
  expect(done.headers.get("content-security-policy")).toContain("default-src 'none'");

  expect(await exit, err).toBe(0);
  await expect(fetch(url)).rejects.toThrow();
  expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({
    bun: expect.any(String), savedPasswordMatches: true, before: 0, titles: ["Из Bun", "Изменено", "Из Bun"], stale: "CONFLICT", after: 0,
    foreignHost: "NETWORK", wrongPassword: "AUTH", lostCreate: "WRITE_UNKNOWN", cleared: true,
  });
  expect(dropped, "Bun must not resend a write by itself").toBe(1);
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});
