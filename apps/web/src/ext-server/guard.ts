import { requestStoreScope } from "@/lib/auth/context";
/**
 * Caller and token checks for /api/ext/* (Stash House Saver, slice 1E; extension.md section 4.2).
 *
 * Gate 1 (Chrome for Testing 1255, 2026-12-08): a service-worker POST carries `Origin: chrome-extension://<id>`, a
 * GET carries no Origin, and both send `Sec-Fetch-Site: none`. So:
 * - Origin, when sent, must be exactly `chrome-extension://<id>` for an id in STASH_EXT_IDS.
 * - Sec-Fetch-Site, when sent, must be `none` (every web page sends same-origin, same-site or cross-site).
 * - A Cookie header is refused: the extension sends none (`credentials: "omit"`), so a cookie means a page or a
 *   browser session is riding along.
 * - Host must be loopback or the configured remote open host (proxy.ts checks it too).
 * The bearer token is the real gate on GET, where no Origin is sent.
 */
import { touchCredential, verifyCredential, getStore, type Credential } from "@stash/data";
import { openPlaceProblem } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";

/** The unpacked Saver's id, fixed by the manifest `key` (CONTRACT "Credentials"; confirmed in Chrome 2026-12-08). */
export const DEFAULT_EXT_ID = "omfligbknbaighjgoaldjeoojnmficbm";

export const EXT_SCOPES = ["boards:read", "boards:create", "saves:create", "saves:read-own"] as const;
export type ExtScope = (typeof EXT_SCOPES)[number];

/** Allowed extension ids: STASH_EXT_IDS (comma list), else the fixed id. Chrome ids are 32 letters a–p. */
export function allowedExtIds(): Set<string> {
  const raw = process.env.STASH_EXT_IDS?.trim();
  const ids = (raw ? raw.split(",") : [DEFAULT_EXT_ID]).map((s) => s.trim()).filter((s) => /^[a-p]{32}$/.test(s));
  return new Set(ids);
}

const forbid = (why: string) => Response.json({ error: `forbidden: ${why}` }, { status: 403 });
const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });

/** Refuse any caller that is not the allow-listed extension (or a header-less local client). Null to go on. */
export function rejectNonExtension(req: Request): Response | null {
  const cfg = readAuthConfig();
  if (openPlaceProblem(cfg.mode === "open" ? cfg.remote ?? {} : {}, {headers:req.headers},"host")) return forbid("host is not loopback");
  const origin = req.headers.get("origin");
  if (cfg.mode === "open" && cfg.remote?.host === req.headers.get("host") && req.method !== "GET" && req.method !== "HEAD" && origin === null) return forbid("extension Origin is required");
  if (origin !== null) {
    const m = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
    if (!m || !allowedExtIds().has(m[1]!)) return forbid("origin is not the Stash House Saver");
  }
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "none") return forbid("cross-site request");
  if (req.headers.has("cookie")) return forbid("cookies are not accepted");
  return null;
}

/** The bearer token of `Authorization: Bearer shx_…`, or null. */
function bearer(req: Request): string | null {
  const m = /^Bearer (shx_[A-Za-z0-9_-]{43})$/.exec(req.headers.get("authorization") ?? "");
  return m ? m[1]! : null;
}

/**
 * Caller check, then the token: unknown, revoked or expired → 401; live but without `scope` → 403. A use renews the
 * token (30 days, never past 90 from creation); a token revoked between verify and renew → 401.
 */
export function authenticate(req: Request, scope: ExtScope | null): { credential: Credential } | { response: Response } {
  const denied = rejectNonExtension(req);
  if (denied) return { response: denied };
  const token = bearer(req);
  if (!token) return { response: unauthorized() };
  const store = getStore(requestStoreScope(req));
  const found = verifyCredential(store, token, "extension");
  if (!found || found.kind !== "extension") return { response: unauthorized() };
  if (scope !== null && !found.scopes.includes(scope)) return { response: forbid(`token lacks scope ${scope}`) };
  const live = touchCredential(store, found.id);
  if (!live) return { response: unauthorized() };
  return { credential: live };
}
