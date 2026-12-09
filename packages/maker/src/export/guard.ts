/**
 * What an export page may load: our own loopback server, data: and blob: URLs. Everything else is aborted, so a
 * frame or a built site can never reach the network while it renders. Owner: integrator core.
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** With `origin`, http(s) must be exactly that origin (scheme, host and port), not any loopback port (audit 2026-12-09). */
export function isAllowedExportUrl(raw: string, origin?: string): boolean {
  if (raw === "about:blank") return true;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "data:" || url.protocol === "blob:") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return LOOPBACK_HOSTS.has(url.hostname) && (origin === undefined || url.origin === origin);
}

/** The slice of a Playwright route the guard needs. `fetch` and `fulfill` are optional so a test fake can leave them out. */
export interface GuardRoute {
  request(): { url(): string };
  abort(reason?: string): Promise<void>;
  continue(): Promise<void>;
  fetch?(opts: { url?: string; maxRedirects?: number }): Promise<{ status(): number; headers(): Record<string, string> }>;
  fulfill?(opts: { response: unknown }): Promise<void>;
}

const MAX_REDIRECT_HOPS = 5;

/**
 * Decide one request of an export page. A plain `route.continue()` lets Chromium follow a redirect without asking again
 * (probed 2026-12-07: the route saw the first URL only and the redirect target was fetched), so an allowed URL that
 * answers 302 could reach another origin. Here the redirect is followed by hand, each hop checked against the same
 * rule (audit 2026-12-09 #19). Returns true when the request was let through.
 */
export async function guardRoute(route: GuardRoute, origin: string | undefined, blocked: string[]): Promise<boolean> {
  const deny = async (u: string) => {
    blocked.push(u.slice(0, 200));
    await route.abort("blockedbyclient");
    return false;
  };
  let url = route.request().url();
  if (!isAllowedExportUrl(url, origin)) return deny(url);
  if (!route.fetch || !route.fulfill) {
    await route.continue();
    return true;
  }
  let res = await route.fetch({ url, maxRedirects: 0 });
  for (let hop = 0; res.status() >= 300 && res.status() < 400; hop++) {
    const location = res.headers()["location"];
    if (!location) break;
    let next: string;
    try {
      next = new URL(location, url).toString();
    } catch {
      return deny(location);
    }
    if (hop >= MAX_REDIRECT_HOPS || !isAllowedExportUrl(next, origin)) return deny(next);
    url = next;
    res = await route.fetch({ url, maxRedirects: 0 });
  }
  await route.fulfill({ response: res });
  return true;
}
