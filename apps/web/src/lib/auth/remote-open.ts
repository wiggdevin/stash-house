import { openPlaceProblem, type RemoteOpen } from "@stash/schema";
import { remoteRouteAllowed } from "./remote-routes";

const SAVER_WORKER = /^\/api\/ext\/(?:boards|me(?:\/revoke)?|pair\/(?:start|poll|cancel)|saves(?:\/(?:recent|[^/]+\/cover))?)(?:\/)?$/;

export function remoteWebProblem(req: Request, remote: RemoteOpen, path = new URL(req.url).pathname, canonical = false): string | null {
  const input = { headers: req.headers, method: req.method };
  const problem = openPlaceProblem(remote, input, "host");
  if (problem || !remote.host || req.headers.get("host") !== remote.host) return problem;
  if (!remoteRouteAllowed(path, req.method, canonical)) return "route is not available remotely";
  if (SAVER_WORKER.test(path)) return null;
  const read = req.method === "GET" || req.method === "HEAD";
  if (read && /^\/makes\/site\/[^/]+\/[^/]+(?:\/|$)/.test(path)) return null;
  const site = req.headers.get("sec-fetch-site");
  if (!/^\/(?:api|media|export)(?:\/|$)/.test(path) && read && req.headers.get("origin") === null &&
      (site === null || site === "none" || site === "same-origin" || req.headers.get("sec-fetch-mode") === "navigate")) return null;
  return openPlaceProblem(remote, input, "http");
}
