import { isLoopbackHost, readRemoteOpen, type RemoteOpen } from "@stash/schema";
import type { RuntimeCanvasSyncPolicy } from "@/canvas/sync-address";

export type GoogleAuthConfig = {
  mode: "google";
  origin: string;
  clientId: string;
  clientSecret: string;
  ownerEmail: string;
  webPort: string;
  syncUrl: string;
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  jwksUrl: string;
};
export type AuthConfig = { mode: "open"; remote?: RemoteOpen } | GoogleAuthConfig;

const openWebPort = () => process.env.STASH_WEB_PORT ?? "5340";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required");
  return value;
}

function configuredUrl(name: string, fallback?: string): URL {
  let url: URL;
  try { url = new URL(process.env[name] ?? fallback ?? required(name)); }
  catch { throw new Error(name + " must be a valid URL"); }
  if (url.username || url.password || url.hash || url.search ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error(name + " must use HTTPS (or a loopback HTTP issuer)");
  }
  return url;
}

/** Called by next.config at startup, and on the server for each auth boundary; no default-open. */
export function readAuthConfig(): AuthConfig {
  const mode = process.env.STASH_AUTH_MODE;
  const remote = readRemoteOpen(mode, process.env);
  if (mode === "open") {
    if (process.env.STASH_PUBLIC_ORIGIN !== undefined) throw new Error("STASH_PUBLIC_ORIGIN is incompatible with open auth");
    if (remote.origin || remote.syncHost) {
      if (!/^[1-9][0-9]{0,4}$/.test(openWebPort()) || Number(openWebPort()) > 65535) throw new Error("STASH_WEB_PORT must be a canonical port");
      return { mode, remote };
    }
    return { mode };
  }
  if (mode !== "google") throw new Error("STASH_AUTH_MODE must be google or open");
  const webPort = required("STASH_WEB_PORT");
  if (!/^[1-9][0-9]{0,4}$/.test(webPort) || Number(webPort)>65535) throw new Error("STASH_WEB_PORT must be a canonical port");
  const privateSync = required("STASH_SYNC_URL");
  const port = /^ws:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(privateSync)?.[1];
  if (!port || Number(port)>65535) throw new Error("STASH_SYNC_URL must be an explicit loopback WebSocket address");
  const syncUrl = required("NEXT_PUBLIC_STASH_SYNC_URL");
  let sync: URL;
  try { sync = new URL(syncUrl); }
  catch { throw new Error("NEXT_PUBLIC_STASH_SYNC_URL must be a valid WebSocket URL"); }
  if (sync.username || sync.password || sync.hash ||
    (sync.protocol !== "wss:" && !(sync.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(sync.hostname)))) {
    throw new Error("NEXT_PUBLIC_STASH_SYNC_URL must use WSS (or loopback WS)");
  }
  const origin = configuredUrl("STASH_PUBLIC_ORIGIN");
  if (origin.protocol !== "https:" || origin.pathname !== "/") throw new Error("STASH_PUBLIC_ORIGIN must be an HTTPS origin");
  const issuer = process.env.STASH_GOOGLE_ISSUER ?? "https://accounts.google.com";
  configuredUrl("STASH_GOOGLE_ISSUER", issuer);
  const ownerEmail = required("STASH_OWNER_EMAIL").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(ownerEmail)) throw new Error("STASH_OWNER_EMAIL must be an email");
  return {
    mode, origin: origin.origin, ownerEmail, webPort, syncUrl: privateSync,
    clientId: required("STASH_GOOGLE_CLIENT_ID"), clientSecret: required("STASH_GOOGLE_CLIENT_SECRET"),
    issuer,
    authorizeUrl: configuredUrl("STASH_GOOGLE_AUTHORIZE_URL", "https://accounts.google.com/o/oauth2/v2/auth").href,
    tokenUrl: configuredUrl("STASH_GOOGLE_TOKEN_URL", "https://oauth2.googleapis.com/token").href,
    jwksUrl: configuredUrl("STASH_GOOGLE_JWKS_URL", "https://www.googleapis.com/oauth2/v3/certs").href,
  };
}

export function publicHostAllowed(req: Request, cfg: GoogleAuthConfig): boolean {
  const host = req.headers.get("host")?.toLowerCase();
  const expected = new URL(cfg.origin);
  return host === expected.host || (!expected.port && host === expected.hostname + ":443");
}

/** Browser-facing requests never select the internal callback or renderer address. */
export function privateRequestOrigin(req: Request): string {
  const cfg = readAuthConfig();
  if (cfg.mode === "google") return "http://127.0.0.1:" + cfg.webPort;
  if (cfg.remote?.host && req.headers.get("host") === cfg.remote.host) {
    return "http://127.0.0.1:" + openWebPort();
  }
  return new URL(req.url).origin;
}

/** Server-generated per-document policy. Never expose a remote address in the legacy unset/Google path. */
export function runtimeCanvasSyncPolicy(cfg = readAuthConfig()): RuntimeCanvasSyncPolicy | undefined {
  if (cfg.mode !== "open" || !cfg.remote) return undefined;
  const localOrigins = new Set(["127.0.0.1", "localhost", "[::1]"].map(host =>
    new URL("http://" + host + ":" + openWebPort()).origin));
  // An explicitly allowed loopback page origin may be an owner tunnel with a different local port.
  for (const value of (process.env.STASH_SYNC_ORIGINS ?? "").split(",")) {
    const origin = value.trim().replace(/\/+$/, "").toLowerCase();
    try {
      const url = new URL(origin);
      if (url.origin === origin && url.protocol === "http:" && isLoopbackHost(url.hostname)) localOrigins.add(origin);
    } catch { /* not a loopback page origin */ }
  }
  return { localOrigins: [...localOrigins], remoteOrigin: cfg.remote.origin, remoteSyncHost: cfg.remote.syncHost };
}
