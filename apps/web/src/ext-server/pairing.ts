import type { StoreScope } from "@stash/schema";
/**
 * Pairing requests for the Saver (extension.md section 6, with roadmap "Settled design" 5: approval is the loopback
 * caller check on the app's own page, not the browserOwner cookie).
 *
 * The extension sends sha256(verifier) at start and the verifier at poll, so only the browser that started a pair can
 * collect its token. A pair lives 5 minutes. The token is created at the first successful poll after approval and is
 * returned once; no raw token is ever held here.
 *
 * Next may load route handlers and pages as separate module instances, so the map lives on globalThis.
 *
 * Spec 3A (2026-12-15): the same store also holds assistant library pairings. Each record carries its `kind`, the
 * `storeScope` it was started in and the `grants` the credential will get; all three are bound for the request's life.
 * Every read and decision names the kind it expects, and a record of the other kind is "unknown" (404), so a Saver pair
 * can never be decided, polled or cancelled as an assistant pair, nor the reverse. Poll input never adds a scope: the
 * credential is made from the record only.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createCredential, getStore, type CredentialKind } from "@stash/data";
import { EXT_SCOPES } from "./guard";

export const PAIR_TTL_MS = 5 * 60_000;
const START_LIMIT_PER_MIN = 5;
/** No 0/O, 1/I/L: the person compares the code by eye. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export type PairStatus = "pending" | "approved" | "denied" | "collected";
export interface PairRequest {
  id: string;
  kind: CredentialKind;
  /** The scope the pair was started in, or null for a caller that did not bind one (the credential then goes to the poller's). */
  storeScope: StoreScope | null;
  /** Scopes the credential will carry. The Saver's are fixed at start; an assistant's are set by the owner at decide. */
  grants: readonly string[];
  userCode: string;
  clientName: string;
  browser: string;
  challenge: string;
  status: PairStatus;
  createdAt: number;
  expiresAt: number;
}

type PairGlobals = { pairs: Map<string, PairRequest>; starts: number[] };
const KEY = Symbol.for("stash.ext.pairing");
function state(): PairGlobals {
  const g = globalThis as typeof globalThis & { [KEY]?: PairGlobals };
  return (g[KEY] ??= { pairs: new Map(), starts: [] });
}

function sweep(now: number) {
  const { pairs } = state();
  // Keep expired entries one more TTL so a late poll gets 410 (gone), not 404.
  for (const [id, p] of pairs) if (p.expiresAt + PAIR_TTL_MS < now) pairs.delete(id);
}

function userCode(): string {
  const bytes = randomBytes(8);
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

export type StartResult = { ok: true; pair: PairRequest } | { ok: false; status: 429 };

export interface StartInput {
  clientName: string;
  browser: string;
  challenge: string;
  /** Default "extension" (the Saver). */
  kind?: CredentialKind;
  storeScope?: StoreScope;
}

export function startPair(input: StartInput, now = Date.now()): StartResult {
  const s = state();
  sweep(now);
  s.starts = s.starts.filter((t) => t > now - 60_000);
  if (s.starts.length >= START_LIMIT_PER_MIN) return { ok: false, status: 429 };
  s.starts.push(now);
  const pair: PairRequest = {
    id: `pr_${randomUUID().replaceAll("-", "")}`,
    kind: input.kind ?? "extension",
    storeScope: input.storeScope ?? null,
    grants: (input.kind ?? "extension") === "extension" ? [...EXT_SCOPES] : [],
    userCode: userCode(),
    clientName: input.clientName,
    browser: input.browser,
    challenge: input.challenge,
    status: "pending",
    createdAt: now,
    expiresAt: now + PAIR_TTL_MS,
  };
  s.pairs.set(pair.id, pair);
  return { ok: true, pair };
}

/** The record of `id` only when it is of `kind`: the other kind's pair does not exist for this caller. */
function pairOf(id: string, kind: CredentialKind): PairRequest | undefined {
  const p = state().pairs.get(id);
  return p && p.kind === kind ? p : undefined;
}

/** Pending, unexpired requests of one kind, newest first (the /connect-extension and /connect-assistant pages). */
export function pendingPairs(now = Date.now(), kind: CredentialKind = "extension"): PairRequest[] {
  sweep(now);
  return [...state().pairs.values()].filter((p) => p.kind === kind && p.status === "pending" && p.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt);
}

export type DecideResult = 200 | 404 | 410;
/**
 * Approve or deny a pending pair of `kind`. `grants` (assistant only) are the scopes the owner chose on the page; they
 * replace the record's grants at approval. A Saver pair keeps its fixed grants.
 */
export function decidePair(id: string, approve: boolean, now = Date.now(), kind: CredentialKind = "extension", grants?: readonly string[]): DecideResult {
  const p = pairOf(id, kind);
  if (!p) return 404;
  if (p.status !== "pending" || p.expiresAt <= now) return 410;
  if (approve && kind !== "extension" && grants) p.grants = [...grants];
  p.status = approve ? "approved" : "denied";
  return 200;
}

const challengeOf = (verifier: string) => createHash("sha256").update(verifier, "utf8").digest("base64url");
function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export type CancelResult = 200 | 403 | 404 | 410;
/**
 * The extension gave up on this pairing (Cancel in the panel). Only the holder of the verifier may cancel; a pending or
 * approved-but-not-collected request is closed as denied, so no token is ever issued for it. Already closed: 410.
 */
export function cancelPair(id: string, verifier: string, now = Date.now(), kind: CredentialKind = "extension"): CancelResult {
  const p = pairOf(id, kind);
  if (!p) return 404;
  if (!sameString(challengeOf(verifier), p.challenge)) return 403;
  if (p.status === "denied" || p.status === "collected" || p.expiresAt <= now) return 410;
  p.status = "denied";
  return 200;
}

export type PollResult =
  | { status: 202 }
  | { status: 403 | 404 | 410 }
  | { status: 200; token: string; tokenId: string; scopes: string[]; expiresAt: string };

export function pollPair(storeScope: StoreScope, id: string, verifier: string, now = Date.now(), kind: CredentialKind = "extension"): PollResult {
  const p = pairOf(id, kind);
  if (!p) return { status: 404 };
  if (!sameString(challengeOf(verifier), p.challenge)) return { status: 403 };
  if (p.status === "denied" || p.status === "collected" || p.expiresAt <= now) return { status: 410 };
  if (p.status === "pending") return { status: 202 };
  // Everything comes from the record: its kind, its bound scope and the grants fixed at start or decide.
  const browser = p.kind === "extension" ? p.browser : null;
  const { credential, token } = createCredential(getStore(p.storeScope ?? storeScope), { kind: p.kind, name: p.clientName, browser, scopes: p.grants }, new Date(now));
  // Collected only once the token exists (all synchronous, so no second poll runs in between): a failed insert leaves
  // the approved request for the next poll.
  p.status = "collected";
  return { status: 200, token, tokenId: credential.id, scopes: credential.scopes, expiresAt: credential.expiresAt };
}
