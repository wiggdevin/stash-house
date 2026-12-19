import { checkServer, normalServerUrl } from "./api.ts";
import { HOVER_ORIGINS } from "./hover-logic.ts";

export { BAD_SERVER, SERVER_FORMS } from "./api.ts";

export function serverPattern(server: string): string | null {
  const origin = normalServerUrl(server);
  if (!origin) throw new Error(`Not a server address: ${server}`);
  const u = new URL(origin);
  return u.protocol === "https:" ? `https://${u.hostname}/*` : null;
}

const patternOf = (server: string | null | undefined): string | null => {
  try { return server ? serverPattern(server) : null; } catch { return null; }
};

export const serverHost = (server: string) => new URL(server).host;

export function onPairedServer(url: string | undefined, server: string | null | undefined): boolean {
  if (!url || !server || !patternOf(server)) return false;
  try { return new URL(url).origin === new URL(server).origin; } catch { return false; }
}

export const OWN_PAGE = "This is your Stash House. Open another site to stash from it.";
export const PAIRING_CHANGED = "Not stashed: the pairing changed while stashing.";
export const PAIR_AGAIN = "Saver's stored server address is not valid. Pair again.";
export const TAB_UNSEEN = "Saver cannot see this tab yet. Click the Saver icon in the toolbar while this tab is open, then try again.";
const accessDenied = (server: string) => `Chrome did not allow Saver to reach ${serverHost(server)}. Pairing did not start.`;
export const accessMissing = (server: string) => `Saver has no access to ${serverHost(server)} in Chrome. Allow it to go on.`;
export const accessMissingPending = (server: string) => `Saver has no access to ${serverHost(server)} in Chrome. Allow it again, or Cancel.`;
export const unpairFirst = (server: string) => `This browser is already paired with ${serverHost(server)}. Unpair first.`;
export const releaseFailed = (server: string) => `Chrome did not give back Saver's access to ${serverHost(server)}. Remove it in Chrome's site settings.`;

export function pairClick(raw: string, deps: { request(origins: string[]): Promise<boolean>; pair(server: string): Promise<unknown> }): Promise<unknown> {
  const c = checkServer(raw);
  if ("error" in c) return Promise.reject(new Error(c.error));
  const pattern = serverPattern(c.origin);
  return (pattern ? deps.request([pattern]) : Promise.resolve(true)).then((ok) => {
    if (!ok) throw new Error(accessDenied(c.origin));
    return deps.pair(c.origin);
  });
}

export interface AccessDeps { contains(origins: string[]): Promise<boolean>; remove(origins: string[]): Promise<boolean>; }

export async function hasServerAccess(server: string, deps: Pick<AccessDeps, "contains">): Promise<boolean> {
  const pattern = patternOf(server);
  if (pattern === null) return normalServerUrl(server) !== null;
  return deps.contains([pattern]).catch(() => false);
}

export class ServerAccessError extends Error {}

export async function assertServerAccess(server: string, deps: Pick<AccessDeps, "contains">, why: (server: string) => string = accessDenied): Promise<void> {
  if (!(await hasServerAccess(server, deps))) throw new ServerAccessError(why(server));
}

export type Release = "removed" | "kept" | "none" | "failed";

export async function releaseServer(old: string | null | undefined, needed: string | null | undefined | (string | null | undefined)[], deps: AccessDeps): Promise<Release> {
  const pattern = patternOf(old);
  if (!pattern || !(await deps.contains([pattern]).catch(() => false))) return "none";
  if ((Array.isArray(needed) ? needed : [needed]).some((n) => patternOf(n) === pattern)) return "kept";
  if (await deps.contains(HOVER_ORIGINS).catch(() => true)) return "kept";
  return (await deps.remove([pattern]).catch(() => false)) ? "removed" : "failed";
}

export const withRelease = (message: string, released: Release, server: string) => (released === "failed" ? `${message} ${releaseFailed(server)}` : message);
