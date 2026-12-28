import { openPlaceProblem } from "@stash/schema";

export const HEALTH_PATH = "/api/health";

/** Refused whatever they say. Next answers the first two itself, before any route is asked. The third names a proxy. */
const NEVER_SENT = ["rsc", "x-middleware-prefetch", "forwarded"];

/**
 * Whether this is the switch tool's question: GET /api/health with no query, asked on this machine. With sign-in on
 * this is the only request the proxy lets through for a loopback Host without a run's credential. The headers it refuses:
 * - Host: missing, or not 127.0.0.1, localhost or [::1]
 * - rsc, x-middleware-prefetch, forwarded: present at all
 * - x-forwarded-proto: not http. x-forwarded-for: not 127.0.0.1, ::1 or ::ffff:127.0.0.1. x-forwarded-host: not the same as Host
 * - tailscale-*: present at all
 * - origin: not the host and port in Host. sec-fetch-site: not same-origin or none
 */
export function localHealthCheck(req: Request): boolean {
  const { pathname, search } = new URL(req.url);
  return req.method === "GET" && pathname === HEALTH_PATH && search === "" && req.headers.get("host") !== null &&
    !NEVER_SENT.some((name) => req.headers.has(name)) && openPlaceProblem({}, { headers: req.headers, method: req.method }, "http") === null;
}
