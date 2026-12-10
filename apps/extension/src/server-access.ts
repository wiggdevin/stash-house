/**
 * Host access to the paired Stash House server. A loopback server (http on 127.0.0.1 or localhost) is covered by the
 * manifest's required host permissions and needs nothing. An https server (a team address behind an https proxy) needs
 * its own optional host permission, asked from the panel's Pair click (a permission prompt needs the user gesture, so
 * nothing is awaited before the request). Chrome match patterns carry no port here: `https://host/*` covers every port
 * of that host, like the manifest's loopback entries. No chrome.* in this file (node --test); Chrome is injected.
 */
import { checkServer, normalServerUrl } from "./api.ts";
import { HOVER_ORIGINS } from "./hover-logic.ts";

export { BAD_SERVER, SERVER_FORMS } from "./api.ts";

/**
 * The host permission an https server needs (`https://host/*`), or null for a loopback server. Only a checked server
 * address (api.ts checkServer: a literal host name, no wildcard, no IP) becomes a pattern; anything else throws.
 */
export function serverPattern(server: string): string | null {
  const origin = normalServerUrl(server);
  if (!origin) throw new Error(`Not a server address: ${server}`);
  const u = new URL(origin);
  return u.protocol === "https:" ? `https://${u.hostname}/*` : null;
}

/** The pattern, or null for loopback, for nothing, and for anything that is not a checked server address. */
const patternOf = (server: string | null | undefined): string | null => {
  try {
    return server ? serverPattern(server) : null;
  } catch {
    return null;
  }
};

/** The server's host name as the person typed it, for messages. */
export const serverHost = (server: string) => new URL(server).host;

/**
 * True when `url` is on the paired https server itself (the Stash House app's own pages and media), by exact origin:
 * scheme, host and port. The hover exclusion is host-wide (Chrome match patterns carry no port); this check is not.
 * On a loopback pairing nothing is matched here: the media policy refuses loopback files already.
 */
export function onPairedServer(url: string | undefined, server: string | null | undefined): boolean {
  if (!url || !server || !patternOf(server)) return false;
  try {
    return new URL(url).origin === new URL(server).origin;
  } catch {
    return false;
  }
}

export const OWN_PAGE = "This is your Stash House. Open another site to stash from it.";
export const PAIRING_CHANGED = "Not stashed: the pairing changed while stashing.";
export const PAIR_AGAIN = "Saver's stored server address is not valid. Pair again.";
/** Chrome gives the Saver neither the tab's address nor its document's (no icon click on this tab yet). */
export const TAB_UNSEEN = "Saver cannot see this tab yet. Click the Saver icon in the toolbar while this tab is open, then try again.";
export const accessDenied = (server: string) => `Chrome did not allow Saver to reach ${serverHost(server)}. Pairing did not start.`;
export const accessMissing = (server: string) => `Saver has no access to ${serverHost(server)} in Chrome. Allow it to go on.`;
export const accessMissingPending = (server: string) => `Saver has no access to ${serverHost(server)} in Chrome. Allow it again, or Cancel.`;
export const unpairFirst = (server: string) => `This browser is already paired with ${serverHost(server)}. Unpair first.`;
export const releaseFailed = (server: string) => `Chrome did not give back Saver's access to ${serverHost(server)}. Remove it in Chrome's site settings.`;

/**
 * The Pair click: checks the address, asks Chrome for the https server's host permission at once (still inside the
 * click), and only when it is granted sends the pair message. Loopback asks for nothing; a bad address asks nothing.
 */
export function pairClick(raw: string, deps: { request(origins: string[]): Promise<boolean>; pair(server: string): Promise<unknown> }): Promise<unknown> {
  const c = checkServer(raw);
  if ("error" in c) return Promise.reject(new Error(c.error));
  const pattern = serverPattern(c.origin);
  const asked = pattern ? deps.request([pattern]) : Promise.resolve(true);
  return asked.then((ok) => {
    if (!ok) throw new Error(accessDenied(c.origin));
    return deps.pair(c.origin);
  });
}

export interface AccessDeps {
  contains(origins: string[]): Promise<boolean>;
  remove(origins: string[]): Promise<boolean>;
}

/** True when Chrome lets the Saver reach `server`: always for loopback, never for an address that is not checked. */
export async function hasServerAccess(server: string, deps: Pick<AccessDeps, "contains">): Promise<boolean> {
  let pattern: string | null;
  try {
    pattern = serverPattern(server);
  } catch {
    return false;
  }
  return !pattern || (await deps.contains([pattern]).catch(() => false));
}

/** Chrome does not let the Saver reach the server: the worker marks its reply, and the panel reads the status again. */
export class ServerAccessError extends Error {}

/** The worker's check before it calls an https server: the permission must be held (else plain words, no call). */
export async function assertServerAccess(server: string, deps: Pick<AccessDeps, "contains">, why: (server: string) => string = accessDenied): Promise<void> {
  if (!(await hasServerAccess(server, deps))) throw new ServerAccessError(why(server));
}

/** What happened to a server's host permission: given back, kept on purpose, not held (or loopback), or Chrome refused. */
export type Release = "removed" | "kept" | "none" | "failed";

/**
 * Gives back the host permission of a server the Saver no longer uses (unpair; an attempt that failed, was cancelled,
 * closed or expired; a pairing replaced). Compared by pattern: kept while a server in `needed` (the active pairing, the
 * next attempt) uses the same host, or while hover holds every https page (the hover off switch gives all of it back).
 * A failed remove is reported ("failed"), not swallowed.
 */
export async function releaseServer(old: string | null | undefined, needed: string | null | undefined | (string | null | undefined)[], deps: AccessDeps): Promise<Release> {
  const pattern = patternOf(old);
  if (!pattern || !(await deps.contains([pattern]).catch(() => false))) return "none";
  if ((Array.isArray(needed) ? needed : [needed]).some((n) => patternOf(n) === pattern)) return "kept";
  if (await deps.contains(HOVER_ORIGINS).catch(() => true)) return "kept";
  return (await deps.remove([pattern]).catch(() => false)) ? "removed" : "failed";
}

/** A message, with the failed release named when Chrome would not give the grant back. */
export const withRelease = (message: string, released: Release, server: string) => (released === "failed" ? `${message} ${releaseFailed(server)}` : message);
