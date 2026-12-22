import { spawn } from "node:child_process";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

// The program refuses to start elsewhere.
test.runIf(process.platform === "win32")("the built server writes only JSON-RPC to stdout and exits with its client", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cal-proc-"));
  const outfile = path.join(dir, "server.cjs");
  await build({ entryPoints: ["src/index.ts"], bundle: true, platform: "node", target: "node18", format: "cjs", outfile, logLevel: "error" });
  const child = spawn(process.execPath, [outfile], { stdio: "pipe" });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  await expect.poll(() => out.split("\n").filter(Boolean).length, { timeout: 10_000 }).toBe(2);
  for (const line of out.split("\n").filter(Boolean)) expect(JSON.parse(line).jsonrpc).toBe("2.0");
  const exited = new Promise((r) => child.on("exit", r));
  child.stdin.end();
  expect(await exited).toBe(0);
  await rm(dir, { recursive: true, force: true });
});
