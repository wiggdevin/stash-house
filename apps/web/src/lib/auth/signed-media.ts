/**
 * Addresses that open one uploaded file without a login. The preview frame of the Motion Studio needs them: it is
 * sandboxed without an origin of its own, so the browser sends it no session cookie, and to this app it is a stranger.
 * An address names a workspace, the member it was made for, a file and an end time, and signs all four. It reads that file
 * and nothing else, and it stops working when the time is over or the member leaves. Signing out does not end it sooner.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appPath, UPLOAD_PATH_PATTERN, type StoreScope } from "@stash/schema";
import { publicHostAllowed, readAuthConfig } from "./config";
import { workspacePath } from "./context";
import { remoteWebProblem } from "./remote-open";

export const SIGNED_MEDIA_ROUTE = "/media/motion/[workspace]/[user]/[expires]/[signature]/[file]";
const KEY = Symbol.for("stash.signed-media-key"), ID = /^[A-Za-z0-9_-]{1,128}$/, ENDS = /^\d{10}$/, SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
const STEP = 30 * 60;
export interface SignedMedia { scope: StoreScope; path: string; expires: number }

function key(): Buffer {
  const cfg = readAuthConfig(), g = globalThis as typeof globalThis & { [KEY]?: Buffer };
  // A key for this use only, made from the one secret a private server has. Open mode has none, so each process makes its own.
  return cfg.mode === "google" ? createHmac("sha256", cfg.clientSecret).update("stash-house signed media v1").digest() : (g[KEY] ??= randomBytes(32));
}
const sign = ({ scope, path, expires }: SignedMedia): Buffer => createHmac("sha256", key()).update([scope.workspaceId, scope.userId, path, expires].join("\n")).digest();

/** When an address made now ends, in seconds: in 30 to 60 minutes. The steps are fixed, so the same file keeps the same address for a while. */
export const signedMediaEnd = (now = Date.now()): number => (Math.floor(now / 1000 / STEP) + 2) * STEP;
export function signedMediaUrl(scope: StoreScope, path: string, expires = signedMediaEnd()): string {
  if (!UPLOAD_PATH_PATTERN.test(path) || !ID.test(scope.workspaceId) || !ID.test(scope.userId)) throw new Error("only an uploaded file can have a signed address");
  const at = `/media/motion/${scope.workspaceId}/${scope.userId}/${expires}/${sign({ scope, path, expires }).toString("base64url")}/${path.slice("uploads/".length)}`;
  return appPath(at, readAuthConfig().mode === "google" ? scope : undefined);
}
/** What an address opens, or null. Nothing is looked up before the signature and the time are right. */
export function readSignedMedia(pathname: string, now = Date.now()): SignedMedia | null {
  const [empty, media, motion, workspaceId = "", userId = "", ends = "", signature = "", file = "", ...more] = pathname.split("/"), path = `uploads/${file}`;
  if (empty !== "" || media !== "media" || motion !== "motion" || more.length || !ID.test(workspaceId) || !ID.test(userId) || !ENDS.test(ends) || !SIGNATURE.test(signature) || !UPLOAD_PATH_PATTERN.test(path)) return null;
  const grant = { scope: { workspaceId, userId }, path, expires: Number(ends) }, given = Buffer.from(signature, "base64url"), right = sign(grant);
  return given.length === right.length && timingSafeEqual(given, right) && now < grant.expires * 1000 ? grant : null;
}
/** The route's own check, whatever let the request through to it: this server's address, and a signature that holds. */
export function signedMediaRequest(req: Request): SignedMedia | null {
  const cfg = readAuthConfig(), url = new URL(req.url);
  if (cfg.mode === "google" ? !publicHostAllowed(req, cfg) : remoteWebProblem(req, cfg.remote ?? {}, SIGNED_MEDIA_ROUTE, true)) return null;
  if (url.search) return null;
  // After the rewrite in proxy.ts Next still gives a route the address the browser asked for, workspace part included.
  const scoped = cfg.mode === "google" ? workspacePath(url.pathname) : null, grant = readSignedMedia(scoped?.path ?? url.pathname);
  return scoped && grant?.scope.workspaceId !== scoped.workspaceId ? null : grant;
}
