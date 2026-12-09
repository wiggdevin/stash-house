import { createHash, createPublicKey, verify, type JsonWebKey } from "node:crypto";
import type { GoogleAuthConfig } from "./config";
import { readCapped } from "@/library/server/http";

export const callbackUrl = (cfg: GoogleAuthConfig) => cfg.origin + "/api/auth/google/callback";
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid OIDC object");
  return value as Record<string, unknown>;
}

function decode(segment: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error("invalid JWT encoding");
  return object(JSON.parse(Buffer.from(segment, "base64url").toString("utf8")));
}

async function jsonResponse(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("OIDC request refused");
  const raw = await readCapped(response, 256 * 1024);
  if (!raw) throw new Error("OIDC response too large");
  return object(JSON.parse(new TextDecoder().decode(raw)));
}

/** A provider reply is not an identity until its signature and every binding claim have been checked. */
export async function exchangeGoogleCode(cfg: GoogleAuthConfig, code: string, verifier: string, nonce: string) {
  const result = await jsonResponse(cfg.tokenUrl, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: callbackUrl(cfg),
      client_id: cfg.clientId, client_secret: cfg.clientSecret,
    }),
  });
  const token = result.id_token;
  if (typeof token !== "string" || token.length > 32_768) throw new Error("missing ID token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid ID token");
  const [head, payload, signature] = parts as [string, string, string];
  const header = decode(head);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid ||
      header.crit !== undefined || !/^[A-Za-z0-9_-]+$/.test(signature)) throw new Error("invalid JWT header");
  const jwks = await jsonResponse(cfg.jwksUrl);
  if (!Array.isArray(jwks.keys)) throw new Error("invalid JWKS");
  const matches = jwks.keys.map(object).filter(key => key.kid === header.kid);
  const key = matches[0];
  if (matches.length !== 1 || !key || key.kty !== "RSA" ||
      (key.alg !== undefined && key.alg !== "RS256") || (key.use !== undefined && key.use !== "sig") ||
      (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify")))) {
    throw new Error("invalid signing key");
  }
  const publicKey = createPublicKey({ key: key as JsonWebKey, format: "jwk" });
  if (publicKey.asymmetricKeyType !== "rsa" || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      !verify("RSA-SHA256", Buffer.from(head + "." + payload), publicKey, Buffer.from(signature, "base64url"))) {
    throw new Error("invalid ID token signature");
  }
  const claims = decode(payload);
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== cfg.issuer || !aud.every(a => typeof a === "string") || !aud.includes(cfg.clientId) ||
      ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== cfg.clientId) ||
      typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
      typeof claims.iat !== "number" || !Number.isSafeInteger(claims.iat) || claims.iat > now + 60 ||
      claims.iat < 0 || claims.iat >= claims.exp || claims.nonce !== nonce ||
      claims.email_verified !== true || typeof claims.email !== "string" ||
      !/^[^\s@]+@[^\s@]+$/.test(claims.email) || claims.email.length > 254 ||
      typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) {
    throw new Error("invalid ID token claims");
  }
  return { subject: claims.sub, email: claims.email };
}
