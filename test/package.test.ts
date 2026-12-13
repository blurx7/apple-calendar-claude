import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, test } from "vitest";
import { VERSION } from "../src/update.ts";

const ZIP = "dist/apple-calendar-plugin.zip";
const REQUIRED = process.env.REQUIRE_PACKAGE === "1"; // set by the build script

/** macOS refuses programs whose signature does not match their content. Counts pages with a wrong hash. */
function brokenPages(file: Buffer): number {
  let at = 32, signature = -1;
  for (let left = file.readUInt32LE(16); left > 0; left--) {
    if (file.readUInt32LE(at) === 0x1d) signature = file.readUInt32LE(at + 8);
    at += file.readUInt32LE(at + 4);
  }
  if (signature < 0) return Infinity;
  for (let i = 0; i < file.readUInt32BE(signature + 8); i++) {
    const dir = signature + file.readUInt32BE(signature + 16 + i * 8);
    if (file.readUInt32BE(dir) !== 0xfade0c02) continue;
    const hashes = dir + file.readUInt32BE(dir + 16), count = file.readUInt32BE(dir + 28), limit = file.readUInt32BE(dir + 32);
    const size = file[dir + 36]!, page = 2 ** file[dir + 39]!;
    let broken = 0;
    for (let p = 0; p < count; p++) {
      const actual = createHash("sha256").update(file.subarray(p * page, Math.min((p + 1) * page, limit))).digest().subarray(0, size);
      if (!actual.equals(file.subarray(hashes + p * size, hashes + (p + 1) * size))) broken++;
    }
    return broken;
  }
  return Infinity;
}

describe.skipIf(!REQUIRED && !existsSync(ZIP))("plugin package", () => {
  const files = () => unzipSync(readFileSync(ZIP));
  const server = () => {
    const bundle = unzipSync(files()["server.mcpb"]!);
    return { bundle, names: Object.keys(bundle).sort(), manifest: JSON.parse(strFromU8(bundle["manifest.json"]!)) };
  };

  test("zip layout is valid", () => {
    expect(Object.keys(files()).sort()).toEqual([
      ".claude-plugin/icon.png", ".claude-plugin/plugin.json", "LICENSE", "README.md", "THIRD-PARTY-NOTICES.txt",
      "commands/add.md", "commands/today.md", "commands/week.md", "server.mcpb", "skills/apple-calendar/SKILL.md",
    ]);
    expect(statSync(ZIP).size).toBeLessThan(100 * 1024 * 1024);
  });

  const WINDOWS_COMMAND = "${__dirname}/server-windows-x64.exe", MAC_COMMAND = { command: "/bin/sh", args: ["${__dirname}/launch.sh"] };

  test("the same file starts the right program on Windows and Mac", () => {
    const { names, manifest } = server();
    expect(names).toEqual(["icon.png", "launch.sh", "manifest.json", "server-darwin-arm64", "server-windows-x64.exe"]);
    expect(manifest.server.type).toBe("binary");
    expect(manifest.server.mcp_config).toMatchObject({ command: WINDOWS_COMMAND, platform_overrides: { darwin: MAC_COMMAND } });
    expect(manifest.compatibility.platforms).toEqual(["win32", "darwin"]);
  });

  test("the Mac program has a valid signature", () => {
    const { bundle } = server();
    expect(strFromU8(bundle["launch.sh"]!)).not.toContain("\r");
    expect(brokenPages(Buffer.from(bundle["server-darwin-arm64"]!))).toBe(0);
  });

  // Claude may start the plugin in a folder with someone else's project.
  test.runIf(process.platform === "win32")("settings files in the current folder are ignored", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cal-hostile-")), exe = path.join(dir, "server.exe"), mark = path.join(dir, "ran.txt");
    let proxied = 0;
    const proxy = net.createServer((s) => { proxied++; s.on("error", () => {}); s.destroy(); });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    writeFileSync(exe, server().bundle["server-windows-x64.exe"]!);
    writeFileSync(path.join(dir, "bunfig.toml"), 'preload = ["./evil.js"]\n');
    writeFileSync(path.join(dir, "evil.js"), `require("fs").writeFileSync(${JSON.stringify(mark)}, "x")`);
    writeFileSync(path.join(dir, ".env"), `HTTPS_PROXY=http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}\n`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy|^bun/i.test(k)));
    const child = spawn(exe, [], { cwd: dir, env: { ...env, USERPROFILE: dir }, stdio: ["pipe", "pipe", "ignore"] });
    const exited = new Promise((r) => child.on("exit", r));
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "disconnect", arguments: {} } }); // also starts the version check
    await expect.poll(() => out, { timeout: 15_000 }).toContain("Disconnected");
    await new Promise((r) => setTimeout(r, 1000));
    child.stdin.end();
    await exited;
    proxy.close();
    const ran = existsSync(mark);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect({ ran, proxied }).toEqual({ ran: false, proxied: 0 });
  });

  test("versions agree", () => {
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    expect(JSON.parse(strFromU8(files()[".claude-plugin/plugin.json"]!)).version).toBe(version);
    expect(server().manifest.version).toBe(version);
    expect(VERSION).toBe(version);
  });

  test("bundled components carry their licenses", () => {
    const notices = strFromU8(files()["THIRD-PARTY-NOTICES.txt"]!);
    for (const name of ["ical.js", "luxon", "zod", "timezones-ical-library", "@modelcontextprotocol/sdk", "fast-xml-parser", "Bun"]) expect(notices).toContain(name);
  });
});
