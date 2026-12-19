import { createHash, createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { readCapped } from "@/library/server/http";
import type { GoogleAuthConfig } from "./config";

export const callbackUrl = (cfg: GoogleAuthConfig) => cfg.origin + "/api/auth/google/callback";
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const obj = (v: unknown): Record<string, unknown> => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid OIDC object"); return v as Record<string, unknown>; };
const decode = (seg: string) => { if (!/^[A-Za-z0-9_-]+$/.test(seg)) throw new Error("invalid JWT encoding"); return obj(JSON.parse(Buffer.from(seg, "base64url").toString("utf8"))); };

async function jsonResponse(url: string, init?: RequestInit) {
  const res = await fetch(url, { ...init, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error("OIDC request refused");
  const raw = await readCapped(res, 256 * 1024);
  if (!raw) throw new Error("OIDC response too large");
  return obj(JSON.parse(new TextDecoder().decode(raw)));
}

export async function exchangeGoogleCode(cfg: GoogleAuthConfig, code: string, verifier: string, nonce: string) {
  const result = await jsonResponse(cfg.tokenUrl, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: callbackUrl(cfg), client_id: cfg.clientId, client_secret: cfg.clientSecret }) });
  const token = result.id_token, parts = typeof token === "string" && token.length <= 32_768 ? token.split(".") : [];
  if (parts.length !== 3) throw new Error("invalid ID token");
  const [head, payload, signature] = parts as [string, string, string], header = decode(head);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || header.crit !== undefined || !/^[A-Za-z0-9_-]+$/.test(signature)) throw new Error("invalid JWT header");
  const jwks = await jsonResponse(cfg.jwksUrl);
  if (!Array.isArray(jwks.keys)) throw new Error("invalid JWKS");
  const matches = jwks.keys.map(obj).filter((k) => k.kid === header.kid), key = matches[0];
  if (matches.length !== 1 || !key || key.kty !== "RSA" || (key.alg !== undefined && key.alg !== "RS256") || (key.use !== undefined && key.use !== "sig") || (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify")))) throw new Error("invalid signing key");
  const pub = createPublicKey({ key: key as JsonWebKey, format: "jwk" });
  if (pub.asymmetricKeyType !== "rsa" || (pub.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 || !verify("RSA-SHA256", Buffer.from(head + "." + payload), pub, Buffer.from(signature, "base64url"))) throw new Error("invalid ID token signature");
  const c = decode(payload), now = Math.floor(Date.now() / 1000), aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (c.iss !== cfg.issuer || !aud.every((a) => typeof a === "string") || !aud.includes(cfg.clientId) || ((aud.length > 1 || c.azp !== undefined) && c.azp !== cfg.clientId) ||
      typeof c.exp !== "number" || !Number.isSafeInteger(c.exp) || c.exp <= now || typeof c.iat !== "number" || !Number.isSafeInteger(c.iat) || c.iat > now + 60 || c.iat < 0 || c.iat >= c.exp ||
      c.nonce !== nonce || c.email_verified !== true || typeof c.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(c.email) || c.email.length > 254 || typeof c.sub !== "string" || !c.sub || c.sub.length > 255) {
    throw new Error("invalid ID token claims");
  }
  return { subject: c.sub, email: c.email };
}
