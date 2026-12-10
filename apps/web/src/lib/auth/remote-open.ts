import { openPlaceProblem, type RemoteOpen } from "@stash/schema";
import { remoteRouteAllowed } from "./remote-routes";

/** These are extension-worker endpoints, not the browser's approval/list/revoke endpoints. */
function saverWorker(path: string): boolean {
  return /^\/api\/ext\/(?:boards|me(?:\/revoke)?|pair\/(?:start|poll|cancel)|saves(?:\/(?:recent|[^/]+\/cover))?)(?:\/)?$/.test(path);
}

/** Page navigations may omit Origin. Same-origin requests to API/media and other data routes may not
 * omit it except for normal same-origin GET/HEAD fetches, where browsers do not send Origin.
 * Saver worker routes independently verify the extension Origin, Fetch Metadata, cookies and bearer. */
export function remoteWebProblem(req: Request, remote: RemoteOpen, path = new URL(req.url).pathname, canonical = false): string | null {
  const host = req.headers.get("host");
  const input = {headers:req.headers,method:req.method};
  const origin = req.headers.get("origin"), site = req.headers.get("sec-fetch-site");
  const problem = openPlaceProblem(remote,input,"host");
  if (problem || !remote.host || host !== remote.host) return problem;
  if (!remoteRouteAllowed(path,req.method,canonical)) return "route is not available remotely";
  if (saverWorker(path)) return null;
  const data = /^\/(?:api|media|export)(?:\/|$)/.test(path);
  const read = req.method === "GET" || req.method === "HEAD";
  // Sandboxed site previews intentionally have an opaque origin. Only their revision reads
  // keep the existing host-only check; preview-serve owns file containment, CORS and CSP.
  if (read && /^\/makes\/site\/[^/]+\/[^/]+(?:\/|$)/.test(path)) return null;
  if (!data && read && origin === null &&
      (site === null || site === "none" || site === "same-origin" || req.headers.get("sec-fetch-mode") === "navigate")) return null;
  return openPlaceProblem(remote,input,"http");
}
