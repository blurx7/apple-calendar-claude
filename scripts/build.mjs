// Builds the plugin for Windows, for Mac and for both: dist/apple-calendar-{windows,mac,plugin}.zip
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { zipSync } from "fflate";

const bun = path.resolve("node_modules/bun/bin/bun.exe"); // the npm package uses this name on every system
const WINDOWS = "server-windows-x64.exe", MAC = "server-darwin-arm64";
const work = "dist/bundle", programs = "dist/programs";
for (const dir of [work, programs]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}
for (const f of readdirSync("dist")) if (/\.(zip|mcpb)$/.test(f)) rmSync(`dist/${f}`);

const { metafile } = await build({
  entryPoints: ["src/index.ts"], bundle: true, platform: "node", target: "node18", format: "cjs", minify: true, outfile: "dist/server.js", metafile: true, logLevel: "error",
});
// No build for Intel Macs: Bun leaves it with a signature that macOS would reject.
for (const [target, file] of [["bun-windows-x64", WINDOWS], ["bun-darwin-arm64", MAC]]) {
  execFileSync(bun, ["build", "--compile", `--target=${target}`, "dist/server.js", "--outfile", `${programs}/${file}`], { stdio: ["ignore", "ignore", "inherit"] });
}

const manifest = JSON.parse(readFileSync("mcpb/manifest.json", "utf8"));
const { mcp_config } = manifest.server;
const only = (platform, entry_point, config) => ({ ...manifest, server: { type: "binary", entry_point, mcp_config: config }, compatibility: { platforms: [platform] } });
const variants = {
  "apple-calendar-windows": { files: [WINDOWS], manifest: only("win32", WINDOWS, { command: mcp_config.command, args: [] }) },
  "apple-calendar-mac": { files: [MAC], manifest: only("darwin", MAC, mcp_config.platform_overrides.darwin) },
  "apple-calendar-plugin": { files: [WINDOWS, MAC], manifest },
};
/** Packs the server for the given systems and returns the bundle. */
function pack(name, { files, manifest }) {
  const dir = `${work}/${name}`, out = `${work}/${name}.mcpb`;
  mkdirSync(dir);
  for (const file of files) cpSync(`${programs}/${file}`, `${dir}/${file}`);
  if (files.includes(MAC)) writeFileSync(`${dir}/launch.sh`, readFileSync("mcpb/launch.sh", "utf8").replace(/\r\n/g, "\n"));
  cpSync("plugin/.claude-plugin/icon.png", `${dir}/icon.png`);
  writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2));
  execFileSync(process.execPath, ["node_modules/@anthropic-ai/mcpb/dist/cli/cli.js", "pack", dir, out], { stdio: ["ignore", "ignore", "inherit"] });
  return readFileSync(out);
}

const packages = new Set(Object.keys(metafile.inputs).flatMap((f) => f.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0] ?? []));
const notices = [...packages].sort().map((dir) => {
  const { name, version, license } = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
  return `${name} ${version}\nLicense: ${license}\nSource: https://www.npmjs.com/package/${name}/v/${version}\n\n${file ? readFileSync(`${dir}/${file}`, "utf8").trim() : ""}`;
});
const bunVersion = JSON.parse(readFileSync("node_modules/bun/package.json", "utf8")).version;
notices.push(`Bun ${bunVersion}\nLicense: MIT, with components under other licenses\nSource and license texts: https://github.com/oven-sh/bun/blob/bun-v${bunVersion}/LICENSE.md`);

const entries = {};
const add = (from, to) => {
  if (statSync(from).isDirectory()) for (const f of readdirSync(from)) add(`${from}/${f}`, to ? `${to}/${f}` : f);
  else entries[to] = readFileSync(from);
};
add("plugin", "");
entries.LICENSE = readFileSync("LICENSE");
entries["THIRD-PARTY-NOTICES.txt"] = Buffer.from(notices.join(`\n\n${"=".repeat(72)}\n\n`) + "\n");
const zips = Object.entries(variants).map(([name, parts]) => {
  const zip = `dist/${name}.zip`;
  writeFileSync(zip, zipSync({ ...entries, "server.mcpb": [pack(name, parts), { level: 0 }] }));
  return zip;
});
rmSync(work, { recursive: true, force: true });
rmSync(programs, { recursive: true, force: true });

execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "test/package.test.ts"], { stdio: "inherit", env: { ...process.env, REQUIRE_PACKAGE: "1" } });
for (const zip of zips) console.log(`${zip}: ${(statSync(zip).size / 1048576).toFixed(0)} MB`);
