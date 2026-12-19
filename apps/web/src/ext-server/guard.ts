import { getStore, touchCredential, verifyCredential, type Credential } from "@stash/data";
import { openPlaceProblem } from "@stash/schema";
import { scopedGuarded } from "@/lib/api-kit";
import { readAuthConfig } from "@/lib/auth/config";
import { requestStoreScope } from "@/lib/auth/context";

export const DEFAULT_EXT_ID = "omfligbknbaighjgoaldjeoojnmficbm";
export const EXT_SCOPES = ["boards:read", "boards:create", "saves:create", "saves:read-own"] as const;
type ExtScope = (typeof EXT_SCOPES)[number];

const allowedExtIds = () => {
  const raw = process.env.STASH_EXT_IDS?.trim();
  return new Set((raw ? raw.split(",") : [DEFAULT_EXT_ID]).map((s) => s.trim()).filter((s) => /^[a-p]{32}$/.test(s)));
};
const forbid = (why: string) => Response.json({ error: `forbidden: ${why}` }, { status: 403 });
const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });

export function rejectNonExtension(req: Request): Response | null {
  const cfg = readAuthConfig();
  if (openPlaceProblem(cfg.mode === "open" ? cfg.remote ?? {} : {}, { headers: req.headers }, "host")) return forbid("host is not loopback");
  const origin = req.headers.get("origin");
  if (cfg.mode === "open" && cfg.remote?.host === req.headers.get("host") && req.method !== "GET" && req.method !== "HEAD" && origin === null) return forbid("extension Origin is required");
  if (origin !== null) {
    const m = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
    if (!m || !allowedExtIds().has(m[1]!)) return forbid("origin is not the Stash House Saver");
  }
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "none") return forbid("cross-site request");
  return req.headers.has("cookie") ? forbid("cookies are not accepted") : null;
}

export function authenticate(req: Request, scope: ExtScope | null): { credential: Credential } | { response: Response } {
  const denied = rejectNonExtension(req);
  if (denied) return { response: denied };
  const token = /^Bearer (shx_[A-Za-z0-9_-]{43})$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return { response: unauthorized() };
  const store = getStore(requestStoreScope(req));
  const found = verifyCredential(store, token, "extension");
  if (!found || found.kind !== "extension") return { response: unauthorized() };
  if (scope !== null && !found.scopes.includes(scope)) return { response: forbid(`token lacks scope ${scope}`) };
  const live = touchCredential(store, found.id);
  return live ? { credential: live } : { response: unauthorized() };
}

export const extRoute = <A extends unknown[]>(
  path: string,
  method: string,
  scope: ExtScope | null,
  handler: (req: Request, credential: Credential, ...args: A) => Response | Promise<Response>,
) => scopedGuarded(path, method, (req, ...args: A) => {
  const auth = authenticate(req, scope);
  return "response" in auth ? auth.response : handler(req, auth.credential, ...args);
});
