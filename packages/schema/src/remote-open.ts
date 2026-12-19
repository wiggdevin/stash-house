export type RemoteOpen = { origin?: string; host?: string; syncHost?: string };
type Settings = Record<string, string | undefined>;
type Place = "host" | "http" | "grant" | "browser-ws" | "internal-ws";
type PlaceInput = { headers: Headers; method?: string; allowedOrigins?: string[] };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export const isLoopbackHost = (hostname: string | null): boolean => hostname !== null && LOOPBACK.has(hostname);

function parseUrl(value: string, origin: boolean): URL | null {
  if (value.includes("@")) return null;
  try { return new URL(origin ? value : "http://" + value); } catch { return null; }
}
const hostname = (value: string, origin: boolean): string | null => parseUrl(value, origin)?.hostname.toLowerCase() ?? null;
function hostPort(value: string, origin: boolean): string | null {
  const url = parseUrl(value, origin);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
  return (url.hostname + ":" + (url.port || (url.protocol === "https:" ? "443" : "80"))).toLowerCase();
}
export const loopbackHostHeader = (host: string | null | undefined): boolean => host == null || isLoopbackHost(hostname(host, false));

function exactRemoteUrl(raw: string, setting: string): URL {
  const invalid = () => new Error(setting + " must be a canonical non-loopback HTTPS " + (setting.endsWith("_HOST") ? "host[:port]" : "origin (no path, wildcard or credentials)"));
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  const name = url.hostname;
  if (raw !== url.origin || url.protocol !== "https:" || !name ||
      !name.split(".").every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) || url.port === "0" ||
      name === "localhost" || name.endsWith(".localhost") || name.startsWith("127.") || name === "0.0.0.0") throw invalid();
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

function proxied(headers: Headers): boolean {
  const proto = headers.get("x-forwarded-proto"), from = headers.get("x-forwarded-for"), fwdHost = headers.get("x-forwarded-host");
  return (proto !== null && proto !== "http") || (from !== null && !LOCAL_ADDRESSES.has(from)) ||
    (fwdHost !== null && (fwdHost !== headers.get("host") || !loopbackHostHeader(fwdHost))) ||
    [...headers.keys()].some((name) => name.startsWith("tailscale-"));
}

export function allowedWsOrigin(origin: string | null | undefined, allowed: string[]): boolean {
  if (origin == null || origin === "") return true;
  const url = parseUrl(origin, true);
  return url !== null && allowed.includes((url.protocol + "//" + url.host).toLowerCase());
}

export function openPlaceProblem(remote: RemoteOpen, req: PlaceInput, place: Place): string | null {
  const { headers, method, allowedOrigins = [] } = req;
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
