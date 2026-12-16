/**
 * Credentials repository (integrator; roadmap 2026-12-08 "Settled design" 5). Rows live in the `credentials` table
 * (CREDENTIALS_SCHEMA in store.ts). A token is shown once, at create; only its sha256 is stored. Lifetime is 30 days,
 * renewed on use, and never past 90 days from creation. Until workspaces the token list is global.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Store } from "./store";

export const CREDENTIAL_KINDS = ["extension", "assistant"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];
const DAY_MS = 24 * 60 * 60 * 1000;
/** A token lives this long after its last use. */
export const CREDENTIAL_TTL_MS = 30 * DAY_MS;
/** No renewal reaches past this age. */
export const CREDENTIAL_MAX_AGE_MS = 90 * DAY_MS;
/**
 * Token prefix per kind (Spec 3A D3): the Saver's `shx_`, an assistant library connection's `shm_`. A token whose prefix
 * is not its row's kind never verifies, so each route family can refuse the other's token by shape and by row.
 */
export const CREDENTIAL_TOKEN_PREFIX: Readonly<Record<CredentialKind, string>> = { extension: "shx_", assistant: "shm_" };
const kindOfToken = (token: string): CredentialKind | null =>
  CREDENTIAL_KINDS.find((k) => token.startsWith(CREDENTIAL_TOKEN_PREFIX[k])) ?? null;

export interface Credential {
  id: string;
  kind: CredentialKind;
  name: string;
  browser: string | null;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
}

export interface CreateCredentialInput {
  kind: CredentialKind;
  name: string;
  browser?: string | null;
  scopes: readonly string[];
}

/** sha256 hex of a token: the only form a token is stored or looked up in. */
export const hashCredentialToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

type Row = Record<string, unknown>;
/** Scope names are short lowercase words such as `save` or `boards:read`; at most this many per credential. */
export const CREDENTIAL_SCOPE_RE = /^[a-z][a-z0-9:_-]{0,39}$/;
export const CREDENTIAL_SCOPES_MAX = 16;
const scopesOk = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= CREDENTIAL_SCOPES_MAX && v.every((x) => typeof x === "string" && CREDENTIAL_SCOPE_RE.test(x));
const isIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const str = (v: unknown): v is string => typeof v === "string";
/** A row as a Credential, or null when any field is malformed: a bad row never authenticates (review 2026-12-08). */
const toCredential = (r: Row): Credential | null => {
  let scopes: unknown;
  try {
    scopes = JSON.parse(r.scopes_json as string);
  } catch {
    return null;
  }
  if (!str(r.id) || !(CREDENTIAL_KINDS as readonly unknown[]).includes(r.kind) || !str(r.name) || !scopesOk(scopes)) return null;
  if (!(r.browser == null || str(r.browser)) || !isIso(r.created_at) || !isIso(r.expires_at)) return null;
  if (!(r.last_used_at == null || isIso(r.last_used_at)) || !(r.revoked_at == null || isIso(r.revoked_at))) return null;
  return {
    id: r.id,
    kind: r.kind as CredentialKind,
    name: r.name,
    browser: (r.browser as string | null) ?? null,
    scopes,
    createdAt: r.created_at,
    lastUsedAt: (r.last_used_at as string | null) ?? null,
    expiresAt: r.expires_at,
    revokedAt: (r.revoked_at as string | null) ?? null,
  };
};
const live = (c: Credential | null, now: Date): c is Credential => c !== null && c.revokedAt === null && Date.parse(c.expiresAt) > now.getTime();
const byId = (store: Store, id: string) => store.prepare("SELECT * FROM credentials WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").get(id) as Row | undefined;

/** Create a credential. The returned `token` is the only copy; the caller hands it to the client once. */
export function createCredential(store: Store, input: CreateCredentialInput, now: Date = new Date()): { credential: Credential; token: string } {
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(input.kind)) throw new Error(`unknown credential kind ${input.kind}`);
  if (!scopesOk([...input.scopes])) throw new Error("invalid credential scopes");
  const token = CREDENTIAL_TOKEN_PREFIX[input.kind] + randomBytes(32).toString("base64url");
  const id = `cr_${randomUUID().replaceAll("-", "")}`;
  store
    .prepare("INSERT INTO credentials (workspace_id, user_id, id, kind, name, browser, hash, scopes_json, created_at, expires_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, input.kind, input.name, input.browser ?? null, hashCredentialToken(token), JSON.stringify([...input.scopes]), now.toISOString(), new Date(now.getTime() + CREDENTIAL_TTL_MS).toISOString());
  return { credential: toCredential(byId(store, id)!)!, token };
}

