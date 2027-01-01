import { NextResponse } from "next/server";
import { getIdentityStore, randomAuthToken, revokeAuthSession, SESSION_ABSOLUTE_MS, signInGoogle } from "@stash/data";
import { z } from "zod";
import { readCapped } from "@/library/server/http";
import { publicHostAllowed, readAuthConfig } from "./config";
import { cookieValue, csrfMatches, csrfToken, FLOW_COOKIE, requestSession, SESSION_COOKIE } from "./context";
import { callbackUrl, exchangeGoogleCode, pkceChallenge } from "./oidc";

const cookieOptions = { secure: true, httpOnly: true, sameSite: "lax", path: "/" } as const, flowSeconds = 600;
export const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const flowSchema = z.object({ state: tokenSchema, nonce: tokenSchema, verifier: tokenSchema, invite: tokenSchema.nullable(), expires: z.number().int() });
const singleParam = (p: URLSearchParams, k: string) => { const v = p.getAll(k); return v.length === 1 ? v[0]! : null; };
const redirect = (url: string) => privateResponse(NextResponse.redirect(url, 303));

export function privateResponse(res: NextResponse): NextResponse {
  for (const [k, v] of [["cache-control", "private, no-store"], ["referrer-policy", "no-referrer"], ["content-security-policy", "frame-ancestors 'none'"], ["x-frame-options", "DENY"]] as const) res.headers.set(k, v);
  return res;
}
export const authJson = (body: unknown, status = 200) => privateResponse(NextResponse.json(body, { status }));
export const authError = (status: number) => authJson({ error: status === 401 ? "authentication required" : status === 403 ? "forbidden" : status === 404 ? "not found" : "invalid request" }, status);

export function googleRequest(req: Request) {
  const cfg = readAuthConfig();
  return cfg.mode !== "google" ? { ok: false, res: authError(404) } as const : publicHostAllowed(req, cfg) ? { ok: true, cfg } as const : { ok: false, res: authError(403) } as const;
}

export function googleStart(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const { cfg } = result, params = new URL(req.url).searchParams, invite = singleParam(params, "invite");
  if (params.has("invite") && !tokenSchema.safeParse(invite).success) return authError(400);
  const flow = { state: randomAuthToken(), nonce: randomAuthToken(), verifier: randomAuthToken(), invite, expires: Date.now() + flowSeconds * 1000 };
  const authorize = new URL(cfg.authorizeUrl);
  authorize.search = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: callbackUrl(cfg), response_type: "code", scope: "openid email", state: flow.state, nonce: flow.nonce, code_challenge: pkceChallenge(flow.verifier), code_challenge_method: "S256" }).toString();
  const res = redirect(authorize.href);
  res.cookies.set(FLOW_COOKIE, Buffer.from(JSON.stringify(flow)).toString("base64url"), { ...cookieOptions, maxAge: flowSeconds });
  return res;
}

function readFlow(req: Request) {
  const raw = cookieValue(req, FLOW_COOKIE);
  if (!raw || raw.length > 2048) return null;
  try { const f = flowSchema.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))); return f.success && f.data.expires > Date.now() ? f.data : null; }
  catch { return null; }
}

export async function googleCallback(req: Request) {
  const result = googleRequest(req);
  if (!result.ok) return result.res;
  const { cfg } = result, flow = readFlow(req), params = new URL(req.url).searchParams, code = singleParam(params, "code"), state = singleParam(params, "state");
  const finish = (res: NextResponse) => { res.cookies.set(FLOW_COOKIE, "", { ...cookieOptions, maxAge: 0 }); return res; };
  if (!flow || !state || state !== flow.state) return authError(400);
  if (!code || code.length > 2048 || params.has("error")) return finish(authError(400));
  let identity: Awaited<ReturnType<typeof exchangeGoogleCode>>;
  try { identity = await exchangeGoogleCode(cfg, code, flow.verifier, flow.nonce); } catch { return finish(authError(401)); }
  const token = signInGoogle(getIdentityStore(), identity.subject, identity.email, cfg.ownerEmail, cookieValue(req, SESSION_COOKIE));
  if (!token) return finish(authError(403));
  const next = new URL(flow.invite ? "/auth/accept" : "/auth/account", cfg.origin);
  if (flow.invite) next.searchParams.set("invite", flow.invite);
  const res = finish(redirect(next.href));
  res.cookies.set(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_ABSOLUTE_MS / 1000 });
  return res;
}

export async function authPost<T>(req: Request, schema: z.ZodType<T>) {
  const result = googleRequest(req);
  if (!result.ok) return result;
  const err = (s: number) => ({ ok: false, res: authError(s) }) as const;
  if (req.method !== "POST" || req.headers.get("origin") !== result.cfg.origin) return err(403);
  const session = requestSession(req);
  if (!session) return err(401);
  const raw = await readCapped(req, 4096).catch(() => null);
  if (!raw) return err(400);
  let body: unknown, csrf: unknown = req.headers.get("x-stash-csrf"), form = false;
  try {
    const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase(), text = new TextDecoder().decode(raw);
    if (type === "application/json") body = JSON.parse(text);
    else if (type === "application/x-www-form-urlencoded") {
      form = true;
      const params = new URLSearchParams(text);
      for (const k of params.keys()) if (params.getAll(k).length !== 1) return err(400);
      csrf = params.get("csrf"); params.delete("csrf");
      body = Object.fromEntries(params);
    } else return err(400);
  } catch { return err(400); }
  if (!csrfMatches(req, csrf)) return err(403);
  const value = schema.safeParse(body);
  return value.success ? { ok: true, cfg: result.cfg, session, body: value.data, form } as const : err(400);
}

export async function logout(req: Request) {
  const result = await authPost(req, z.strictObject({}));
  if (!result.ok) return result.res;
  revokeAuthSession(getIdentityStore(), cookieValue(req, SESSION_COOKIE));
  const res = result.form ? redirect(result.cfg.origin + "/auth/sign-in") : authJson({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { ...cookieOptions, maxAge: 0 });
  return res;
}
export { csrfToken };
