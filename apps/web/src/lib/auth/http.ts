import { NextResponse } from "next/server";
import { getIdentityStore, randomAuthToken, revokeAuthSession, signInGoogle, SESSION_ABSOLUTE_MS } from "@stash/data";
import { z } from "zod";
import { publicHostAllowed, readAuthConfig } from "./config";
import { cookieValue, csrfMatches, csrfToken, FLOW_COOKIE, requestSession, SESSION_COOKIE } from "./context";
import { callbackUrl, exchangeGoogleCode, pkceChallenge } from "./oidc";
import { readCapped } from "@/library/server/http";

const cookieOptions = { secure: true, httpOnly: true, sameSite: "lax", path: "/" } as const;
const flowSeconds = 600;
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const flowSchema = z.object({
  state: tokenSchema, nonce: tokenSchema, verifier: tokenSchema,
  invite: tokenSchema.nullable(), expires: z.number().int(),
});

export function privateResponse(res: NextResponse): NextResponse {
  res.headers.set("cache-control", "private, no-store");
  res.headers.set("referrer-policy", "no-referrer");
  res.headers.set("content-security-policy", "frame-ancestors 'none'");
  res.headers.set("x-frame-options", "DENY");
  return res;
}

export function authJson(body: unknown, status = 200) {
  return privateResponse(NextResponse.json(body, { status }));
}
export function authError(status: number) {
  return authJson({ error: status === 401 ? "authentication required" : status === 403 ? "forbidden" : status === 404 ? "not found" : "invalid request" }, status);
}

export function googleRequest(req: Request) {
  const cfg = readAuthConfig();
  if (cfg.mode !== "google") return { ok: false, res: authError(404) } as const;
  if (!publicHostAllowed(req, cfg)) return { ok: false, res: authError(403) } as const;
  return { ok: true, cfg } as const;
}

function singleParam(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  return values.length === 1 ? values[0]! : null;
}
function redirect(url: string) {
  return privateResponse(NextResponse.redirect(url, 303));
}

export function googleStart(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const { cfg } = result;
  const params = new URL(req.url).searchParams;
  const invite = singleParam(params, "invite");
  if (params.has("invite") && !tokenSchema.safeParse(invite).success) return authError(400);
  const flow = { state: randomAuthToken(), nonce: randomAuthToken(), verifier: randomAuthToken(),
    invite, expires: Date.now() + flowSeconds * 1000 };
  const authorize = new URL(cfg.authorizeUrl);
  authorize.search = new URLSearchParams({
    client_id: cfg.clientId, redirect_uri: callbackUrl(cfg), response_type: "code", scope: "openid email",
    state: flow.state, nonce: flow.nonce, code_challenge: pkceChallenge(flow.verifier), code_challenge_method: "S256",
  }).toString();
  const res = redirect(authorize.href);
  res.cookies.set(FLOW_COOKIE, Buffer.from(JSON.stringify(flow)).toString("base64url"), { ...cookieOptions, maxAge: flowSeconds });
  return res;
}

function readFlow(req: Request) {
  const raw = cookieValue(req, FLOW_COOKIE);
  if (!raw || raw.length > 2048) return null;
  try {
    const flow = flowSchema.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    return flow.success && flow.data.expires > Date.now() ? flow.data : null;
  } catch { return null; }
}

export async function googleCallback(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const { cfg } = result;
  const flow = readFlow(req);
  const params = new URL(req.url).searchParams;
  const code = singleParam(params, "code");
  const state = singleParam(params, "state");
  const finish = (res: NextResponse) => {
    res.cookies.set(FLOW_COOKIE, "", { ...cookieOptions, maxAge: 0 });
    return res;
  };
  if (!flow || !state || state !== flow.state || !code || code.length > 2048 || params.has("error")) {
    return finish(authError(400));
  }
  let identity: Awaited<ReturnType<typeof exchangeGoogleCode>>;
  try { identity = await exchangeGoogleCode(cfg, code, flow.verifier, flow.nonce); }
  catch { return finish(authError(401)); } // Never echo a provider error or credentials.
  const token = signInGoogle(getIdentityStore(), identity.subject, identity.email, cfg.ownerEmail, cookieValue(req, SESSION_COOKIE));
  if (!token) return finish(authError(403));
  const next = new URL(flow.invite ? "/auth/accept" : "/auth/account", cfg.origin);
  if (flow.invite) next.searchParams.set("invite", flow.invite);
  const res = finish(redirect(next.href));
  res.cookies.set(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_ABSOLUTE_MS / 1000 });
  return res;
}

/** The auth POSTs accept JSON + a header proof or a bounded same-origin HTML form + hidden proof. */
export async function authPost<T>(req: Request, schema: z.ZodType<T>) {
  const result = googleRequest(req);
  if (!result.ok) return result;
  if (req.method !== "POST" || req.headers.get("origin") !== result.cfg.origin) return { ok: false, res: authError(403) } as const;
  const session = requestSession(req);
  if (!session) return { ok: false, res: authError(401) } as const;
  const raw = await readCapped(req, 4096).catch(() => null);
  if (!raw) return { ok: false, res: authError(400) } as const;
  let body: unknown;
  let csrf: unknown = req.headers.get("x-stash-csrf");
  let form = false;
  try {
    const type = req.headers.get("content-type")?.split(";")[0];
    const text = new TextDecoder().decode(raw);
    if (type === "application/json") body = JSON.parse(text);
    else if (type === "application/x-www-form-urlencoded") {
      form = true;
      const params = new URLSearchParams(text);
      for (const key of params.keys()) if (params.getAll(key).length !== 1) return { ok: false, res: authError(400) } as const;
      csrf = params.get("csrf");
      params.delete("csrf");
      body = Object.fromEntries(params);
    } else return { ok: false, res: authError(400) } as const;
  } catch { return { ok: false, res: authError(400) } as const; }
  if (!csrfMatches(req, csrf)) return { ok: false, res: authError(403) } as const;
  const value = schema.safeParse(body);
  if (!value.success) return { ok: false, res: authError(400) } as const;
  return { ok: true, cfg: result.cfg, session, body: value.data, form } as const;
}

export async function logout(req: Request) {
  const result = await authPost(req, z.strictObject({}));
  if (!result.ok) return result.res;
  revokeAuthSession(getIdentityStore(), cookieValue(req, SESSION_COOKIE));
  const res = result.form ? redirect(result.cfg.origin + "/auth/sign-in") : authJson({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { ...cookieOptions, maxAge: 0 });
  return res;
}

export { csrfToken, tokenSchema };
