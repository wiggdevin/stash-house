/**
 * Usage telemetry (PostHog) switch. Server only: both values are read from the environment at request time, so one
 * build serves with telemetry on or off. Off unless BOTH are set. No NEXT_PUBLIC variable on purpose.
 *
 * - STASH_POSTHOG_HOST: upstream base URL (http or https, origin only). The browser never sees it: it talks to the
 *   app's own /ingest route, which forwards here.
 * - STASH_POSTHOG_KEY: the public project token handed to posthog-js.
 */
export type TelemetryConfig = { readonly upstream: URL; readonly key: string };

const KEY = /^[A-Za-z0-9_-]{8,200}$/;
let cached: { host: string; key: string; value: TelemetryConfig } | undefined;

/** The config, or null when telemetry is off. Throws on a malformed value (a typo must not silently disable it). */
export function readTelemetryConfig(env: Record<string, string | undefined> = process.env): TelemetryConfig | null {
  const host = env.STASH_POSTHOG_HOST?.trim(), key = env.STASH_POSTHOG_KEY?.trim();
  if (!host || !key) return null;
  if (cached && cached.host === host && cached.key === key) return cached.value;
  let url: URL;
  try { url = new URL(host); } catch { throw new Error("STASH_POSTHOG_HOST must be a valid URL"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash ||
    url.pathname !== "/") throw new Error("STASH_POSTHOG_HOST must be an http(s) origin with no path, credentials or query");
  if (!KEY.test(key)) throw new Error("STASH_POSTHOG_KEY must be a project token");
  const value = { upstream: new URL(url.origin), key };
  cached = { host, key, value };
  return value;
}
