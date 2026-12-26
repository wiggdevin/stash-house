import { openPlaceProblem } from "@stash/schema";

export const HEALTH_PATH = "/api/health";

/**
 * Whether this is the switch tool's question: GET /api/health with no query, asked on this machine. The Host must be
 * there and be a loopback one, and nothing may show a proxy or another site in between. With sign-in on this is the
 * only request the server answers for a loopback Host without a run's credential.
 */
export function localHealthCheck(req: Request): boolean {
  const { pathname, search } = new URL(req.url);
  return req.method === "GET" && pathname === HEALTH_PATH && search === "" && req.headers.get("host") !== null &&
    openPlaceProblem({}, { headers: req.headers, method: req.method }, "http") === null;
}
