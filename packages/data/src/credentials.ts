import { randomBytes } from "node:crypto";
import type { Store } from "./store";
import { sha256, uid } from "./util";

const KINDS = ["extension", "assistant"] as const;
export type CredentialKind = (typeof KINDS)[number];
const DAY_MS = 24 * 60 * 60 * 1000, PREFIX: Readonly<Record<CredentialKind, string>> = { extension: "shx_", assistant: "shm_" };
export const CREDENTIAL_TTL_MS = 30 * DAY_MS, CREDENTIAL_MAX_AGE_MS = 90 * DAY_MS;
export interface Credential { id: string; kind: CredentialKind; name: string; browser: string | null; scopes: string[]; createdAt: string; lastUsedAt: string | null; expiresAt: string; revokedAt: string | null }
export const hashCredentialToken = (token: string) => sha256(token);

type Row = Record<string, unknown>;
const W = "workspace_id=:workspace AND user_id=:actor";
const scopesOk = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 16 && v.every((x) => typeof x === "string" && /^[a-z][a-z0-9:_-]{0,39}$/.test(x));
const isIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const str = (v: unknown): v is string => typeof v === "string";
const dayOf = (now: Date) => now.toISOString().slice(0, 10);

function toCredential(r: Row): Credential | null {
  let scopes: unknown;
  try { scopes = JSON.parse(r.scopes_json as string); } catch { return null; }
  if (!str(r.id) || !(KINDS as readonly unknown[]).includes(r.kind) || !str(r.name) || !scopesOk(scopes) || !(r.browser == null || str(r.browser)) ||
    !isIso(r.created_at) || !isIso(r.expires_at) || !(r.last_used_at == null || isIso(r.last_used_at)) || !(r.revoked_at == null || isIso(r.revoked_at))) return null;
  return {
    id: r.id, kind: r.kind as CredentialKind, name: r.name, browser: (r.browser as string | null) ?? null, scopes,
    createdAt: r.created_at, lastUsedAt: (r.last_used_at as string | null) ?? null, expiresAt: r.expires_at, revokedAt: (r.revoked_at as string | null) ?? null,
  };
}
const live = (c: Credential | null, now: Date): c is Credential => c !== null && c.revokedAt === null && Date.parse(c.expiresAt) > now.getTime();
const byId = (store: Store, id: string) => store.prepare(`SELECT * FROM credentials WHERE ${W} AND id=?`).get(id) as Row | undefined;

export function createCredential(store: Store, input: { kind: CredentialKind; name: string; browser?: string | null; scopes: readonly string[] }, now = new Date()): { credential: Credential; token: string } {
  if (!(KINDS as readonly string[]).includes(input.kind)) throw new Error(`unknown credential kind ${input.kind}`);
  if (!scopesOk([...input.scopes])) throw new Error("invalid credential scopes");
  const token = PREFIX[input.kind] + randomBytes(32).toString("base64url"), id = uid("cr");
  store.prepare("INSERT INTO credentials (workspace_id,user_id,id,kind,name,browser,hash,scopes_json,created_at,expires_at) VALUES (:workspace,:actor,?,?,?,?,?,?,?,?)")
    .run(id, input.kind, input.name, input.browser ?? null, hashCredentialToken(token), JSON.stringify([...input.scopes]), now.toISOString(), new Date(now.getTime() + CREDENTIAL_TTL_MS).toISOString());
  return { credential: toCredential(byId(store, id)!)!, token };
}

export function verifyCredential(store: Store, token: string, expected: CredentialKind, now = new Date()): Credential | null {
  const kind = KINDS.find((k) => token.startsWith(PREFIX[k])) ?? null;
  if (!kind || kind !== expected) return null;
  const r = store.prepare(`SELECT * FROM credentials WHERE ${W} AND hash=?`).get(hashCredentialToken(token)) as Row | undefined;
  const c = r ? toCredential(r) : null;
  return live(c, now) && c.kind === kind ? c : null;
}

export function touchCredential(store: Store, id: string, now = new Date()): Credential | null {
  const r = byId(store, id), c = r ? toCredential(r) : null;
  if (!live(c, now)) return null;
  const expires = new Date(Math.min(now.getTime() + CREDENTIAL_TTL_MS, Date.parse(c.createdAt) + CREDENTIAL_MAX_AGE_MS)).toISOString();
  const done = store.prepare(`UPDATE credentials SET last_used_at=?, expires_at=? WHERE ${W} AND id=? AND revoked_at IS NULL AND expires_at=?`).run(now.toISOString(), expires, id, c.expiresAt);
  return done.changes === 1 ? { ...c, lastUsedAt: now.toISOString(), expiresAt: expires } : null;
}

export function revokeCredential(store: Store, id: string, now = new Date()): boolean {
  if (!byId(store, id)) return false;
  store.prepare(`UPDATE credentials SET revoked_at=? WHERE ${W} AND id=? AND revoked_at IS NULL`).run(now.toISOString(), id);
  return true;
}

export const listCredentials = (store: Store, kind: CredentialKind): Credential[] =>
  (store.prepare(`SELECT id,kind,name,browser,scopes_json,created_at,last_used_at,expires_at,revoked_at FROM credentials WHERE ${W} AND kind=? ORDER BY created_at DESC`).all(kind) as Row[])
    .map(toCredential).filter((c): c is Credential => c !== null);

export const credentialBytesToday = (store: Store, id: string, now = new Date()): number =>
  (store.prepare(`SELECT bytes FROM credential_usage WHERE ${W} AND credential_id=? AND day=?`).get(id, dayOf(now)) as { bytes: number } | undefined)?.bytes ?? 0;

export function reserveCredentialBytes(store: Store, id: string, bytes: number, cap: number, now = new Date()): boolean {
  const day = dayOf(now);
  store.prepare("INSERT OR IGNORE INTO credential_usage (workspace_id,user_id,credential_id,day,bytes) VALUES (:workspace,:actor,?,?,0)").run(id, day);
  return store.prepare(`UPDATE credential_usage SET bytes=bytes+? WHERE ${W} AND credential_id=? AND day=? AND bytes+?<=?`).run(bytes, id, day, bytes, cap).changes === 1;
}

export const releaseCredentialBytes = (store: Store, id: string, bytes: number, now = new Date()): void => {
  store.prepare(`UPDATE credential_usage SET bytes=MAX(0,bytes-?) WHERE ${W} AND credential_id=? AND day=?`).run(bytes, id, dayOf(now));
};
