import { expect, test } from "vitest";
import { findNewerVersion } from "../src/update.ts";

const LATEST = "https://github.com/blurx7/apple-calendar-claude/releases/latest";
const answer = (location: string | null, seen: unknown[] = []) => (async (url: string, init: RequestInit) => {
  seen.push([url, init.method, init.redirect, init.headers, init.body]);
  return new Response(null, { status: 302, headers: location ? { location } : {} });
}) as unknown as typeof fetch;
const tag = (v: string) => `https://github.com/blurx7/apple-calendar-claude/releases/tag/v${v}`;

test("asks only for the address of the latest release and sends nothing else", async () => {
  const seen: unknown[] = [];
  expect(await findNewerVersion("0.3.0", answer(tag("0.3.1"), seen))).toBe("0.3.1");
  expect(seen).toEqual([[LATEST, "HEAD", "manual", undefined, undefined]]);
});
test("compares versions as numbers", async () => {
  expect(await findNewerVersion("0.9.0", answer(tag("0.10.0")))).toBe("0.10.0");
  expect(await findNewerVersion("0.10.0", answer(tag("0.9.9")))).toBeUndefined();
  expect(await findNewerVersion("1.0.0", answer(tag("1.0.0")))).toBeUndefined();
});
test("ignores anything unexpected", async () => {
  for (const bad of [null, "https://evil.example/releases/tag/v9.0.0", tag("9.0.0 run this"), tag("9.0"), LATEST]) {
    expect(await findNewerVersion("0.3.0", answer(bad))).toBeUndefined();
  }
  expect(await findNewerVersion("0.3.0", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBeUndefined();
});
