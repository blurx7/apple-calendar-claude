import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, test } from "vitest";
import { VERSION } from "../src/update.ts";

const BOTH = "dist/apple-calendar-plugin.zip", WINDOWS = "dist/apple-calendar-windows.zip", MAC = "dist/apple-calendar-mac.zip";
const ZIPS = [BOTH, WINDOWS, MAC];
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

describe.skipIf(!REQUIRED && !ZIPS.every((z) => existsSync(z)))("plugin package", () => {
  const files = (zip: string) => unzipSync(readFileSync(zip));
  const server = (zip: string) => {
    const bundle = unzipSync(files(zip)["server.mcpb"]!);
    return { bundle, names: Object.keys(bundle).sort(), manifest: JSON.parse(strFromU8(bundle["manifest.json"]!)) };
  };

  test.each(ZIPS)("%s has a valid layout", (zip) => {
    expect(Object.keys(files(zip)).sort()).toEqual([
      ".claude-plugin/icon.png", ".claude-plugin/plugin.json", "LICENSE", "README.md", "THIRD-PARTY-NOTICES.txt",
      "commands/add.md", "commands/today.md", "commands/week.md", "server.mcpb", "skills/apple-calendar/SKILL.md",
    ]);
    expect(statSync(zip).size).toBeLessThan((zip === BOTH ? 100 : 55) * 1024 * 1024);
  });

  const WINDOWS_COMMAND = "${__dirname}/server-windows-x64.exe", MAC_COMMAND = { command: "/bin/sh", args: ["${__dirname}/launch.sh"] };

  test("the package for both systems starts the right program", () => {
    const { names, manifest } = server(BOTH);
    expect(names).toEqual(["icon.png", "launch.sh", "manifest.json", "server-darwin-arm64", "server-windows-x64.exe"]);
    expect(manifest.server.type).toBe("binary");
    expect(manifest.server.mcp_config).toMatchObject({ command: WINDOWS_COMMAND, platform_overrides: { darwin: MAC_COMMAND } });
    expect(manifest.compatibility.platforms).toEqual(["win32", "darwin"]);
  });

  test("the Windows package has only the Windows program", () => {
    const { names, manifest } = server(WINDOWS);
    expect(names).toEqual(["icon.png", "manifest.json", "server-windows-x64.exe"]);
    expect(manifest.server).toEqual({ type: "binary", entry_point: "server-windows-x64.exe", mcp_config: { command: WINDOWS_COMMAND, args: [] } });
    expect(manifest.compatibility.platforms).toEqual(["win32"]);
  });

  test("the Mac package has only the Mac program", () => {
    const { names, manifest } = server(MAC);
    expect(names).toEqual(["icon.png", "launch.sh", "manifest.json", "server-darwin-arm64"]);
    expect(manifest.server).toEqual({ type: "binary", entry_point: "server-darwin-arm64", mcp_config: MAC_COMMAND });
    expect(manifest.compatibility.platforms).toEqual(["darwin"]);
  });

  test.each([BOTH, MAC])("%s carries a Mac program with a valid signature", (zip) => {
    const { bundle } = server(zip);
    expect(strFromU8(bundle["launch.sh"]!)).not.toContain("\r");
    expect(brokenPages(Buffer.from(bundle["server-darwin-arm64"]!))).toBe(0);
  });

  test("versions agree", () => {
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    for (const zip of ZIPS) {
      expect(JSON.parse(strFromU8(files(zip)[".claude-plugin/plugin.json"]!)).version).toBe(version);
      expect(server(zip).manifest.version).toBe(version);
    }
    expect(VERSION).toBe(version);
  });

  test("bundled components carry their licenses", () => {
    const notices = strFromU8(files(BOTH)["THIRD-PARTY-NOTICES.txt"]!);
    for (const name of ["ical.js", "luxon", "zod", "timezones-ical-library", "@modelcontextprotocol/sdk", "fast-xml-parser", "Bun"]) expect(notices).toContain(name);
  });
});
