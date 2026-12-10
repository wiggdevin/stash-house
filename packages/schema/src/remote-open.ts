/** Server-only settings and the network-place policy shared by the HTTP and sync boundaries. */
export type RemoteOpen = { origin?: string; host?: string; syncHost?: string };
type Settings = Record<string, string | undefined>;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export function isLoopbackHost(hostname: string | null): boolean {
  return hostname !== null && LOOPBACK.has(hostname);
}

function hostname(value: string, origin: boolean): string | null {
  if (value.includes("@")) return null;
  try { return new URL(origin ? value : "http://" + value).hostname.toLowerCase(); }
  catch { return null; }
}
function hostPort(value: string, origin: boolean): string | null {
  if (value.includes("@")) return null;
  try {
    const url = new URL(origin ? value : "http://" + value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return (url.hostname + ":" + (url.port || (url.protocol === "https:" ? "443" : "80"))).toLowerCase();
  } catch { return null; }
}
export function loopbackHostHeader(host: string | null | undefined): boolean {
  return host == null || isLoopbackHost(hostname(host, false));
}

function exactRemoteUrl(raw: string, setting: string): URL {
  const invalid = () => new Error(setting + " must be a canonical non-loopback HTTPS " +
    (setting.endsWith("_HOST") ? "host[:port]" : "origin (no path, wildcard or credentials)"));
  let url: URL;
  try { url = new URL(raw); }
  catch { throw invalid(); }
  const name = url.hostname;
  // Reject URL parser normalization, wildcard, unspecified/loopback names and IPv4 loopback aliases.
  if (raw !== url.origin || url.protocol !== "https:" || !name ||
      !name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || url.port === "0" ||
      name === "localhost" || name.endsWith(".localhost") || name.startsWith("127.") || name === "0.0.0.0") {
    throw invalid();
  }
  return url;
}

export function readRemoteOpen(mode: string | undefined, settings: Settings): RemoteOpen {
  const origin = settings.STASH_OPEN_REMOTE_ORIGIN, syncHost = settings.STASH_OPEN_REMOTE_SYNC_HOST;
  if (origin === undefined && syncHost === undefined) return {};
  if (mode !== "open") throw new Error("STASH_OPEN_REMOTE_ORIGIN and STASH_OPEN_REMOTE_SYNC_HOST require STASH_AUTH_MODE=open");
  const web = origin === undefined ? undefined : exactRemoteUrl(origin, "STASH_OPEN_REMOTE_ORIGIN");
  const sync = syncHost === undefined ? undefined : exactRemoteUrl("https://" + syncHost, "STASH_OPEN_REMOTE_SYNC_HOST");
  return { origin: web?.origin, host: web?.host, syncHost: sync?.host };
}

type Place = "host" | "http" | "grant" | "browser-ws" | "internal-ws";
type PlaceInput = { headers: Headers; method?: string; allowedOrigins?: string[] };

const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Forwarding evidence can only reduce authority. Next fills matching local forwarding headers
 * on direct HTTP requests; a proxy's HTTPS, exterior client, different forwarded host or identity
 * headers must never be interpreted as a private caller. */
function proxied(headers: Headers): boolean {
  const proto = headers.get("x-forwarded-proto"), from = headers.get("x-forwarded-for");
  const forwardedHost = headers.get("x-forwarded-host");
  return (proto !== null && proto !== "http") ||
    (from !== null && !LOCAL_ADDRESSES.has(from)) ||
    (forwardedHost !== null && (forwardedHost !== headers.get("host") || !loopbackHostHeader(forwardedHost))) ||
    [...headers.keys()].some(name => name.startsWith("tailscale-"));
}

export function allowedWsOrigin(origin: string | null | undefined, allowed: string[]): boolean {
  if (origin == null || origin === "") return true;
  if (origin.includes("@")) return false;
  try {
    const url = new URL(origin);
    return allowed.includes((url.protocol + "//" + url.host).toLowerCase());
  } catch { return false; }
}

/**
 * Null means admitted. HTTP reads normally omit Origin; same-origin fetch metadata corroborates those API reads.
 * Host-only callers (page navigation, Saver worker) have separate, purpose-specific checks.
 * Private HTTP callers must have no contradictory proxy evidence; a Host-less request with a
 * framework-filled forwarded Host is refused. Direct loopback callers without proxy evidence still pass.
 */
export function openPlaceProblem(remote: RemoteOpen, req: PlaceInput, place: Place): string | null {
  const {headers, method, allowedOrigins = []} = req;
  const host = headers.get("host"), origin = headers.get("origin"), site = headers.get("sec-fetch-site");
  const ws = place === "browser-ws" || place === "internal-ws";
  if (ws && !host) return "host is required";
  const remoteHost = host !== null && host === (ws ? remote.syncHost : remote.host);
  if (proxied(headers) && !remoteHost) return "proxied request requires configured remote host";
  if (remoteHost) {
    if (place === "internal-ws") return "internal peers require loopback";
    if (place === "host") return null;
    if (place === "browser-ws") return remote.origin && origin === remote.origin ? null : "cross-origin request";
    if (site != null && site !== "same-origin" && site !== "none") return "cross-site request";
    if (origin === remote.origin && remote.origin) return null;
    if (place === "http" && origin == null && (method === "GET" || method === "HEAD") && site === "same-origin") return null;
    return "cross-origin request";
  }
  if (!loopbackHostHeader(host)) return "host is not loopback";
  if (place === "host") return null;
  if (ws) {
    if (remote.origin && origin === remote.origin) return "remote browser requires configured sync host";
    if (place === "internal-ws" && origin != null) return "internal peers require loopback without Origin";
    return allowedWsOrigin(origin, allowedOrigins) ? null : "cross-origin request";
  }
  if (place === "grant") return host && origin === "http://" + host ? null : "cross-origin request";
  if (origin != null) {
    if (!isLoopbackHost(hostname(origin, true))) return "cross-site request";
    const from = hostPort(origin, true), own = host !== null ? hostPort(host, false) : null;
    if (from === null || (own !== null && from !== own)) return "cross-origin request";
  }
  if (site != null && site !== "same-origin" && site !== "none") return "cross-site request";
  return null;
}
