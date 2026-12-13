// Builds dist/apple-calendar-plugin.zip, one file for Windows and Mac
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { zipSync } from "fflate";

const bun = path.resolve("node_modules/bun/bin/bun.exe"); // the npm package uses this name on every system
const WINDOWS = "server-windows-x64.exe", MAC = "server-darwin-arm64";
// Otherwise the program would read .env and run code named in bunfig.toml from whatever folder it is started in.
const ISOLATED = ["dotenv", "bunfig", "tsconfig", "package-json"].map((f) => `--no-compile-autoload-${f}`);
const work = "dist/bundle", bundle = "dist/server.mcpb", zip = "dist/apple-calendar-plugin.zip";
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
for (const f of readdirSync("dist")) if (/\.(zip|mcpb)$/.test(f)) rmSync(`dist/${f}`);

const { metafile } = await build({
  entryPoints: ["src/index.ts"], bundle: true, platform: "node", target: "node18", format: "cjs", minify: true, outfile: "dist/server.js", metafile: true, logLevel: "error",
});
// No build for Intel Macs: Bun leaves it with a signature that macOS would reject.
for (const [target, file] of [["bun-windows-x64", WINDOWS], ["bun-darwin-arm64", MAC]]) {
  execFileSync(bun, ["build", "--compile", ...ISOLATED, `--target=${target}`, "dist/server.js", "--outfile", `${work}/${file}`], { stdio: ["ignore", "ignore", "inherit"] });
}
cpSync("mcpb/manifest.json", `${work}/manifest.json`);
cpSync("plugin/.claude-plugin/icon.png", `${work}/icon.png`);
writeFileSync(`${work}/launch.sh`, readFileSync("mcpb/launch.sh", "utf8").replace(/\r\n/g, "\n"));
execFileSync(process.execPath, ["node_modules/@anthropic-ai/mcpb/dist/cli/cli.js", "pack", work, bundle], { stdio: ["ignore", "ignore", "inherit"] });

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
entries["server.mcpb"] = [readFileSync(bundle), { level: 0 }];
writeFileSync(zip, zipSync(entries));
rmSync(work, { recursive: true, force: true });
rmSync(bundle);

execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "test/package.test.ts"], { stdio: "inherit", env: { ...process.env, REQUIRE_PACKAGE: "1" } });
console.log(`${zip}: ${(statSync(zip).size / 1048576).toFixed(0)} MB`);
