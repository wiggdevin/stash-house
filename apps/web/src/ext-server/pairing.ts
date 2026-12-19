import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createCredential, getStore, type CredentialKind } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { EXT_SCOPES } from "./guard";

export type PairKind = CredentialKind;
const PAIR_TTL_MS = 5 * 60_000, CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", KEY = Symbol.for("stash.ext.pairing");
interface PairRequest {
  id: string; kind: CredentialKind; storeScope: StoreScope | null; grants: readonly string[]; userCode: string;
  clientName: string; browser: string; challenge: string; status: "pending" | "approved" | "denied" | "collected";
  createdAt: number; expiresAt: number;
}
type PairGlobals = { pairs: Map<string, PairRequest>; starts: number[] };
const state = (): PairGlobals => ((globalThis as typeof globalThis & { [KEY]?: PairGlobals })[KEY] ??= { pairs: new Map(), starts: [] });
const sweep = (now: number) => { for (const [id, p] of state().pairs) if (p.expiresAt + PAIR_TTL_MS < now) state().pairs.delete(id); };
const pairOf = (id: string, kind: CredentialKind) => { const p = state().pairs.get(id); return p?.kind === kind ? p : undefined; };
const matchesVerifier = (v: string, challenge: string) => {
  const x = Buffer.from(createHash("sha256").update(v, "utf8").digest("base64url")), y = Buffer.from(challenge);
  return x.length === y.length && timingSafeEqual(x, y);
};

export type StartResult = { ok: true; pair: PairRequest } | { ok: false; status: 429 };
export function startPair(input: { clientName: string; browser: string; challenge: string; kind?: CredentialKind; storeScope?: StoreScope }, now = Date.now()): StartResult {
  const s = state(); sweep(now);
  s.starts = s.starts.filter((t) => t > now - 60_000);
  if (s.starts.length >= 5) return { ok: false, status: 429 };
  s.starts.push(now);
  const chars = [...randomBytes(8)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]), kind = input.kind ?? "extension";
  const pair: PairRequest = {
    id: `pr_${randomUUID().replaceAll("-", "")}`, kind, storeScope: input.storeScope ?? null,
    grants: kind === "extension" ? [...EXT_SCOPES] : [], userCode: `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`,
    clientName: input.clientName, browser: input.browser, challenge: input.challenge, status: "pending", createdAt: now, expiresAt: now + PAIR_TTL_MS,
  };
  s.pairs.set(pair.id, pair);
  return { ok: true, pair };
}

export function pendingPairs(now = Date.now(), kind: CredentialKind = "extension"): PairRequest[] {
  sweep(now);
  return [...state().pairs.values()].filter((p) => p.kind === kind && p.status === "pending" && p.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt);
}
export function decidePair(id: string, approve: boolean, now = Date.now(), kind: CredentialKind = "extension", grants?: readonly string[]): 200 | 404 | 410 {
  const p = pairOf(id, kind);
  if (!p) return 404;
  if (p.status !== "pending" || p.expiresAt <= now) return 410;
  if (approve && kind !== "extension" && grants) p.grants = [...grants];
  p.status = approve ? "approved" : "denied";
  return 200;
}
function checkPair(id: string, verifier: string, now: number, kind: CredentialKind): PairRequest | 403 | 404 | 410 {
  const p = pairOf(id, kind);
  if (!p) return 404;
  if (!matchesVerifier(verifier, p.challenge)) return 403;
  return p.status === "denied" || p.status === "collected" || p.expiresAt <= now ? 410 : p;
}
export function cancelPair(id: string, verifier: string, now = Date.now(), kind: CredentialKind = "extension"): 200 | 403 | 404 | 410 {
  const p = checkPair(id, verifier, now, kind);
  if (typeof p === "number") return p;
  p.status = "denied";
  return 200;
}
export function pollPair(storeScope: StoreScope, id: string, verifier: string, now = Date.now(), kind: CredentialKind = "extension"):
  { status: 202 } | { status: 403 | 404 | 410 } | { status: 200; token: string; tokenId: string; scopes: string[]; expiresAt: string } {
  const p = checkPair(id, verifier, now, kind);
  if (typeof p === "number") return { status: p };
  if (p.status === "pending") return { status: 202 };
  const { credential, token } = createCredential(getStore(p.storeScope ?? storeScope), { kind: p.kind, name: p.clientName, browser: p.kind === "extension" ? p.browser : null, scopes: p.grants }, new Date(now));
  p.status = "collected";
  return { status: 200, token, tokenId: credential.id, scopes: credential.scopes, expiresAt: credential.expiresAt };
}