/**
 * The live credential behind `token`, or null when it is unknown, malformed, revoked or expired, or not of the kind
 * `expected` the caller serves (Spec 3A D3: each route family names its own kind). Does not renew it.
 */
export function verifyCredential(store: Store, token: string, expected: CredentialKind, now: Date = new Date()): Credential | null {
  const kind = kindOfToken(token);
  if (!kind || kind !== expected) return null;
  const r = store.prepare("SELECT * FROM credentials WHERE workspace_id = :workspace AND user_id = :actor AND hash = ?").get(hashCredentialToken(token)) as Row | undefined;
  const c = r ? toCredential(r) : null;
  return live(c, now) && c.kind === kind ? c : null;
}

/** Record a use: last_used_at = now, expiry = min(now + 30 days, created + 90 days). Null when not live. */
export function touchCredential(store: Store, id: string, now: Date = new Date()): Credential | null {
  const r = byId(store, id);
  const c = r ? toCredential(r) : null;
  if (!live(c, now)) return null;
  const cap = Date.parse(c.createdAt) + CREDENTIAL_MAX_AGE_MS;
  const expires = new Date(Math.min(now.getTime() + CREDENTIAL_TTL_MS, cap)).toISOString();
  // One conditional statement: a revoke or expiry change from another connection between the read and this write
  // makes it change no row, and the use is refused.
  const done = store
    .prepare("UPDATE credentials SET last_used_at = ?, expires_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ? AND revoked_at IS NULL AND expires_at = ?")
    .run(now.toISOString(), expires, id, c.expiresAt);
  if (done.changes !== 1) return null;
  return { ...c, lastUsedAt: now.toISOString(), expiresAt: expires };
}

/** Revoke; idempotent (the first revoke time is kept). False when the id is unknown. */
export function revokeCredential(store: Store, id: string, now: Date = new Date()): boolean {
  if (!byId(store, id)) return false;
  store.prepare("UPDATE credentials SET revoked_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ? AND revoked_at IS NULL").run(now.toISOString(), id);
  return true;
}

/** Every credential of one kind, newest first. Never reads the hash; malformed rows are left out. */
export function listCredentials(store: Store, kind: CredentialKind): Credential[] {
  const rows = store
    .prepare("SELECT id, kind, name, browser, scopes_json, created_at, last_used_at, expires_at, revoked_at FROM credentials WHERE workspace_id = :workspace AND user_id = :actor AND kind = ? ORDER BY created_at DESC")
    .all(kind) as Row[];
  return rows.map(toCredential).filter((c): c is Credential => c !== null);
}

/** UTC day key of the daily byte counter. */
const dayOf = (now: Date) => now.toISOString().slice(0, 10);

/** Bytes this credential has uploaded today (UTC), from `credential_usage`. */
export function credentialBytesToday(store: Store, id: string, now: Date = new Date()): number {
  const r = store.prepare("SELECT bytes FROM credential_usage WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND day = ?").get(id, dayOf(now)) as { bytes: number } | undefined;
  return r?.bytes ?? 0;
}

/**
 * Count `bytes` against today's quota `cap`. One conditional UPDATE, so two concurrent uploads cannot both pass the
 * cap. False (nothing counted) when the total would go over the cap.
 */
export function reserveCredentialBytes(store: Store, id: string, bytes: number, cap: number, now: Date = new Date()): boolean {
  const day = dayOf(now);
  store.prepare("INSERT OR IGNORE INTO credential_usage (workspace_id, user_id, credential_id, day, bytes) VALUES (:workspace, :actor, ?, ?, 0)").run(id, day);
  const done = store.prepare("UPDATE credential_usage SET bytes = bytes + ? WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND day = ? AND bytes + ? <= ?").run(bytes, id, day, bytes, cap);
  return done.changes === 1;
}

/**
 * Give back bytes counted by `reserveCredentialBytes` when the save they were counted for failed. Never below 0. Same
 * UTC day key as the reservation.
 */
export function releaseCredentialBytes(store: Store, id: string, bytes: number, now: Date = new Date()): void {
  store.prepare("UPDATE credential_usage SET bytes = MAX(0, bytes - ?) WHERE workspace_id = :workspace AND user_id = :actor AND credential_id = ? AND day = ?").run(bytes, id, dayOf(now));
}
