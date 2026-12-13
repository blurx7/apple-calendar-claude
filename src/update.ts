export const VERSION = "0.3.0";
export const HOME_PAGE = "https://github.com/blurx7/apple-calendar-claude";

const numbers = (version: string) => version.split(".").map(Number);

/** Reads the number of the latest release from the address GitHub redirects to. Sends nothing about the person or the calendar. */
export async function findNewerVersion(current: string, request: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const response = await request(`${HOME_PAGE}/releases/latest`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
    const location = response.headers.get("location") ?? "", prefix = `${HOME_PAGE}/releases/tag/v`;
    const latest = location.startsWith(prefix) ? location.slice(prefix.length) : "";
    if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(latest)) return undefined;
    const [a, b] = [numbers(latest), numbers(current)];
    const at = a.findIndex((n, i) => n !== b[i]);
    return at >= 0 && a[at]! > b[at]! ? latest : undefined;
  } catch {
    return undefined; // offline or blocked: not worth mentioning
  }
}
