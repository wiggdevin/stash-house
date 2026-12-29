"use client";
import { appPath, CLIENT_ACK_BROWSER_REASONS, ITEM_KINDS, ListItemsQuerySchema, MakeIdSchema, unscopedPath, type ClientCommand } from "@stash/schema";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { itemsQueryFor, parseSearchParams, searchHref, type SearchParamsInput } from "@/app/(library)/(browse)/search/search-query";
import { makerApi } from "@/library/maker-api";
import { selection } from "@/library/stores";
import { createStore, lsGet, lsSet, useStore } from "./shared";
import {
  clientCommandRefusal,
  isNewChatCommand,
  NEW_CHAT_ACTION,
  registerClientCommandExecutor,
  type ClientCommandMeta,
  type ClientCommandRefusal,
} from "./store";
import { getWorkspaceRevision, parseSearchQuery } from "./workspace-context";

const FOLLOW_KEY = "stash:agent:follow";
const readInitialFollow = () => {
  const stored = lsGet(FOLLOW_KEY);
  return stored === null ? true : stored !== "0";
};

export const followAgent = createStore<boolean>(true);
let followHydrated = false;
function ensureFollowHydrated() {
  if (!followHydrated && typeof window !== "undefined") {
    followHydrated = true;
    followAgent.set(readInitialFollow());
  }
}
export function useFollowAgent(): boolean {
  ensureFollowHydrated();
  return useStore(followAgent, true);
}
export function getFollowAgent(): boolean {
  ensureFollowHydrated();
  return followAgent.get();
}
export function setFollowAgent(on: boolean): void {
  followHydrated = true;
  followAgent.set(on);
  lsSet(FOLLOW_KEY, on ? "1" : "0");
}
export function toggleFollowAgent(): void {
  setFollowAgent(!getFollowAgent());
}
export function __resetClientBridge(): void {
  followHydrated = false;
  followAgent.set(true);
  navigationEpoch = 0;
  commandsStarted = 0;
  newestActed = 0;
  inFlight = null;
  navigationSeq = 0;
  lastOtherNavigationSeq = 0;
  lastPersonSeq = 0;
  lastPersonNavigationSeq = 0;
  lastPersonActivitySeq = 0;
  lastStatelessPopSeq = 0;
  ownInput = 0;
  syntheticActivation = false;
  personIntents.length = 0;
  personRequests.length = 0;
  otherRequests.length = 0;
  ownPushes.length = 0;
  personPending = null;
  traversal = null;
  leftItem = null;
  nextView = null;
  viewSeq = 0;
  nextMarks = false;
  routes.clear();
  restoring = null;
  discarding = false;
  pageBehind = null;
  behindByEntry.clear();
  lastCommitData = null;
  writeDepth = 0;
  // As a bridge mounted now does: the view Next has committed is read, and every history write and popstate from here
  // on is seen, by a popstate listener added after the page's own.
  if (watchingPage && typeof window !== "undefined") {
    window.removeEventListener("popstate", notePopstate, { capture: true });
    window.removeEventListener("click", notePersonClick, { capture: true });
    window.removeEventListener("submit", notePersonSubmit, { capture: true });
  }
  watchingPage = false;
  watchPage();
}

/**
 * The acknowledgement this tab reports. On the wire (ClientCommandAckBodySchema) a negative ack also carries its
 * reason at the top level; the details, including the reason for older servers, stay in `result`.
 */
export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

/** Reasons this tab sends with a negative acknowledgement: the shared list from @stash/schema. */
export type ClientAckReason = (typeof CLIENT_ACK_BROWSER_REASONS)[number];
const ACK_REASONS: ReadonlySet<string> = new Set(CLIENT_ACK_BROWSER_REASONS);

/**
 * What became of the acknowledgement POST. `stale`: the server no longer waits for this command (it timed out, the
 * run ended, or it was already acknowledged). `rejected`: the server refused the body. `failed`: network or server error.
 */
/** `not_sent`: the run was stopped or has ended before the command finished, and the server has already settled it. */
export type AckDelivery = "delivered" | "stale" | "rejected" | "failed" | "not_sent";

/** What executeClientCommand reports: the acknowledgement that was sent, and what became of it. */
export interface ClientCommandOutcome extends ClientCommandAckPayload {
  delivery: AckDelivery;
}

export interface ClientCommandEventDetail {
  commandId: string;
  command: ClientCommand;
  respond: (res: { ok: boolean; result?: unknown; error?: string; revision?: number }) => void;
}

const MAX_ACK_ERROR_CHARS = 4000;
const MAX_ACK_BODY_BYTES = 120 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ackReasonOf(result: unknown): ClientAckReason | null {
  const reason = isRecord(result) ? result.reason : undefined;
  return typeof reason === "string" && ACK_REASONS.has(reason) ? (reason as ClientAckReason) : null;
}

function serializeAck(commandId: string, payload: ClientCommandAckPayload): string {
  const ok = payload.ok === true;
  const base: Record<string, unknown> = { commandId, ok };
  if (typeof payload.error === "string") base.error = payload.error.slice(0, MAX_ACK_ERROR_CHARS);
  if (typeof payload.revision === "number" && Number.isSafeInteger(payload.revision) && payload.revision >= 0) {
    base.revision = payload.revision;
  }
  const reason = ok ? null : ackReasonOf(payload.result);
  if (reason) base.reason = reason;
  const shrunk = (why: "truncated" | "unserializable") => ({ ...(reason ? { reason } : {}), [why]: true });
  if (payload.result === undefined) return JSON.stringify(base);
  let body: string;
  try {
    body = JSON.stringify({ ...base, result: payload.result });
  } catch {
    return JSON.stringify({ ...base, result: shrunk("unserializable") });
  }
  // The route caps the body at 128 KiB. An oversized result would be refused and the server would only see a timeout.
  return new TextEncoder().encode(body).length > MAX_ACK_BODY_BYTES
    ? JSON.stringify({ ...base, result: shrunk("truncated") })
    : body;
}

/** An in-app path under `base` ("/" or "/w/<id>"), whatever workspace the tab shows now. */
function underBase(base: string, path: string): string {
  const workspace = workspaceOf(base);
  return workspace ? appPath(path, { workspaceId: workspace }) : path;
}

/** The scope appPath needs for `base`; an empty workspace id leaves the address unprefixed. */
const scopeOfBase = (base: string) => ({ workspaceId: workspaceOf(base) ?? "" });

/**
 * Posts the acknowledgement. With `base`, it goes to that workspace's API (the workspace the run was started from),
 * never to the one the tab has moved to since. An affirmative ack (`ok: true`) is sent only with a valid one-use proof
 * from `succeed()` bound to this `commandId` and `payload`; anything else is turned into a `client_error` failure at
 * this delivery boundary.
 */
export async function deliverClientAck(
  commandId: string,
  payload: ClientCommandAckPayload,
  base?: string,
  revision?: number,
): Promise<AckDelivery> {
  let wire: ClientCommandAckPayload = payload;
  if (wire.ok && !consumeSuccessProof(commandId, wire)) {
    wire = failure("client_error", "The command's success was not proven, so it is not reported.");
  }
  const full: ClientCommandAckPayload =
    revision !== undefined && wire.revision === undefined ? { ...wire, revision } : wire;
  if (typeof fetch !== "function") return "failed";
  try {
    const res = await fetch(appPath("/api/agent/client-ack", base === undefined ? undefined : scopeOfBase(base)), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: serializeAck(commandId, full),
    });
    if (res.ok) return "delivered";
    if (res.status === 404) return "stale";
    if (res.status >= 400 && res.status < 500) return "rejected";
    return "failed";
  } catch {
    return "failed";
  }
}

export async function postClientAck(commandId: string, payload: ClientCommandAckPayload, base?: string): Promise<boolean> {
  return (await deliverClientAck(commandId, payload, base)) === "delivered";
}

function failure(reason: ClientAckReason, error: string, details?: Record<string, unknown>): ClientCommandAckPayload {
  return { ok: false, error, result: { ...details, reason } };
}

/**
 * What a success rests on (review of 2fa60de). "own_push": the command's own push (`nav`), which it succeeds on only
 * once Next has committed it, in an untouched window (see untouched), with `check` passing now on what that commit
 * showed. "no_push": a command that pushed no navigation (a selection, a close by going back, an item page already
 * shown, a workspace view's own answer).
 */
type SuccessProof =
  | { readonly kind: "own_push"; readonly nav: InFlightNavigation | null; readonly check: () => boolean }
  | { readonly kind: "no_push" };
/** One-use proofs made by succeed(), bound to their commandId and payload: deliverClientAck accepts no other ok:true. */
const provenSuccesses = new WeakMap<ClientCommandAckPayload, { readonly commandId: string; used: boolean }>();
function consumeSuccessProof(commandId: string, payload: ClientCommandAckPayload): boolean {
  const entry = provenSuccesses.get(payload);
  if (!entry || entry.used || entry.commandId !== commandId) return false;
  entry.used = true;
  provenSuccesses.delete(payload);
  return true;
}
/**
 * The one place a success is made. A pushed navigation's success is asserted again here, whatever path led to it: its
 * push landed, its window is untouched, and its check passes. Otherwise it is a failure, never a success.
 */
function succeed(
  commandId: string,
  result: unknown,
  proof: SuccessProof,
  extra: { readonly revision?: number } = {},
): ClientCommandAckPayload {
  if (proof.kind === "own_push") {
    const nav = proof.nav;
    if (nav === null || nav.outcome !== "landed" || !untouched(nav) || !proof.check()) {
      return failure("navigation_mismatch", "The command's own navigation could not be shown to have made this page, so it is not confirmed.", {
        actual: displayLocation(currentUrl()),
        unproven: true,
      });
    }
  }
  const payload: ClientCommandAckPayload = { ok: true, ...(result !== undefined ? { result } : {}), ...extra };
  provenSuccesses.set(payload, { commandId, used: false });
  return payload;
}
/** A view handler's answer that it did what was asked: made into an ack by normalizeResponse, through succeed. */
const handled = (result: unknown): CommandResponse => ({ ok: true, result });

/** Only an explicit `ok: true` is a success; anything else becomes a negative ack with a known reason. */
function normalizeResponse(commandId: string, res: unknown): ClientCommandAckPayload {
  if (!isRecord(res)) return failure("client_error", "The workspace view returned no usable response.");
  const revision = typeof res.revision === "number" ? { revision: res.revision } : {};
  if (res.ok === true) return succeed(commandId, res.result, { kind: "no_push" }, revision);
  const reason = ackReasonOf(res.result) ?? "client_error";
  const error = typeof res.error === "string" && res.error.trim() ? res.error : "Client command failed.";
  const details = isRecord(res.result) ? res.result : res.result !== undefined ? { detail: res.result } : {};
  return { ...failure(reason, error, details), ...revision };
}

/** Test-only hook to exercise the runtime proof gate directly (missing, unlanded, touched, failed-check, raw handled). */
export function __testSuccessProofGate(
  commandId: string,
  kind: "missing" | "unlanded" | "touched" | "failed_check" | "valid" | "raw_handled",
  result: unknown = { navigated: "/b/test" },
): ClientCommandAckPayload {
  if (process.env.NODE_ENV !== "test") {
    return failure("client_error", "Test helper is only available in test mode.");
  }
  if (kind === "raw_handled") return handled(result);
  const target = parseHref("/b/test")!;
  const baseSeq = ++navigationSeq;
  const startSeq = viewSeq;
  const nav: InFlightNavigation | null =
    kind === "missing"
      ? null
      : kind === "unlanded"
        ? { epoch: 1, target, itemId: null, seq: baseSeq, startSeq, outcome: null }
        : {
            epoch: 1,
            target,
            itemId: null,
            seq: baseSeq,
            startSeq,
            outcome: "landed",
            landed: { viewSeq: startSeq, href: "/b/test", movedOn: kind === "touched" },
          };
  if (kind === "touched") lastPersonActivitySeq = ++navigationSeq;
  const check = () => kind !== "failed_check";
  return succeed(commandId, result, { kind: "own_push", nav, check });
}

// ---------- filters ----------
// Filters are applied through the search route, the page that consumes them (parseSearchParams / itemsQueryFor). A
// board page ignores its query string, so a board's scope is carried over as `board` instead of left in place.
const SEARCH_FILTER_KEYS: ReadonlySet<string> = new Set(
  Object.keys(ListItemsQuerySchema.shape).filter((k) => k !== "limit" && k !== "cursor" && k !== "similarTo"),
);

const KIND_SET: ReadonlySet<string> = new Set(ITEM_KINDS);

/** Colours as the route reads them: lower-case hex without the leading `#` the agent may write. */
function colorsParam(text: string | undefined | null): string | undefined | null {
  if (typeof text !== "string") return text;
  return text.split(",").map((c) => c.trim().replace(/^#/, "").toLowerCase()).filter(Boolean).join(",") || undefined;
}

/** A requested filter value as its query parameter: undefined clears it, null cannot be expressed. */
function filterParam(key: string, value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === false) return undefined;
  if (value === true) return "1";
  if (Array.isArray(value)) {
    if (!value.every((v) => typeof v === "string" || typeof v === "number")) return null;
    const joined = value.map((v) => String(v).trim()).filter(Boolean).join(",");
    return joined || undefined;
  }
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value).trim();
    if (!text) return undefined;
    return key === "favorite" && (text === "true" || text === "1") ? "1" : text;
  }
  return null;
}

function searchParamsInput(sp: URLSearchParams): SearchParamsInput {
  const out: SearchParamsInput = {};
  for (const key of new Set(sp.keys())) {
    const all = sp.getAll(key);
    out[key] = all.length > 1 ? all : all[0];
  }
  return out;
}

/** The item query the search route runs for these parameters, without paging. */
function effectiveQuery(input: SearchParamsInput): Record<string, string> {
  const { limit: _limit, ...query } = itemsQueryFor(parseSearchParams(input));
  const out: Record<string, string> = {};
  for (const key of Object.keys(query).sort()) {
    const value = (query as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

/** The board a page is scoped to: a board page, or the search page's own `board`. */
function boardScopeOf(url: URL | null): string | null {
  if (!url) return null;
  const path = normalizePathname(unscopedPath(url.pathname));
  const board = /^\/b\/([^/]+)$/.exec(path)?.[1];
  if (board) return board;
  return path === "/search" ? url.searchParams.get("board")?.trim() || null : null;
}

export type FilterPlan =
  | { ok: true; href: string; query: Record<string, string> }
  | { ok: false; unsupported: string[]; invalid: string[] };

/**
 * Where apply_filters goes: the search address for `query`, scoped to the current board unless `query` names a board
 * (an empty board clears the scope). The requested filters replace the page's other ones. A key the search route does
 * not read, or a value it would drop, makes the plan fail, so nothing is navigated for a request it cannot honour.
 */
export function planFilters(query: Record<string, unknown>, current: URL | null): FilterPlan {
  const params: Record<string, string> = {};
  const unsupported: string[] = [];
  const invalid: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    const text = key === "colors" ? colorsParam(filterParam(key, value)) : filterParam(key, value);
    if (!SEARCH_FILTER_KEYS.has(key)) {
      if (text !== undefined) unsupported.push(key);
      continue;
    }
    if (text === null) invalid.push(key);
    else if (text !== undefined) params[key] = text;
  }
  if (!Object.hasOwn(query, "board")) {
    const board = boardScopeOf(current);
    if (board) params.board = board;
  }
  const expected = effectiveQuery(params);
  for (const [key, text] of Object.entries(params)) if (expected[key] !== text && !invalid.includes(key)) invalid.push(key);
  // The route keeps `kinds` as text, but the item query drops every entry that is not a kind.
  if (expected.kinds !== undefined && !expected.kinds.split(",").every((k) => KIND_SET.has(k)) && !invalid.includes("kinds")) invalid.push("kinds");
  if (unsupported.length || invalid.length) return { ok: false, unsupported: unsupported.sort(), invalid: invalid.sort() };
  return { ok: true, href: searchHref(parseSearchParams(params)), query: expected };
}

const searchPageMounted = () => typeof document !== "undefined" && document.querySelector('[data-testid="search-heading"]') !== null;

/**
 * Whether the item query applies `tab`: "all" (no saved filter) or the slug of a saved filter in this workspace. The
 * route ignores any other slug, so the page would look filtered by the address alone. Null: the lookup failed.
 */
async function tabKnown(tab: string, waitMs: number, stop?: AbortSignal): Promise<boolean | null> {
  if (tab === "all") return true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(0, waitMs));
  // A stopped run has no use for the answer.
  const onStop = () => abort.abort();
  stop?.addEventListener("abort", onStop, { once: true });
  try {
    return (await makerApi.pills(abort.signal)).some((p) => p.slug === tab);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", onStop);
  }
}

/**
 * Whether this workspace has the site: its page says "no longer exists" for any other id while its address is the one
 * asked for, so arrival alone proves nothing. Null: the lookup failed.
 */
async function siteKnown(base: string, makeId: string, waitMs: number, stop?: AbortSignal): Promise<boolean | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(0, waitMs));
  const onStop = () => abort.abort();
  stop?.addEventListener("abort", onStop, { once: true });
  try {
    const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}/site`, scopeOfBase(base)), { signal: abort.signal, cache: "no-store" });
    // 400 is the answer for a make that is not a site.
    return res.ok ? true : res.status === 404 || res.status === 400 ? false : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", onStop);
  }
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function isSafeInternalHref(href: string): boolean {
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\") || CONTROL_CHARS_RE.test(href)) {
    return false;
  }
  const origin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "http://stash.local";
  try {
    return new URL(href, origin).origin === origin;
  } catch {
    return false;
  }
}

export interface CommandRouterLike {
  push: (href: string, options?: { scroll?: boolean }) => void;
  back: () => void;
  /** Next's router.replace. Without it, a close cannot show the page at the address the tab shows (see viewBehindAddress). */
  replace?: (href: string, options?: { scroll?: boolean }) => void;
}

type InteractPreviewCommand = Extract<ClientCommand, { type: "interact_preview" }>;
type CommandResponse = { ok: boolean; result?: unknown; error?: string };

/** A hidden tab runs no animation frames, so a frame wait also ends after this long. */
const FRAME_FALLBACK_MS = 100;

const nextFrame = () =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, typeof requestAnimationFrame === "function" ? FRAME_FALLBACK_MS : 16);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });

// ---------- verified navigation ----------
// A navigation command is acknowledged as done only once the browser is really there. The wait stays under the
// server's default 15 s timeout so the browser's own verdict, success or failure, reaches the agent first. A command
// with a deadline (expiresInMs) never waits past it.
//
// Where the page is, and which navigation got it there, is judged by what Next has committed, which Next records itself
// (see NextView): an address alone proves neither what Next rendered nor which navigation committed. A navigation a
// command pushes is owned from its push until Next is seen to commit it or something else in its place (see
// InFlightNavigation); one a command gives up on is discarded, and still owned until Next is seen to commit the view
// the discard restored.
const DEFAULT_NAVIGATION_VERIFY_MS = 8000;
const MAX_NAVIGATION_VERIFY_MS = 60_000;
const VERIFY_POLL_MS = 25;
/** How long a failure's acknowledgement waits to see Next commit a discard before it says the push may still land. */
const DISCARD_CONFIRM_MS = 1000;

/** Bumped by every navigation-type command when it acts. A command that sees a newer epoch has been superseded. */
let navigationEpoch = 0;

/**
 * The order in which navigation-type commands were received (each claims its turn before anything else, see
 * executeClientCommand), and the latest turn among those that have acted. A command that waits before it acts (a
 * lookup, a close's traversal) is superseded only by one received after it that has acted; an older one that acts
 * meanwhile is superseded by this one in turn, so the newest request still wins.
 */
let commandsStarted = 0;
let newestActed = 0;
const claimTurn = () => ++commandsStarted;
function act(turn: number): number {
  newestActed = Math.max(newestActed, turn);
  return ++navigationEpoch;
}

/**
 * The newest navigation pushed by a command (or a close's replace), from its push until Next is seen to commit it or
 * something else. Next keeps only its newest navigation and commits nothing older, so the first commit Next makes after
 * the push decides (see observeCommit): at the push's address it landed, anywhere else it is gone. Until then Next has it
 * pending. A command that gives up on it discards it, and it stays tracked until the discard is seen to commit.
 */
interface InFlightNavigation {
  readonly epoch: number;
  /** The address pushed, fragment included. */
  readonly target: URL;
  /** The item an item route shows in the modal, or null. */
  readonly itemId: string | null;
  /** Its order among this tab's navigations (see navigationSeq). */
  readonly seq: number;
  /** The newest commit when it was pushed (see viewSeq): only a later one is its own, or one that took its place. */
  readonly startSeq: number;
  /** Its command has already failed, but the push was kept because what Next has pending may be the person's (see settle). */
  lingering?: boolean;
  /**
   * Set once the bridge has made Next drop it (see discardPendingNavigation). `sure`: whether the view restored in its
   * place is known, so the discard cannot let this push render after all.
   */
  discard?: { readonly sure: boolean };
  /** "landed": Next committed it. "gone": Next committed something else first. Null while Next may still have it pending. */
  outcome: "landed" | "gone" | null;
  /**
   * Set when it went: whether what Next committed in its place was the person's own navigation (see replacedByPerson),
   * and when, so a command whose wait or deadline had already run out keeps that answer (review of 029034c, W1 and W2).
   */
  gone?: { readonly byPerson: boolean; readonly at: number; readonly redirectedAt: string | null; readonly afterInput?: boolean };
  /**
   * Where the server redirected this push's own page request (the response's final address, without `_rsc`), learned
   * from a request bound to this push alone (see noteNavigationRequest). Next commits the page there instead. The push
   * then cannot land, and its command fails as `redirected` (never succeeds) once Next commits there.
   */
  redirectedTo?: URL;
  /**
   * Next has yet to send the one request with which it replays this push's redirected request at `redirectedTo` (see
   * noteNavigationRequest). Only that one request is the push's; any other there is someone else's.
   */
  replayPending?: boolean;
  /**
   * Once it landed: the commit that landed it (see viewSeq) and its address. `movedOn`: Next has since committed
   * another address (the page rewrote its own, or anything else did), so a check that has not yet passed never will.
   */
  landed?: { readonly viewSeq: number; readonly href: string; movedOn: boolean };
}
let inFlight: InFlightNavigation | null = null;

/**
 * When a navigation the bridge did not push last started in this tab: one Next requests from the server (a link, a
 * router call from a button, hotkey or form, the app's own redirects), or a history traversal (back, forward, Escape
 * closing the item modal). Next then has it pending in place of the command's push, so after that nothing a command
 * left pending is discarded: the discard would cancel it. Input that starts no navigation counts for nothing: a
 * modifier key, Tab, typing, a click on a heading or on a button that only copies or toggles.
 *
 * Requests are watched rather than router calls: Next's Link navigates without calling router.push, and useRouter
 * hands each segment its own copy of the router's functions.
 */
let lastOtherNavigationSeq = 0;
/**
 * Orders the navigations this tab sees: each push by a command and each other navigation (every popstate with state, a
 * close's own traversal included) takes the next number. Clock time cannot order them: a traversal's popstate and the
 * push it lets go can share a millisecond.
 */
let navigationSeq = 0;
const noteOtherNavigation = () => {
  lastOtherNavigationSeq = ++navigationSeq;
};
/**
 * The newest evidence of the person's own navigation (see navigationSeq's order): a trusted press that starts one (see
 * PersonIntent), a request it made, or a trusted back or forward. A command whose push came before it can never succeed
 * (see untouched): the person may have navigated in its window.
 */
let lastPersonSeq = 0;
/**
 * The newest navigation of the person's Next is known to have started: a request their press made, or a trusted back
 * or forward. Next keeps only its newest navigation, so a push pending before it is gone.
 */
let lastPersonNavigationSeq = 0;
/**
 * The person's newest input that may start a navigation the bridge cannot see (navigationSeq's order): a trusted key
 * other than a modifier alone, outside a text field or contenteditable, or a trusted primary press (pointerdown or
 * click) outside the agent panel. A hotkey to a page Next has cached sends no request, so nothing else shows it. A push
 * from before it can never succeed and is never discarded (see otherNavigationSince), and a commit after it is not
 * credited to the push (see observeCommit). A false failure is the price.
 */
let lastPersonActivitySeq = 0;
/**
 * The newest trusted stateless popstate (a Back/Forward to a fragment entry, or a fragment change, where Next ignores
 * the event). Next starts no navigation for it, so a failed or stopped push is still discarded; however, the person
 * still traversed in the push's window, so a push from before it can never succeed (see observeCommit and untouched).
 */
let lastStatelessPopSeq = 0;
/**
 * The navigations the person has started by hand and Next has yet to request: a trusted primary click on a link to
 * this origin in this tab (Enter on a focused link sends one too; a key alone, Space included, is not an activation),
 * or a trusted GET form submit. Each holds
 * where it goes (`pathOnly` for a form, whose query comes from its fields) and is bound to the first navigation request
 * to that address after it (see noteNavigationRequest), within PERSON_INTENT_MS. Nothing else is evidence of the
 * person's navigation: a modifier key, typing, a click on a button that copies or toggles, an event a script dispatched
 * (the bridge's and the canvas's preview input among them: see isPersonEvent), a click that opens a new tab or window.
 * A redirect Next follows, or replays with a request of its own, matches none (review of 97cc558, WARN 1 and 2).
 */
interface PersonIntent {
  readonly target: URL;
  readonly pathOnly: boolean;
  readonly seq: number;
  readonly at: number;
}
const personIntents: PersonIntent[] = [];
const PERSON_INTENT_MAX = 8;
const PERSON_INTENT_MS = 5_000;
/** The bridge's own preview input is running (performNonCanvasDomAction): nothing it causes is the person's. */
let ownInput = 0;
/** A script's click is activating its target now: a submit it causes is not the person's. */
let syntheticActivation = false;
/** Events a test stands in for the person's own: jsdom cannot make a trusted event. Never added to outside tests. */
const testPersonEvents = new WeakSet<Event>();
/** Marks `event` as the person's own, as a real press would be (isTrusted). For tests only. */
export function __asPersonEvent<E extends Event>(event: E): E {
  if (process.env.NODE_ENV === "test") testPersonEvents.add(event);
  return event;
}
const isPersonEvent = (e: Event) => ownInput === 0 && (e.isTrusted || (process.env.NODE_ENV === "test" && testPersonEvents.has(e)));
const withModifier = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

/** Keys that are a modifier alone: pressed by themselves they start nothing. */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "CapsLock", "Fn", "FnLock", "NumLock", "ScrollLock"]);
/** The agent panel: input there is the person talking to the agent, not working the page, except controls that navigate. */
const AGENT_PANEL = '[data-testid="agent-dock"], [data-agent-dock-root]';
/** Controls inside the agent panel that trigger a tab navigation (e.g. ResultCard Open button). */
const DOCK_NAV_CONTROL = '[data-testid="agent-result-open"], [data-agent-dock-nav]';
const TEXT_ENTRY = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const elementOf = (t: EventTarget | null) => (typeof Element !== "undefined" && t instanceof Element ? t : null);

function isDockNavControl(target: EventTarget | null): boolean {
  const el = elementOf(target);
  if (el === null) return false;
  return el.closest(DOCK_NAV_CONTROL) !== null || linkTarget(target) !== null;
}

function dockNavTarget(from: EventTarget | null): URL | null {
  const el = elementOf(from);
  const btn = el?.closest('[data-testid="agent-result-open"]');
  if (!btn) return null;
  const itemId = btn.closest("[data-item-id]")?.getAttribute("data-item-id")?.trim();
  if (!itemId) return null;
  return parseHref(appPath(`/i/${encodeURIComponent(itemId)}`));
}

function notePersonKey(event: Event): void {
  if (!isPersonEvent(event)) return;
  const e = event as KeyboardEvent;
  if (MODIFIER_KEYS.has(e.key)) return;
  const el = elementOf(e.target);
  if (el !== null && (el.closest(TEXT_ENTRY) !== null || (el instanceof HTMLElement && el.isContentEditable))) return;
  lastPersonActivitySeq = ++navigationSeq;
}

function notePersonPress(event: Event): void {
  if (!isPersonEvent(event)) return;
  const e = event as MouseEvent;
  if (e.button !== 0) return;
  if (elementOf(e.target)?.closest(AGENT_PANEL) && !isDockNavControl(e.target)) return;
  lastPersonActivitySeq = ++navigationSeq;
}

/** The address a link starts a same-tab navigation to in this app, or null: another origin, a download, another window. */
function linkTarget(from: EventTarget | null): URL | null {
  const link = typeof Element !== "undefined" && from instanceof Element ? from.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) return null;
  const opens = link.getAttribute("target");
  if (opens !== null && opens !== "" && opens !== "_self") return null;
  const url = parseHref(link.href);
  return url !== null && url.origin === locationOrigin() ? url : null;
}

function noteIntent(target: URL, pathOnly: boolean): void {
  const now = Date.now();
  // One press can send both a key and the click it makes: the newer intent stands for both.
  const same = personIntents.findIndex((i) => i.pathOnly === pathOnly && samePath(i.target, target) && sameQuery(i.target, target));
  if (same !== -1) personIntents.splice(same, 1);
  personIntents.push({ target, pathOnly, seq: ++navigationSeq, at: now });
  lastPersonSeq = navigationSeq;
  if (personIntents.length > PERSON_INTENT_MAX) personIntents.shift();
}

function notePersonClick(event: Event): void {
  const e = event as MouseEvent;
  if (!isPersonEvent(e)) {
    // A submit button a script clicks submits its form within this click: that submit is not the person's.
    syntheticActivation = true;
    setTimeout(() => {
      syntheticActivation = false;
    }, 0);
    return;
  }
  if (e.button !== 0 || withModifier(e)) return;
  const target = linkTarget(e.target) ?? dockNavTarget(e.target);
  if (target !== null) noteIntent(target, false);
}

function notePersonSubmit(event: Event): void {
  if (!isPersonEvent(event) || syntheticActivation) return;
  const form = event.target;
  if (typeof HTMLFormElement === "undefined" || !(form instanceof HTMLFormElement)) return;
  const submitter = (event as SubmitEvent).submitter ?? null;
  const method = (submitter?.getAttribute("formmethod") ?? form.getAttribute("method") ?? "get").toLowerCase();
  const opens = submitter?.getAttribute("formtarget") ?? form.getAttribute("target");
  if (method !== "get" || (opens !== null && opens !== "" && opens !== "_self")) return;
  const action = parseHref(submitter?.getAttribute("formaction") ?? form.action ?? "");
  if (action !== null && action.origin === locationOrigin()) noteIntent(action, true);
}

/**
 * Recent navigation requests that are not the bridge's own (`otherRequests`), and those among them that a navigation
 * the person started by hand made (`personRequests`, see PersonIntent): where to, and when (navigationSeq's order).
 */
const otherRequests: { readonly target: URL; readonly seq: number }[] = [];
const personRequests: { readonly target: URL; readonly seq: number }[] = [];
const PERSON_REQUEST_MAX = 16;
let watchingPage = false;
let watchedFetch: typeof fetch | null = null;

/**
 * The bridge's recent pushes whose request Next has not sent yet. Next sends it a moment after the push, so a newer
 * command may already have replaced inFlight by then; that request is still a command's own, not someone else's.
 * Records are retired as soon as their push settles so a no-request push (e.g. fragment-only) never leaves a stale
 * entry behind.
 */
const ownPushes: { readonly target: URL; readonly at: number; readonly nav: InFlightNavigation; ambiguous: boolean }[] = [];
const OWN_PUSH_MAX = 16;
const OWN_PUSH_REQUEST_MS = 5_000;

/** A navigation the person started (request or stateful traversal) that has not yet committed. */
interface PendingPersonNavigation {
  readonly seq: number;
  readonly startViewSeq: number;
  readonly until: number;
}
let personPending: PendingPersonNavigation | null = null;

function retireOwnPush(nav: InFlightNavigation): void {
  for (let i = ownPushes.length - 1; i >= 0; i--) {
    if (ownPushes[i]!.nav === nav) ownPushes.splice(i, 1);
  }
}

function pruneOwnPushes(now: number): void {
  for (let i = ownPushes.length - 1; i >= 0; i--) {
    const p = ownPushes[i]!;
    if (p.nav.outcome !== null || now - p.at > OWN_PUSH_REQUEST_MS) ownPushes.splice(i, 1);
  }
}

/** Whether a navigation the person may have started is still known to be pending. */
function personNavigationPending(): boolean {
  const nav = inFlight;
  if (nav !== null && nav.outcome === null && (nav.lingering === true || otherNavigationSince(nav))) return true;
  if (personPending !== null) {
    if (viewSeq > personPending.startViewSeq || Date.now() >= personPending.until) {
      personPending = null;
      return false;
    }
    return true;
  }
  return false;
}

/** Headers that mark a request with `rsc` as something other than a navigation: a prefetch, a server action, HMR. */
const NOT_NAVIGATION_HEADERS = ["next-router-prefetch", "next-router-segment-prefetch", "next-action", "next-hmr-refresh"];

/**
 * The page a Next navigation request is for, or null when the request is not one. Next asks for a navigation's page
 * with a GET at the page's address plus a `_rsc` parameter, an `rsc` header, and none of the headers that mark a
 * prefetch, server action or HMR refresh; its prefetches also go at low priority, and its connectivity check is a HEAD.
 */
function navigationRequestTarget(input: RequestInfo | URL, init?: RequestInit): URL | null {
  const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
  const headers = new Headers(init?.headers ?? request?.headers);
  if (headers.get("rsc") !== "1" || NOT_NAVIGATION_HEADERS.some((h) => headers.has(h))) return null;
  if ((init?.method ?? request?.method ?? "GET").toUpperCase() !== "GET" || init?.priority === "low") return null;
  const url = parseHref(request ? request.url : input instanceof URL ? input.href : String(input));
  if (url === null || url.origin !== locationOrigin()) return null;
  url.searchParams.delete("_rsc");
  return url;
}

/**
 * Notes a navigation request, and returns the push it is bound to, if any. Bound are only the request that a command's
 * push sent (the oldest of its ownPushes entry; two outstanding pushes to one address bind neither) and the one request
 * Next replays a bound redirected request with (see replayPending). Every other request is someone else's and is noted
 * as such: a request at the pending push's own address included (review of 2fa60de, B1). A request a navigation the
 * person started by hand made (see PersonIntent) is theirs before it is taken for a replay (review of 2fa60de, B3). A
 * request for the address the tab already shows is router.refresh asking for that page again, and is not noted.
 */
interface NavigationRequestMatch {
  readonly nav: InFlightNavigation | null;
  readonly person?: PendingPersonNavigation;
}

function noteNavigationRequest(target: URL | null): NavigationRequestMatch {
  if (target === null) return { nav: null };
  const at = (url: URL | null | undefined) => url != null && samePath(target, url) && sameQuery(target, url);
  const now = Date.now();
  pruneOwnPushes(now);
  const own = ownPushes.filter((p) => at(p.target));
  if (own.length > 0) {
    // Two pushes to one address whose requests are both outstanding cannot be told apart: neither is bound.
    if (own.length > 1) for (const p of own) p.ambiguous = true;
    const first = own[0]!;
    ownPushes.splice(ownPushes.indexOf(first), 1);
    if (!first.ambiguous && first.nav.outcome === null) {
      return { nav: first.nav === inFlight ? first.nav : null };
    }
    // A request that cannot be uniquely attributed prevents both success and discard.
    noteOtherNavigation();
    otherRequests.push({ target, seq: lastOtherNavigationSeq });
    if (otherRequests.length > PERSON_REQUEST_MAX) otherRequests.shift();
    return { nav: null };
  }
  while (personIntents.length > 0 && now - personIntents[0]!.at > PERSON_INTENT_MS) personIntents.shift();
  const intent = personIntents.findIndex((i) => samePath(i.target, target) && (i.pathOnly || sameQuery(i.target, target)));
  const nav = inFlight;
  if (intent === -1 && nav !== null && nav.outcome === null && nav.replayPending === true && at(nav.redirectedTo)) {
    nav.replayPending = false;
    return { nav };
  }
  if (intent === -1 && at(currentUrl())) return { nav: null };
  noteOtherNavigation();
  const seq = lastOtherNavigationSeq;
  otherRequests.push({ target, seq });
  if (otherRequests.length > PERSON_REQUEST_MAX) otherRequests.shift();
  if (intent === -1) return { nav: null };
  personIntents.splice(intent, 1);
  personRequests.push({ target, seq });
  if (personRequests.length > PERSON_REQUEST_MAX) personRequests.shift();
  lastPersonSeq = seq;
  lastPersonNavigationSeq = seq;
  const pending: PendingPersonNavigation = { seq, startViewSeq: viewSeq, until: now + MAX_LINGER_MS };
  personPending = pending;
  return { nav: null, person: pending };
}

// ---------- what Next has committed ----------
/** Next's mark on the history entries its router writes, and the key under which it keeps the view's state there. */
const NEXT_MARK = "__NA";
const NEXT_STATE = "__PRIVATE_NEXTJS_INTERNALS_TREE";

/**
 * A view Next has committed. Next writes history on every commit it renders (its HistoryUpdater: pushState for a push
 * to another address, replaceState otherwise), with its mark and the view's internal state ({tree, renderedSearch}) as
 * a fresh object. That write is what says a navigation committed, and which one.
 *
 * Nothing else is a commit. A history write from the app (or the bridge) makes Next restore a view at the address
 * written, and Next copies its mark and the current entry's state object into that write: it restores the tree in that
 * state, or, at an entry without one (a fragment link made it), keeps the tree of its newest state, which may be a
 * navigation still pending. Either way the restore commits afterwards, as a write of its own. A popstate is not one
 * either: Next restores the entry (one it made) and commits that afterwards, or ignores it (an entry a fragment link
 * made, even on another route). So the address a view shows content for (`route`) is not always the address it was
 * committed at: a restore can commit one view's tree at another's address.
 *
 * Next rebuilds parts of the tree it restores, so a restore commits a tree never seen before: what it shows cannot be
 * read from the tree. The bridge knows it from what made Next restore (see RestoreCause): the tree of the entry state
 * Next restores from, whose route it learned when that tree was committed (see routes). A restore whose cause it did
 * not see, or from a tree it does not know, shows a route it does not know (null).
 *
 * On a page without any mark of Next's (no Next router), each history write and each popstate with state is taken as
 * the commit of its address, which is all there is to go by.
 */
interface NextView {
  /** The address committed: path, query and fragment. */
  readonly href: string;
  /** The address whose content the view shows: path and query; null when not known. */
  readonly route: string | null;
  /** Next's internal state of the view, as it wrote it; null when not known. */
  readonly state: unknown;
  /** Its order among commits (see viewSeq). */
  readonly seq: number;
  /** For a restore: what made Next restore it. Null for a navigation's commit. */
  readonly cause: RestoreCause | null;
}
let nextView: NextView | null = null;
/** Numbers the commits the bridge has seen, so a push can tell a commit after it from one before. */
let viewSeq = 0;
/** Whether the page has shown any mark of Next's: from then on only Next's own writes count as commits. */
let nextMarks = false;
/** The route of each tree Next has committed, newest last: learned at the commit, from where its route is known. */
const routes = new Map<string, string>();
const ROUTES_MAX = 200;

/**
 * A restore Next has yet to commit: a history write of the app's (or the bridge's) with an address, or a popstate with
 * Next's state (a traversal to an entry Next made). The next commit Next makes is that restore, unless it is a push;
 * the newest cause stands for it, should two restores render as one.
 */
interface RestoreCause {
  /** The route of the view restored, from the tree of the state it restores from; null when not known. */
  readonly route: string | null;
  /** When it was seen (see navigationSeq): it drops only a push made before it (see observeCommit). */
  readonly seq: number;
  /** Made by a popstate the person's back or forward caused, not a history write or a close's own traversal. */
  readonly byPerson?: boolean;
}
let restoring: RestoreCause | null = null;
/** Whether a discard is writing history now (see discardPendingNavigation): on a page without Next, its write is its restore. */
let discarding = false;
/**
 * The page the current view was pushed over: the address of the entry Next's last push commit was pushed from
 * (fragment included), or, when the view there was an item view too, the page that one was pushed over. A replace keeps
 * it (the entry behind stays). A traversal to an entry Next made finds it again for an item view's entry (see
 * behindByEntry), and loses it anywhere else. Without the Navigation API, a close shows this page rather than go back
 * (see Traversal).
 */
let pageBehind: string | null = null;
/**
 * The page each item view's entry was pushed over, by the entry's address (fragment included), newest last: a
 * traversal back to that entry shows the item view again, over the same page. Two entries at one address share it: the
 * newest push there decides.
 */
const behindByEntry = new Map<string, string>();
const BEHIND_MAX = 200;
/** The bridge's own writes that carry Next's mark (see discardPendingNavigation): never a commit. */
const ownWrites = new WeakSet<object>();
/** The last commit seen, so a commit seen by two of the bridge's wrappers counts once. */
let lastCommitData: object | null = null;
/** How many of the bridge's history wrappers are running: a write of the app's counts only at the outermost. */
let writeDepth = 0;
let watchedPush: History["pushState"] | null = null;
let watchedReplace: History["replaceState"] | null = null;

/**
 * Watches for navigations that are not the bridge's own, and for every commit of Next's (see NextView). The listener
 * goes on once per tab; the request and history watches go back on whenever something has replaced them since, so the
 * bridge's are outside Next's own patch of the history writes, and see the app's writes as the app made them.
 */
function watchPage(): void {
  if (typeof window === "undefined") return;
  if (typeof globalThis.fetch === "function" && globalThis.fetch !== watchedFetch) {
    const inner = globalThis.fetch;
    const watched = ((input: RequestInfo | URL, init?: RequestInit) => {
      let pushed: InFlightNavigation | null = null;
      let personNav: PendingPersonNavigation | null = null;
      try {
        // Only a request bound to the pending push itself (see noteNavigationRequest), never one an earlier push sent late.
        const match = noteNavigationRequest(navigationRequestTarget(input, init));
        if (match.nav !== null && match.nav === inFlight && match.nav.outcome === null) pushed = match.nav;
        if (match.person !== undefined) personNav = match.person;
      } catch {
        // Never let the watch break a request.
      }
      const response = inner.call(globalThis, input, init);
      if (personNav !== null) {
        const pending = personNav;
        void Promise.resolve(response).then(
          undefined,
          () => {
            if (personPending === pending) personPending = null;
          },
        );
      }
      if (pushed !== null) {
        const nav = pushed;
        // Before Next reads the response: Next commits a redirected page at the address the response ends at.
        void Promise.resolve(response).then(
          (res) => {
            if (!res?.redirected || nav.outcome !== null) return;
            const to = parseHref(res.url);
            if (to === null || to.origin !== locationOrigin()) return;
            to.searchParams.delete("_rsc");
            if (samePath(to, nav.target) && sameQuery(to, nav.target)) return;
            nav.redirectedTo = to;
            nav.replayPending = true;
          },
          () => undefined,
        );
      }
      return response;
    }) as typeof fetch;
    watchedFetch = watched;
    globalThis.fetch = watched;
  }
  if (window.history.pushState !== watchedPush) {
    watchedPush = watchHistoryWrite(window.history.pushState, true);
    window.history.pushState = watchedPush;
  }
  if (window.history.replaceState !== watchedReplace) {
    watchedReplace = watchHistoryWrite(window.history.replaceState, false);
    window.history.replaceState = watchedReplace;
  }
  initView();
  if (watchingPage) return;
  watchingPage = true;
  window.addEventListener("popstate", notePopstate, { capture: true, passive: true });
  window.addEventListener("click", notePersonClick, { capture: true, passive: true });
  window.addEventListener("keydown", notePersonKey, { capture: true, passive: true });
  window.addEventListener("pointerdown", notePersonPress, { capture: true, passive: true });
  window.addEventListener("click", notePersonPress, { capture: true, passive: true });
  window.addEventListener("submit", notePersonSubmit, { capture: true, passive: true });
}

/** The address the tab shows: path and query, without the fragment. */
const locationAddress = () => `${window.location.pathname}${window.location.search}`;
/** The address the tab shows, fragment included. */
const locationHref = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

/** The view Next has committed when the bridge starts watching: the current entry's, as Next wrote it, at its address. */
function initView(): void {
  if (nextView !== null) return;
  const state: unknown = window.history.state;
  const marked = isRecord(state) && state[NEXT_MARK] === true;
  if (marked) nextMarks = true;
  const internals = marked ? (state[NEXT_STATE] ?? null) : null;
  const route = locationAddress();
  learnRoute(internals, route);
  nextView = { href: locationHref(), route, state: internals, seq: viewSeq, cause: null };
}

/** How a history write looked when it was made, before anything below the bridge's wrapper changed it. */
interface HistoryWrite {
  /** It carried Next's mark already: Next's own write, the bridge's, or Next's state passed on by whoever wrote it. */
  readonly marked: boolean;
  /** It gave an address, so Next restores a view there (Next restores only then). */
  readonly url: boolean;
}

function watchHistoryWrite(inner: History["pushState"], pushes: boolean): History["pushState"] {
  return function watchedHistoryWrite(...args: Parameters<History["pushState"]>) {
    let before: unknown = null;
    let from = "";
    let write: HistoryWrite = { marked: false, url: false };
    try {
      before = window.history.state;
      from = locationHref();
      const data: unknown = args[0];
      write = { marked: isRecord(data) && data[NEXT_MARK] === true, url: Boolean(args[2]) };
    } catch {
      // Read for the watch only.
    }
    writeDepth++;
    try {
      inner.apply(window.history, args);
    } finally {
      writeDepth--;
    }
    try {
      noteHistoryWrite(args[0], before, pushes, from, write);
    } catch {
      // Never let the watch break a history write.
    }
  };
}

/**
 * Takes in a history write, just made. One that carried Next's mark is Next's commit unless it is the bridge's own, or
 * Next's state object passed on from the current entry (`before`) rather than a fresh one. Any other write, at the
 * bridge's outermost wrapper, is the app's (or the bridge's): on a page of Next's, Next restores a view at its address,
 * which commits afterwards (see RestoreCause); on a page without Next it is all there is.
 *
 * A wrapper of the bridge's that Next's patch has wrapped since sees an app's write with Next's state already copied in,
 * and cannot tell it from a write that passed Next's state on itself, which Next leaves alone: it takes a write of
 * another object than the entry's state, with an address, for one Next restores. The bridge wraps the writes again,
 * outside Next's patch, as soon as it can (see watchPage), and from then on sees each write as it was made.
 */
function noteHistoryWrite(data: unknown, before: unknown, pushes: boolean, from: string, write: HistoryWrite): void {
  const popstate = watchingPage ? popstateNotSeen() : null;
  if (popstate !== null) notePopstate(popstate);
  const marked = isRecord(data) && data[NEXT_MARK] === true;
  if (marked && write.marked) {
    if (ownWrites.has(data) || data === lastCommitData) return;
    const internals = data[NEXT_STATE];
    if (internals !== undefined && isRecord(before) && before[NEXT_STATE] === internals) {
      if (writeDepth === 0 && write.url && data !== before) noteRestore(routeOfState(before));
      return;
    }
    lastCommitData = data;
    nextMarks = true;
    noteCommit(pushes, internals ?? null, from);
    return;
  }
  if (writeDepth > 0) return;
  if (nextMarks) {
    if (write.url) noteRestore(routeOfState(before));
    return;
  }
  noteCommit(pushes, null, from, discarding ? { route: locationAddress(), seq: navigationSeq } : null);
}

/** Next will restore a view showing `route` (see RestoreCause). */
function noteRestore(route: string | null, byPerson = false): void {
  restoring = { route, seq: navigationSeq, byPerson };
}

/**
 * A commit of Next's at the address the tab now shows; a push's was pushed from the entry at `from`. A push commit is a
 * navigation, to the address the tab shows. Any other is the restore Next was seen to start, if any (on a page without
 * Next, `restored` names it), showing the route of the view it restored, or else a navigation of its own that Next
 * replaced the entry with: at the address of the command push it lands, or of the tree, where that is known.
 */
function noteCommit(pushed: boolean, state: unknown, from: string, restored: RestoreCause | null = null): void {
  const prev = nextView;
  const cause = pushed ? null : (restored ?? restoring);
  restoring = null;
  const here = locationAddress();
  const nav = inFlight;
  const route = pushed
    ? here
    : cause !== null
      ? cause.route
      : nav !== null && nav.outcome === null && hrefAt(locationHref(), nav.target)
        ? here
        : (routeOfState({ [NEXT_STATE]: state }) ?? here);
  learnRoute(state, route);
  const view: NextView = { href: locationHref(), route, state, seq: ++viewSeq, cause };
  if (pushed) {
    pageBehind = prev === null || from === "" ? null : prev.route !== null && isItemAddress(prev.route) ? pageBehind : from;
    if (pageBehind !== null && isItemAddress(here)) {
      behindByEntry.delete(view.href);
      behindByEntry.set(view.href, pageBehind);
      if (behindByEntry.size > BEHIND_MAX) behindByEntry.delete(behindByEntry.keys().next().value!);
    }
  }
  nextView = view;
  if (personPending !== null && view.seq > personPending.startViewSeq) personPending = null;
  if (nav !== null) {
    if (nav.outcome === "landed") noteLaterCommit(nav, view);
    else observeCommit(nav, view);
  }
}

/** The route learned for the tree of a history state's view (see routes); null when it has none, or none is known. */
function routeOfState(state: unknown): string | null {
  const key = isRecord(state) ? treeKey(state[NEXT_STATE]) : null;
  return key === null ? null : (routes.get(key) ?? null);
}

/** Learns the route a committed tree shows, newest last. */
function learnRoute(state: unknown, route: string | null): void {
  const key = treeKey(state);
  if (key === null || route === null) return;
  routes.delete(key);
  routes.set(key, route);
  if (routes.size > ROUTES_MAX) routes.delete(routes.keys().next().value!);
}

/** A view's tree and the query it was rendered with, from Next's internal state, as text; null when there is none. */
function treeKey(state: unknown): string | null {
  if (!isRecord(state) || state.tree === undefined) return null;
  try {
    return JSON.stringify([state.tree, state.renderedSearch ?? null]) ?? null;
  } catch {
    return null;
  }
}

function isItemAddress(address: string): boolean {
  const url = parseHref(address);
  return url !== null && itemRouteId(url) !== null;
}

/** Whether `href` is the address `target`: path, query in any order, and fragment. */
function hrefAt(href: string, target: URL): boolean {
  const at = parseHref(href);
  return at !== null && samePath(at, target) && sameQuery(at, target) && at.hash === target.hash;
}

/**
 * A popstate. One with state is a traversal to an entry Next made: Next restores it, dropping whatever navigation it
 * has pending, so it is a navigation the bridge did not push (a close's own traversal included); Next's commit of it
 * follows, showing the route of the tree in that state. One without state comes from an entry a fragment link made,
 * which Next ignores: following such a link, or a traversal to such an entry, even one on another route. It leaves
 * Next's view and its pending navigation as they were.
 */
/** Popstates already taken in: one can be taken in early, by a history write made while it is dispatched. */
const seenPopstates = new WeakSet<Event>();

/**
 * The popstate being dispatched, when the bridge has not taken it in yet. Listeners on window run in the order added,
 * capture or not, so Next's (added when it hydrated) runs before the bridge's, and React 19 commits a transition
 * started during a popstate at once: Next's restore of a traversed entry writes history before the bridge's listener
 * runs. Taking that popstate in first keeps the order the bridge reads them in: the popstate, then its restore.
 */
function popstateNotSeen(): Event | null {
  const current = (window as { event?: Event }).event;
  return current !== undefined && current.type === "popstate" && !seenPopstates.has(current) ? current : null;
}

function notePopstate(event: Event): void {
  if (seenPopstates.has(event)) return;
  seenPopstates.add(event);
  const state = (event as PopStateEvent).state as unknown;
  const closing = traversal !== null;
  traversal?.onPopstate(state);
  const person = !closing && isPersonEvent(event);
  if (state === null || state === undefined) {
    // A trusted Back/Forward to a fragment entry has null state (Next ignores it), but the person still acted.
    if (person) lastStatelessPopSeq = ++navigationSeq;
    return;
  }
  noteOtherNavigation();
  if (person) {
    lastPersonSeq = navigationSeq;
    lastPersonNavigationSeq = navigationSeq;
    // Next discards the navigation it has pending as this traversal starts (a restore preempts it), though it may
    // commit the restore only once that navigation's request has answered: the push is gone now, and theirs replaced
    // it (review of 97cc558, browser recheck (f)).
    const nav = inFlight;
    if (nextMarks && nav !== null && nav.outcome === null && nav.discard === undefined && !nav.lingering && navigationSeq > nav.seq) {
      nav.outcome = "gone";
      nav.gone = { byPerson: true, at: Date.now(), redirectedAt: null };
      retireOwnPush(nav);
    }
    if (nextMarks) {
      personPending = { seq: navigationSeq, startViewSeq: viewSeq, until: Date.now() + MAX_LINGER_MS };
    }
  }
  pageBehind = isItemAddress(locationAddress()) ? (behindByEntry.get(locationHref()) ?? null) : null;
  if (nextMarks) noteRestore(routeOfState(state), !closing);
  else noteCommit(false, null, "", { route: locationAddress(), seq: navigationSeq });
}

/** Whether Next's view shows the address the tab shows: false after a traversal or a write Next has not committed. */
const shownIsCommitted = () => nextView === null || (nextView.route !== null && nextView.route === locationAddress());

/**
 * The first commit after a push decides it: at the push's address (fragment included) the push landed, anywhere else
 * it is gone, since Next keeps only its newest navigation. A restore is never the push's own commit, even at the push's
 * address (Next restores at the address the tab shows, which may be that one): one Next started after the push drops
 * it; one Next started before it leaves it pending, and decides nothing.
 */
function observeCommit(nav: InFlightNavigation, view: NextView): void {
  if (nav.outcome !== null || view.seq <= nav.startSeq) return;
  if (view.cause !== null) {
    if (view.cause.seq >= nav.seq) goneFor(nav, view);
    return;
  }
  if (lastPersonNavigationSeq > nav.seq || lastPersonActivitySeq > nav.seq || lastStatelessPopSeq > nav.seq) {
    const afterInput = !(lastPersonNavigationSeq > nav.seq);
    // Next started the person's navigation after the push and keeps only its newest: this commit is theirs (or newer),
    // even at the push's address (review of 2fa60de, B1). After a key or press of theirs it may be theirs too (a hotkey
    // to a page Next has cached sends no request), so it is never credited to the push.
    nav.outcome = "gone";
    nav.gone = { byPerson: true, at: Date.now(), redirectedAt: null, ...(afterInput ? { afterInput } : {}) };
    retireOwnPush(nav);
    return;
  }
  if (hrefAt(view.href, nav.target)) {
    nav.outcome = "landed";
    nav.landed = { viewSeq: view.seq, href: view.href, movedOn: false };
    retireOwnPush(nav);
  } else goneFor(nav, view);
}

/**
 * A commit after `nav` landed. Any later commit — even at the same address (e.g. a replace that mounts a modal the
 * push's own commit did not) — means the landing commit is no longer current, so a check that has not passed by then
 * fails at once as drifted (see awaitState and untouched).
 */
function noteLaterCommit(nav: InFlightNavigation, view: NextView): void {
  const landed = nav.landed;
  if (landed === undefined || view.seq <= landed.viewSeq) return;
  landed.movedOn = true;
}

function goneFor(nav: InFlightNavigation, view: NextView): void {
  nav.outcome = "gone";
  retireOwnPush(nav);
  const byPerson = replacedByPerson(nav, view);
  nav.gone = { byPerson, at: Date.now(), redirectedAt: !byPerson && committedAtRedirect(nav, view) ? view.href : null };
}

/**
 * Next committed `nav`'s page at the address the server redirected its own request to, as a navigation (not a
 * restore), with no request of a navigation the person started since the push: the push went there, not to its target.
 */
function committedAtRedirect(nav: InFlightNavigation, view: NextView): boolean {
  const to = nav.redirectedTo;
  const committed = parseHref(view.href);
  if (to === undefined || committed === null || view.cause !== null) return false;
  if (personSince(nav)) return false;
  return samePath(committed, to) && sameQuery(committed, to);
}

/**
 * Whether the view Next committed in place of `nav` is the person's own navigation, judged when it commits: a restore
 * a back or forward of theirs made after the push, or a commit at the address of a request after the push that a
 * navigation they started by hand made (see PersonIntent), or of a request after that one (a redirect theirs led to).
 * The press may come before the push: the request decides, since Next keeps only its newest navigation. A commit
 * elsewhere with no such request (a redirect the push led to, or one Next followed with a request of its own) is not,
 * and neither is a request that came after the commit. Unsure means not: the command then waits and reports the page.
 */
function replacedByPerson(nav: InFlightNavigation, view: NextView): boolean {
  if (view.cause !== null) return view.cause.byPerson === true && view.cause.seq > nav.seq;
  const committed = parseHref(view.href);
  if (committed === null) return false;
  const first = personRequests.find((r) => r.seq > nav.seq);
  if (first === undefined) return false;
  return otherRequests.some((r) => r.seq >= first.seq && samePath(r.target, committed) && sameQuery(r.target, committed));
}

/**
 * A navigation the bridge did not push has started since `nav` was pushed, or the person pressed something that starts
 * one: what Next has pending may be that one, so nothing of `nav`'s is discarded (the bridge never cancels a navigation
 * that may be the person's), and `nav` can no longer succeed (see untouched).
 */
const otherNavigationSince = (nav: InFlightNavigation) =>
  lastOtherNavigationSeq > nav.seq || lastPersonSeq > nav.seq || lastPersonActivitySeq > nav.seq;
/** A key or press of the person's since `nav` was pushed (see lastPersonActivitySeq). */
const activitySince = (nav: InFlightNavigation) => lastPersonActivitySeq > nav.seq;
/** Evidence of the person's own navigation since `nav` was pushed (see lastPersonSeq). */
const personSince = (nav: InFlightNavigation) => lastPersonSeq > nav.seq;

/**
 * Whether `nav`'s window is untouched: from its push until now, nothing but its own request and commit has happened.
 * No navigation request but its own, no press, submit, back or forward of the person's, and no commit at another
 * address since it landed. Only then can a check that passes be credited to it (review of 2fa60de).
 */
const untouched = (nav: InFlightNavigation) =>
  !otherNavigationSince(nav) &&
  lastStatelessPopSeq <= nav.seq &&
  nav.landed?.movedOn !== true &&
  (nav.landed === undefined || nextView === null || nextView.seq === nav.landed.viewSeq);

/**
 * Next committed the person's own navigation in place of `nav` (see replacedByPerson), so `nav` cannot land. A push
 * Next committed elsewhere with no navigation of the person's (an app redirect, say) is not this: its command waits and
 * reports what the page shows.
 */
const personReplaced = (nav: InFlightNavigation) => nav.outcome === "gone" && nav.gone?.byPerson === true;

/**
 * The history traversal a close_modal started, from then until Next has applied it. Next applies a traversal only when
 * its popstate arrives, a moment after it starts (39 ms in the browser, later on a busy tab), and the traversal drops
 * whatever navigation Next has pending then. So while one is outstanding, no command that navigates or closes acts:
 * each waits for it (earlierNavigationOver), and one whose own wait or deadline runs out first is refused with nothing
 * changed, since its push could be dropped.
 *
 * The traversal is owned apart from its command, which may have been answered long before (it timed out, or its run
 * was stopped). It ends only when it is known to have been applied, or known not to happen, never on a timer: a later
 * back would undo whatever had acted meanwhile.
 *
 * A close goes back only with the Navigation API (Chrome, Edge, Firefox 147 and Safari 26.2 on), the one way to know
 * which entry a traversal reached: by its key, to the entry the item view was opened from (navigation.traverseTo), the
 * nearest earlier one at another address, so an entry only a fragment change made is passed over. It is applied when
 * that traversal commits there and its popstate has come at that entry, both told by the entry's key, never by its
 * address (the page may rewrite the address on currententrychange, before popstate). A traversal that has committed
 * there without a popstate (the page stopped it) is taken as applied a second later, while the tab is still at that
 * entry. One that throws, is cancelled, or commits anywhere else, does not happen. Entries added meanwhile (a fragment
 * change, say) change nothing: the key names the entry.
 *
 * Without the API a popstate does not say which entry it came from, so a close never goes back: it shows the page the
 * item view was opened over (see pageBehind) with a replace navigation of its own that Next is seen to commit. That
 * replace takes the item view's entry: the entries before it stay. Back from there reaches the entry before the item
 * view's: the page it was opened over again when it was opened from there, or an entry a fragment link made on the item
 * view, where Next ignores the traversal and keeps showing the page under that entry's item address, or the item view's
 * own entry, where Next shows the item view again (over the same page, see behindByEntry). Forward returns to the page
 * the close showed. Each of those is a state the bridge reads as it is: nothing open where no item view is mounted,
 * and an item view open again where Next restores one.
 *
 * Once applied at an entry Next made, the item view the back left is remembered until it has unmounted (see leftItem),
 * so a later close never takes that view for one still open and goes back again. At an entry a fragment link made, Next
 * ignores the traversal and keeps showing the item view: the close then shows the page at that address instead (see
 * viewBehindAddress). At an entry Next made, Next may restore the item view there too (a discard restored it at that
 * entry before): the close then shows the page at that address the same way (see viewAfterBack).
 */
type TraversalOutcome = "applied" | "not_applied";
interface Traversal {
  /** The item the modal showed when the traversal started. */
  readonly fromItem: string | null;
  /** Set once it has been applied at the entry it was meant for. */
  applied: boolean;
  /** Once applied: whether that entry is one Next made (it has history state), so that Next applies the traversal. */
  reachedNextEntry: boolean;
  /** The newest commit when its popstate came (see viewSeq): Next's restore of the entry is a later one. */
  popSeq: number;
  /** Applied without its popstate (the page stopped it): Next has not seen it, and restores nothing. */
  recovered: boolean;
  /** Resolves when ownership ends: applied, or known not to happen. */
  readonly done: Promise<TraversalOutcome>;
  /** Called with each popstate while it is outstanding. */
  readonly onPopstate: (state: unknown) => void;
}
let traversal: Traversal | null = null;

/**
 * The item a close's back has left, from when the back was applied until its view is gone, and the newest commit when
 * the back's popstate came. Next unmounts that view a moment later (much later on a busy tab), and until then no close
 * may take it for an item still open: going back again would leave the page the back reached. See leftViewShown.
 */
let leftItem: { readonly id: string; readonly seq: number } | null = null;

/** The item whose route a view shows, if any. */
function itemOfRoute(route: string | null): string | null {
  const url = route === null ? null : parseHref(route);
  return url === null ? null : itemRouteId(url);
}

/**
 * Whether the item view a close's back has left is still shown somewhere other than that item's own route. It is
 * forgotten once that view is gone (any later navigation by Next unmounts it), once the tab shows that item's own
 * route (the back reached another entry of the same item, whose view stays), or once Next has committed that item's
 * view since the back (it restored the item view at the entry the back reached: the view stays, see viewAfterBack). A
 * navigation meanwhile does not forget it: the view on screen is still the one going away.
 */
function leftViewShown(): boolean {
  const left = leftItem;
  if (left === null) return false;
  const here = parseHref(locationAddress());
  const restored = nextView !== null && nextView.seq > left.seq && itemOfRoute(nextView.route) === left.id;
  if (restored || mountedItemView(left.id) !== "modal" || (here !== null && itemRouteId(here) === left.id)) {
    leftItem = null;
    return false;
  }
  return true;
}

/**
 * Whether the item view shown belongs to another address than the one the tab shows: the modal shows an item, and the
 * address is not that item's route. Next commits an item view only at its item's route and unmounts it with any other
 * navigation, so this means Next has not committed the address the tab shows: a traversal reached an entry a fragment
 * link made, which Next ignores. Going back from here would go back from that entry, not from the item view; showing
 * the page at the address the tab shows (a replace navigation there) closes the view instead.
 */
function viewBehindAddress(): boolean {
  const shown = modalItemId();
  if (shown === null || typeof window === "undefined") return false;
  const at = parseHref(locationAddress());
  return at !== null && itemRouteId(at) !== shown;
}

/**
 * What a close's applied back shows, once Next has committed its restore of the entry it reached (at an entry Next
 * made; at any other there is nothing to wait for): "closed" when no item view is mounted; "open" when that entry is an
 * item route showing its own item view; "behind" when an item view is shown over the address of an entry that is not
 * its own, and the view Next committed there is that item's, or one the bridge does not know (Next restored the item
 * view at that entry, which a discard had written there, or never saw the back): showing the page at that address
 * closes it. Null while Next has committed a view without the item, and the item view is still going away.
 */
function viewAfterBack(t: Traversal): "closed" | "open" | "behind" | null {
  if (t.reachedNextEntry && !t.recovered && viewSeq <= t.popSeq) return null;
  const shown = modalItemId();
  if (shown === null && !isItemModalOpen()) return "closed";
  const here = parseHref(locationAddress());
  const id = here === null ? null : itemRouteId(here);
  if (id !== null && shown === id) return "open";
  const route = nextView?.route ?? null;
  if (route === null || (shown !== null && itemOfRoute(route) === shown)) return "behind";
  return null;
}

/** The parts of the Navigation API the close uses; older browsers have none of it. */
interface NavigationEntryLike {
  readonly key: string;
  readonly index: number;
  readonly url: string | null;
  readonly sameDocument: boolean;
}
interface NavigationLike {
  readonly currentEntry: NavigationEntryLike | null;
  entries(): NavigationEntryLike[];
  traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> };
}
function navigationApi(): NavigationLike | null {
  if (typeof window === "undefined") return null;
  const nav = (window as unknown as { navigation?: Partial<NavigationLike> | null }).navigation;
  return nav && typeof nav.traverseTo === "function" && typeof nav.entries === "function" && "currentEntry" in nav ? (nav as NavigationLike) : null;
}

/** The item the modal shows, if any. */
function modalItemId(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector('[data-testid="item-modal"] [data-testid="item-modal-body"]')?.getAttribute("data-item-id") ?? null;
}

/**
 * The entry before `current` that the item view was opened from: the nearest earlier one at another address, so an
 * entry that only a fragment change made is passed over.
 */
function entryBefore(entries: readonly NavigationEntryLike[], current: NavigationEntryLike): NavigationEntryLike | undefined {
  const withoutHash = (url: string | null) => (url === null ? null : url.replace(/#.*$/, ""));
  const here = withoutHash(current.url);
  for (let i = current.index - 1; i >= 0; i--) {
    const entry = entries.find((e) => e.index === i);
    if (!entry) return undefined;
    if (here === null || withoutHash(entry.url) !== here) return entry;
  }
  return undefined;
}

/** How long a traversal that has committed waits for its popstate before it is taken as applied without one. */
const TRAVERSAL_POPSTATE_MS = 1000;

/** Starts going back from the item view to `target`, and owns the traversal from now on (see Traversal). */
function startTraversal(api: NavigationLike, target: NavigationEntryLike): Traversal {
  let resolve!: (outcome: TraversalOutcome) => void;
  const done = new Promise<TraversalOutcome>((r) => (resolve = r));
  let ended = false;
  let recovery: ReturnType<typeof setTimeout> | null = null;
  // Ownership ends a task after the popstate that applied it, never inside its dispatch: Next restores the entry in its
  // own popstate listener, which may run after the bridge's, and a push made before that restore would be dropped.
  const end = (outcome: TraversalOutcome, reachedState?: unknown, recovered = false) => {
    if (ended) return;
    ended = true;
    if (recovery !== null) clearTimeout(recovery);
    if (outcome === "applied") {
      t.applied = true;
      t.recovered = recovered;
      t.reachedNextEntry = reachedState !== null && reachedState !== undefined;
      // Next goes on to unmount the view only at an entry it made; at one a fragment link made, the view stays.
      if (t.fromItem !== null && t.reachedNextEntry) leftItem = { id: t.fromItem, seq: t.popSeq };
    }
    setTimeout(() => {
      if (traversal === t) traversal = null;
      resolve(outcome);
    }, 0);
  };
  /** The tab is at the entry the traversal is for, whatever its address has become. */
  const atTarget = () => {
    try {
      return api.currentEntry?.key === target.key;
    } catch {
      return false;
    }
  };
  let popped = false;
  let poppedState: unknown = null;
  let committed = false;
  const t: Traversal = {
    fromItem: modalItemId(),
    applied: false,
    reachedNextEntry: false,
    popSeq: viewSeq,
    recovered: false,
    done,
    onPopstate: (state) => {
      // The traversal's own popstate is the one at its entry, told by the entry's key: the browser makes that entry
      // the current one before any popstate listener runs. Any other is not its own: a fragment link followed meanwhile
      // adds an entry of its own.
      if (popped || !atTarget()) return;
      popped = true;
      poppedState = state;
      t.popSeq = viewSeq;
      if (committed) end("applied", state);
    },
  };
  traversal = t;
  let going: { committed: Promise<unknown>; finished: Promise<unknown> };
  try {
    going = api.traverseTo(target.key);
  } catch {
    end("not_applied");
    return t;
  }
  void Promise.resolve(going.finished).catch(() => undefined);
  void Promise.resolve(going.committed).then(
    () => {
      if (!atTarget()) return end("not_applied");
      committed = true;
      if (popped) return end("applied", poppedState);
      // Committed, and its popstate is still to come, or the page stopped it: a moment later, still at that entry, it
      // has happened without one.
      recovery = setTimeout(() => {
        recovery = null;
        if (popped) return;
        if (!atTarget()) return end("not_applied");
        t.popSeq = viewSeq;
        end("applied", window.history.state, true);
      }, TRAVERSAL_POPSTATE_MS);
    },
    () => end("not_applied"),
  );
  return t;
}

type TraversalWait = "over" | "cancelled" | "expired" | "timeout";

/** Waits for `t` to end, within the command's own wait and deadline, and no longer than its run lasts. */
function traversalOver(t: Traversal, limits: VerifyLimits): Promise<TraversalWait> {
  return new Promise<TraversalWait>((resolve) => {
    const until = limits.expiresAt === null ? limits.waitUntil : Math.min(limits.waitUntil, limits.expiresAt);
    const done = (outcome: TraversalWait) => {
      clearTimeout(timer);
      limits.signal?.removeEventListener("abort", onStop);
      resolve(outcome);
    };
    const onStop = () => done("cancelled");
    const timer = setTimeout(() => done(pastDeadline(limits.expiresAt) ? "expired" : "timeout"), Math.max(0, until - Date.now()));
    if (limits.signal?.aborted) return done("cancelled");
    limits.signal?.addEventListener("abort", onStop, { once: true });
    void t.done.then(() => done("over"));
  });
}

/** Polls until `holds` is false, within the command's wait and deadline, and no longer than its run lasts. */
async function waitWhile(holds: () => boolean, limits: VerifyLimits): Promise<TraversalWait> {
  for (;;) {
    if (!holds()) return "over";
    if (limits.signal?.aborted) return "cancelled";
    if (pastDeadline(limits.expiresAt)) return "expired";
    if (Date.now() >= limits.waitUntil) return "timeout";
    await pause(VERIFY_POLL_MS, limits.signal);
  }
}

/** What an earlier command still owns, which a command that navigates or closes waits out before it acts. */
type EarlierNavigation = { readonly waited: TraversalWait; readonly on: "traversal" | "discard" | null };

/** Whether an earlier command owns a navigation Next has yet to settle (see earlierNavigationOver). */
const earlierNavigationOwned = () => traversal !== null || discardOutstanding();
/**
 * Nothing to wait for. A command that finds nothing owned goes on in the same task it was received in, never after an
 * await: a close received just before another command starts its traversal before that one can act.
 */
const NOTHING_EARLIER: EarlierNavigation = { waited: "over", on: null };

/**
 * Waits until no earlier command owns a navigation Next has yet to settle: a close's traversal (see Traversal), or a
 * discard Next has not been seen to commit (see discardPendingNavigation). Acting before then, the command's own push
 * could be dropped by that traversal, or a commit of that discard taken for its push's.
 */
async function earlierNavigationOver(limits: VerifyLimits): Promise<EarlierNavigation> {
  for (;;) {
    const t = traversal;
    if (t !== null) {
      const waited = await traversalOver(t, limits);
      if (waited !== "over") return { waited, on: "traversal" };
      continue;
    }
    if (discardOutstanding()) {
      const waited = await waitWhile(discardOutstanding, limits);
      if (waited !== "over") return { waited, on: "discard" };
      continue;
    }
    return { waited: "over", on: null };
  }
}

/** Waits `ms`, or until `signal` aborts if that comes first. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** `dropped`: Next committed the person's own navigation in place of the command's push, so it cannot land (personReplaced). */
type VerifyOutcome = "matched" | "superseded" | "dropped" | "redirected" | "expired" | "cancelled" | "timeout" | "drifted";
interface VerifyLimits {
  readonly waitUntil: number;
  readonly expiresAt: number | null;
  /** Aborted when the run is stopped or has ended (ClientCommandMeta.signal). */
  readonly signal?: AbortSignal;
}

const FALLBACK_ORIGIN = "http://stash.local";

function locationOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
    ? window.location.origin
    : FALLBACK_ORIGIN;
}

function parseHref(href: string): URL | null {
  try {
    return new URL(href, locationOrigin());
  } catch {
    return null;
  }
}

/**
 * The page as far as Next is concerned: the route of the view it has committed (see NextView), which is the address the
 * tab shows except after a traversal or a history write Next has not committed. Arrival and the board filters apply to
 * are judged by it.
 */
function currentUrl(): URL | null {
  if (typeof window === "undefined") return null;
  return parseHref(nextView?.route ?? locationAddress());
}

function displayLocation(url: URL | null): string | null {
  return url ? `${url.pathname}${url.search}` : null;
}

/** The tab's address with its fragment. */
function displayAddress(): string | null {
  return typeof window === "undefined" ? null : locationHref();
}

function normalizePathname(pathname: string): string {
  let out = pathname;
  try {
    out = decodeURIComponent(pathname);
  } catch {
    // Keep the raw path when it is not valid percent-encoding.
  }
  return out.length > 1 ? out.replace(/\/+$/, "") || "/" : out;
}

/** normalizePathname with runs of slashes made one, as the server routes them: for deciding what a path is. */
const collapsedPath = (pathname: string) => normalizePathname(pathname).replace(/\/{2,}/g, "/");

const workspaceOf = (pathname: string) => /^\/w\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1] ?? null;

/** Same serialized path in the same workspace: encoded separators (%2F) and trailing slashes are distinct. */
function samePath(actual: URL, expected: URL): boolean {
  return workspaceOf(actual.pathname) === workspaceOf(expected.pathname) && actual.pathname === expected.pathname;
}

/**
 * Every requested query parameter is present with the same values, a repeated key's values in the same order: pages
 * read the first value (?q=Synthetic&q=Warm searches for Synthetic), so ?q=Warm&q=Synthetic is another address. Next's
 * internal `_rsc` cache-buster is ignored on both sides.
 */
function paramsInclude(actual: URLSearchParams, expected: URLSearchParams): boolean {
  for (const key of new Set(expected.keys())) {
    if (key === "_rsc") continue;
    const a = actual.getAll(key);
    const e = expected.getAll(key);
    if (a.length !== e.length || a.some((v, i) => v !== e[i])) return false;
  }
  return true;
}

/** The filter state the agent reads back as context (parseSearchQuery). */
function filterState(url: URL): Record<string, unknown> {
  const parsed = parseSearchQuery(url.search) ?? {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(parsed).sort()) {
    const value = (parsed as Record<string, unknown>)[key];
    out[key] = Array.isArray(value) ? [...value].sort() : value;
  }
  return out;
}

function clampVerifyMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_NAVIGATION_VERIFY_MS;
  return Math.max(0, Math.min(MAX_NAVIGATION_VERIFY_MS, Math.floor(ms)));
}

const pastDeadline = (expiresAt: number | null) => expiresAt !== null && Date.now() >= expiresAt;

/**
 * Polls until `matches` holds, a newer navigation command starts, the command's deadline passes or the wait runs out.
 * The deadline, then supersession, are checked before the state, so a state that a newer command (or a late frame)
 * produced is never reported as this command's success. The first check runs after a frame, so an instant or
 * already-true state succeeds even with a zero wait. A command whose own push (`own`) the person's navigation replaced
 * fails as soon as theirs lands (personReplaced), instead of waiting out the rest of its time: the push cannot land.
 */
async function awaitState(matches: () => boolean, epoch: number, limits: VerifyLimits, own: InFlightNavigation | null = null): Promise<VerifyOutcome> {
  await nextFrame();
  for (;;) {
    // Expiry is final: neither a newer command nor a replacement seen only afterwards turns it into a stale answer
    // (review of 97cc558, WARN 3). The newer command still owns its push: settle leaves a newer one's alone.
    if (pastDeadline(limits.expiresAt)) return "expired";
    if (epoch !== navigationEpoch) return "superseded";
    if (limits.signal?.aborted) return "cancelled";
    if (own !== null) {
      const decided = ownVerdict(own, limits);
      if (decided !== null) return decided;
      // A check passes for the push only in an untouched window (review of 2fa60de): never on what came after it.
      if (untouched(own) && matches()) return "matched";
    } else if (matches()) return "matched";
    if (Date.now() >= limits.waitUntil) return "timeout";
    await pause(VERIFY_POLL_MS, limits.signal);
  }
}

/** Gives the workspace context a moment to publish the post-navigation revision for the ack. */
async function settleRevision(beforeRev: number, readRevision: () => number): Promise<void> {
  for (let i = 0; i < 3 && readRevision() === beforeRev; i++) await nextFrame();
}

/**
 * awaitState, then the revision wait, then every check again: the frames the revision takes are enough for a newer
 * command to start, for the deadline to pass or for the page to move on, and any of those turns success into failure.
 */
async function confirmState(
  matches: () => boolean,
  epoch: number,
  limits: VerifyLimits,
  beforeRev: number,
  readRevision: () => number,
  own: InFlightNavigation | null = null,
): Promise<VerifyOutcome> {
  const outcome = await awaitState(matches, epoch, limits, own);
  if (outcome !== "matched") return outcome;
  await settleRevision(beforeRev, readRevision);
  if (pastDeadline(limits.expiresAt)) return "expired";
  if (epoch !== navigationEpoch) return "superseded";
  if (limits.signal?.aborted) return "cancelled";
  if (own !== null) {
    const decided = ownVerdict(own, limits);
    if (decided !== null) return decided;
    if (!untouched(own)) return "drifted";
    // A page may replace its own address a moment after it lands (a mount effect): hold the success until the page
    // has been quiet, and let any navigation started meanwhile commit first (Chromium run at 2fa60de, (g)).
    await quietAfterLanding(own);
    if (pastDeadline(limits.expiresAt)) return "expired";
    if (epoch !== navigationEpoch) return "superseded";
    if (limits.signal?.aborted) return "cancelled";
    const after = ownVerdict(own, limits);
    if (after !== null) return after;
    if (!untouched(own)) return "drifted";
  }
  return matches() ? "matched" : "drifted";
}

/** The quiet window after a match: two frames and a macrotask, capped (see quietAfterLanding). */
const QUIET_CAP_MS = 100;
/** How long a navigation started in the quiet window is given to commit before its command answers drifted. */
const QUIET_COMMIT_MS = 100;

/**
 * Waits out the quiet window after `own`'s check passed: two animation frames and a macrotask, at most QUIET_CAP_MS.
 * A navigation that started in it (a request that is not the push's, or a press of the person's) is then given up to
 * QUIET_COMMIT_MS to commit, so the failure reports where it went.
 */
async function quietAfterLanding(own: InFlightNavigation): Promise<void> {
  const quiet = (async () => {
    await nextFrame();
    await nextFrame();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  })();
  await Promise.race([quiet, pause(QUIET_CAP_MS)]);
  if (untouched(own)) return;
  const until = Date.now() + QUIET_COMMIT_MS;
  while (own.landed?.movedOn !== true && own.outcome === "landed" && Date.now() < until) await pause(VERIFY_POLL_MS);
}

/**
 * What the window of a command's own push (`own`) has already decided, before any check: "dropped" when the person's
 * navigation took its place, or came after it was decided (with known evidence of theirs the answer is `superseded`,
 * before any other); "redirected" when Next committed its redirected page; "drifted" when the page moved to another
 * address after it landed. Null: nothing yet.
 */
function ownVerdict(own: InFlightNavigation, limits: VerifyLimits): VerifyOutcome | null {
  if (personReplaced(own) && own.gone!.at < limits.waitUntil) return "dropped";
  if (own.outcome !== null && (personSince(own) || lastStatelessPopSeq > own.seq)) return "dropped";
  // The push's own request was redirected and Next committed the page there: it cannot land (review of 2d841a9).
  if (own.outcome === "gone" && own.gone?.redirectedAt != null) return "redirected";
  // It landed, but the page has moved to another address since: no later check can pass for it. After a key or press
  // of the person's, that move may be theirs.
  if (own.landed?.movedOn === true) return activitySince(own) ? "dropped" : "drifted";
  return null;
}

interface NavigationStart {
  readonly options?: { scroll?: boolean };
  /** Replace the current entry (router.replace) rather than push one. */
  readonly replace?: boolean;
  /** The item the address shows in the modal; by default read from an item route. */
  readonly itemId?: string | null;
  /** The command's turn, when it claimed one before an await. */
  readonly turn?: number;
}

/**
 * Pushes a command's navigation and makes it the newest one: older commands still waiting are superseded. A router call
 * that throws has pushed nothing, so the command has not acted: everything is as it was, and the error goes to the
 * command (a client_error), never past it.
 */
function startNavigation(router: CommandRouterLike, target: string, expected: URL, start: NavigationStart = {}): number {
  watchPage();
  const before = { epoch: navigationEpoch, newestActed, inFlight, ownPushes: ownPushes.length };
  const epoch = act(start.turn ?? claimTurn());
  const nav: InFlightNavigation = {
    epoch,
    target: expected,
    itemId: start.itemId !== undefined ? start.itemId : itemRouteId(expected),
    seq: ++navigationSeq,
    startSeq: viewSeq,
    outcome: null,
  };
  inFlight = nav;
  const requested = parseHref(target);
  if (requested !== null) {
    const now = Date.now();
    pruneOwnPushes(now);
    ownPushes.push({ target: requested, at: now, nav, ambiguous: false });
    if (ownPushes.length > OWN_PUSH_MAX) ownPushes.shift();
  }
  try {
    if (start.replace === true && router.replace) {
      if (start.options) router.replace(target, start.options);
      else router.replace(target);
    } else if (start.options) router.push(target, start.options);
    else router.push(target);
  } catch (err) {
    navigationEpoch = before.epoch;
    newestActed = before.newestActed;
    if (inFlight === nav) inFlight = before.inFlight;
    if (requested !== null && ownPushes.length > before.ownPushes) ownPushes.pop();
    throw err;
  }
  return epoch;
}

const sameAddress = (a: URL, b: URL) => samePath(a, b) && sameQuery(a, b);

/** What became of a command's push when the command had its answer (see settle). */
interface Settlement {
  /** The push was kept, not discarded: what Next has pending may be another navigation's, so it may still land. */
  readonly kept: boolean;
  /** The push was discarded, and is still owned until Next commits the view restored in its place. */
  readonly discarded: InFlightNavigation | null;
}
const SETTLED: Settlement = { kept: false, discarded: null };

/**
 * The command that pushed `epoch` has its answer: its navigation no longer counts as its own. After a wait that failed
 * (timeout, expired, drifted, or the run stopped) with the push still pending, Next may still be loading it (it has no
 * navigation timeout), so it is discarded at once: a command acknowledged as failed, or of a run that was stopped,
 * cannot land afterwards. A push Next has already committed, or dropped for something else, has nothing left to
 * discard. A superseded command's push is already a newer one's to settle, or gone.
 *
 * If another navigation has started since the push (the person followed a link, used a hotkey or form that navigates,
 * or went back), what Next has pending may be that one, so nothing is discarded: the push is kept, still tracked, and
 * the failure ack says it may still land. A key or click that starts no navigation changes nothing here.
 */
function settle(epoch: number, outcome: VerifyOutcome): Settlement {
  const nav = inFlight;
  if (nav === null || nav.epoch !== epoch) return SETTLED;
  // Already handed over: discarded by a newer command, or kept.
  if (nav.discard !== undefined || nav.lingering) return SETTLED;
  const failed = outcome !== "matched" && outcome !== "superseded";
  if (!failed || nav.outcome !== null) {
    retireOwnPush(nav);
    inFlight = null;
    return SETTLED;
  }
  // The bridge never cancels a navigation that may be the person's: with any other navigation, or a press of theirs
  // that starts one, since the push, what Next has pending may be theirs (review of 2fa60de, B3).
  if (otherNavigationSince(nav)) {
    // Still tracked, so a later close or page open does not report a state this push may yet undo.
    nav.lingering = true;
    forgetWhenSettled(nav);
    return { kept: true, discarded: null };
  }
  discardPendingNavigation(nav);
  forgetWhenSettled(nav);
  return { kept: false, discarded: nav };
}

/**
 * What became of a command's push, as its answer reports it. `committed`: Next committed it (whatever the page did
 * after). `discarded`: the bridge discarded it, and Next has been seen to commit the view restored in its place, so it
 * cannot land. `dropped`: Next committed something else first, or a newer command's push took its place, so it cannot
 * land. `uncertain`: it may still land: it was kept for a navigation of the person's, or its discard has not been seen
 * to take, or the view restored in its place was not known.
 */
type PushFate = "committed" | "discarded" | "dropped" | "uncertain";

function pushFate(nav: InFlightNavigation): PushFate {
  if (nav.outcome === "landed") return "committed";
  if (nav.discard !== undefined) return discardSeen(nav) ? "discarded" : "uncertain";
  if (nav.outcome === "gone") return "dropped";
  if (nav.lingering || inFlight === nav) return "uncertain";
  return "dropped";
}

/**
 * The fate of a command's own push once its command has settled it: a discard Next has not committed yet is given a
 * moment (whether the run was stopped or not) before it is reported as one the push may survive.
 */
async function pushFateAfter(nav: InFlightNavigation | null, settled: Settlement): Promise<PushFate | null> {
  if (nav === null) return null;
  if (settled.discarded === nav && nav.discard?.sure === true) {
    const until = Date.now() + DISCARD_CONFIRM_MS;
    while (nav.outcome === null && Date.now() < until) await pause(VERIFY_POLL_MS);
  }
  return pushFate(nav);
}

/** A discard of `nav` that Next has committed, and that restored a known view in its place. */
const discardSeen = (nav: InFlightNavigation) => nav.outcome === "gone" && nav.discard?.sure === true;

const mayLand = (yes: boolean) => (yes ? { mayStillLand: true } : {});

/** A failure's details on its command's push (see PushFate). */
const pushDetails = (fate: PushFate | null) => (fate === null ? {} : { push: fate, ...mayLand(fate === "uncertain") });

/** A failure's sentence on its command's push (see PushFate). */
function pushSentence(fate: PushFate | null): string {
  switch (fate) {
    case "committed":
      return " Next committed the navigation, but the page did not stay as requested.";
    case "discarded":
      return " The navigation was discarded, so it cannot land later.";
    case "dropped":
      return " The navigation did not land: another one took its place.";
    case "uncertain":
      return " The navigation may still land.";
    default:
      return "";
  }
}

/** In a failure: the address the tab shows, where Next's view is at another (see shownIsCommitted). */
const shownElsewhere = () => (typeof window === "undefined" || shownIsCommitted() ? {} : { shownAddress: locationHref() });

function itemRouteId(url: URL): string | null {
  return /^\/i\/([^/]+)$/.exec(normalizePathname(unscopedPath(url.pathname)))?.[1] ?? null;
}

/**
 * A command's navigation that Next may still have pending: one it has not been seen to commit, or to drop for something
 * else. A kept or discarded one that has settled since is forgotten here.
 */
function pendingNavigation(): InFlightNavigation | null {
  const nav = inFlight;
  if (nav === null) return null;
  if (nav.outcome !== null) {
    if (nav.lingering || nav.discard !== undefined) inFlight = null;
    return null;
  }
  return nav;
}

/** The same query parameters with the same values, in any order. */
const sameQuery = (a: URL, b: URL) => paramsInclude(a.searchParams, b.searchParams) && paramsInclude(b.searchParams, a.searchParams);

/** A discard Next has not been seen to commit yet. */
function discardOutstanding(): boolean {
  const nav = inFlight;
  return nav !== null && nav.discard !== undefined && nav.outcome === null;
}

/** How long a kept or discarded push is still tracked: past this, it is taken as gone. */
const MAX_LINGER_MS = 60_000;

/**
 * Tracks a kept or discarded push until Next is seen to commit it or something else, and then stops tracking it, so a
 * later command never reports as pending a push that has settled.
 */
function forgetWhenSettled(nav: InFlightNavigation): void {
  const until = Date.now() + MAX_LINGER_MS;
  const tick = () => {
    if (inFlight !== nav) return;
    if (nav.outcome !== null || Date.now() >= until) {
      inFlight = null;
      return;
    }
    setTimeout(tick, VERIFY_POLL_MS * 4);
  };
  setTimeout(tick, VERIFY_POLL_MS * 4);
}

/**
 * Makes Next drop a navigation it has not committed, and keep the view it has. A history write from the app is synced
 * to Next as a restore at the address written, which drops whatever Next has pending: Next restores the view whose
 * state it finds in the current entry, but at an entry without one (a fragment link made it) it keeps the tree of its
 * newest state, which is the pending navigation's, and so would still render that navigation, under the restored
 * address. So the state of the view Next has committed is first written into the entry, with Next's mark, which makes
 * Next leave that write alone; the replace that follows then restores exactly that view. Both writes keep the address
 * the tab shows, fragment included: the person stays on the entry they are on. That replace is what makes Next restore
 * (see RestoreCause), so Next's commit of the restored view is never taken for the push's own, even at the push's
 * address: it settles `nav` as gone (see observeCommit). Until then the discard is still owned.
 *
 * Without a view of Next's known (no state of it seen), only the address is restored, and the discard is not sure.
 */
function discardPendingNavigation(nav: InFlightNavigation | null): void {
  if (nav !== null) retireOwnPush(nav);
  const href = locationHref();
  const committed = nextMarks && nextView !== null && isRecord(nextView.state) ? nextView.state : null;
  if (committed !== null) {
    const own: Record<string, unknown> = { ...customHistoryState(), [NEXT_MARK]: true, [NEXT_STATE]: committed };
    ownWrites.add(own);
    window.history.replaceState(own, "", href);
  }
  if (nav !== null) nav.discard = { sure: committed !== null || !nextMarks };
  discarding = true;
  try {
    window.history.replaceState(customHistoryState(), "", href);
  } finally {
    discarding = false;
  }
}

/** The current entry's state without Next's part, which Next copies in again; null when nothing else is left. */
function customHistoryState(): Record<string, unknown> | null {
  const state: unknown = window.history.state;
  if (!isRecord(state)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) if (key !== NEXT_MARK && key !== NEXT_STATE) out[key] = value;
  return Object.keys(out).length > 0 ? out : null;
}

function isItemModalOpen(): boolean {
  return typeof document !== "undefined" && document.querySelector('[data-testid="item-modal"]') !== null;
}

/** How item `id` is shown now: inside the item modal, as the item page, or not at all. */
function mountedItemView(id: string): "modal" | "page" | null {
  if (typeof document === "undefined") return null;
  const esc = escapeAttr(id);
  if (document.querySelector(`[data-testid="item-modal"] [data-testid="item-modal-body"][data-item-id="${esc}"]`)) return "modal";
  if (!isItemModalOpen() && document.querySelector(`[data-testid="item-page"][data-item-id="${esc}"]`)) return "page";
  return null;
}

/** The command's own push was dropped: Next committed the person's own navigation in its place (personReplaced). */
function droppedFailure(what: string, expected: string | null, fate: PushFate | null, nav: InFlightNavigation | null): ClientCommandAckPayload {
  const push = fate ?? "dropped";
  if (nav?.gone?.afterInput === true || (push === "committed" && nav !== null && !personSince(nav))) {
    // Only a key or press of the person's is known: the navigation that followed may be theirs or the push's.
    return failure("superseded", `The person pressed a key or clicked while the push for ${what} was pending, and the page changed after; that may be their navigation, so the push is not confirmed. Check the page before you send it again.`, {
      ...(expected !== null ? { expected } : {}),
      actual: displayLocation(currentUrl()),
      ...(fate !== null ? { push: fate } : {}),
    });
  }
  const sentence =
    push === "committed"
      ? `The person navigated after the push for ${what} landed, before it was confirmed.`
      : `Another navigation took the place of the push for ${what} before it was confirmed.`;
  return failure("superseded", `${sentence}${pushSentence(push)}`, {
    ...(expected !== null ? { expected } : {}),
    actual: displayLocation(currentUrl()),
    ...pushDetails(push),
  });
}

/** The server redirected the command's own push, and Next committed the page at the address it was redirected to. */
/** `nav`'s gone.redirectedAt is the address Next committed the redirected page at, which the page may since have left. */
function redirectedFailure(what: string, expected: string | null, nav: InFlightNavigation | null): ClientCommandAckPayload {
  const to = nav?.gone?.redirectedAt ?? null;
  const location = to !== null ? displayLocation(parseHref(to)) : null;
  const actual = displayLocation(currentUrl());
  return failure("redirected", `The server redirected ${what} to ${location ?? "another address"}; the page is not at the address asked for.`, {
    ...(expected !== null ? { expected } : {}),
    actual,
    location,
  });
}

function supersededFailure(what: string, expected: string | null): ClientCommandAckPayload {
  return failure("superseded", `A newer UI command replaced this one before ${what} was confirmed.`, {
    ...(expected !== null ? { expected } : {}),
    actual: displayLocation(currentUrl()),
  });
}

/** `push`: the command's own push (see PushFate), or, for one it discarded for another command, whether that may still land. */
function expiredFailure(what: string, expected: string | null, push: PushFate | boolean | null = null): ClientCommandAckPayload {
  const fate = typeof push === "string" ? push : null;
  return failure("expired", `The command's deadline passed before ${what} was confirmed.${pushSentence(fate)}`, {
    ...(expected !== null ? { expected } : {}),
    actual: displayLocation(currentUrl()),
    ...(typeof push === "boolean" ? mayLand(push) : pushDetails(fate)),
  });
}

function refusalFailure(refusal: ClientCommandRefusal, meta: ClientCommandMeta): ClientCommandAckPayload {
  return failure(refusal.reason, refusal.error, {
    base: meta.base,
    ...(meta.workspaceId !== null ? { workspaceId: meta.workspaceId } : {}),
    ...(meta.canvasId !== null ? { canvasId: meta.canvasId } : {}),
    actual: displayLocation(currentUrl()),
  });
}

/**
 * Paths the app serves from route handlers or as files, not pages: the proxy's data paths (api, media, export, _next),
 * the other handler folders (auth, ingest) and a published site's files under /makes/site/<id>/<rev>. The site's own
 * page, /makes/site/<id>, is a page.
 */
const isRouteHandlerPath = (path: string) =>
  /^\/(?:api|media|export|_next|auth|ingest)(?:\/|$)/.test(path) || SITE_FILE_RE.test(path);
const SITE_FILE_RE = /^\/makes\/site\/([^/]+)\/[^/]+(?:\/|$)/;
const SITE_PAGE_RE = /^\/makes\/site\/([^/]+)\/?$/;

/**
 * The address a navigate command goes to, in the run's own workspace. An explicit /w/<id> prefix is kept as it is and
 * must be the run's workspace; another workspace is refused, never rewritten to this one. A tab without workspace
 * prefixes (one local workspace) drops a prefix that names the run's workspace.
 */
function navigationTarget(href: string, meta: ClientCommandMeta): { target: string } | { refused: ClientCommandAckPayload } {
  const url = isSafeInternalHref(href) ? parseHref(href) : null;
  if (!url) return { refused: failure("invalid_href", "Only in-app paths are allowed") };
  // A route handler is not a page: Next would leave the app to load it (a file, an export, a sign-in), and the tab
  // would unload before it could acknowledge anything.
  const path = collapsedPath(unscopedPath(url.pathname));
  if (isRouteHandlerPath(path)) {
    // The agent sees only the error text, so a site's preview file is answered with the page that opens the site.
    const site = MakeIdSchema.safeParse(SITE_FILE_RE.exec(path)?.[1]);
    const error = site.success
      ? `That is a site's preview file, not a page. To open the site, navigate to /makes/site/${site.data}.`
      : "Only in-app pages are allowed, not API, media, export or other non-page addresses.";
    return { refused: failure("invalid_href", error, { requested: href }) };
  }
  const requested = workspaceOf(url.pathname);
  const baseWorkspace = workspaceOf(meta.base);
  if (requested === null) return { target: underBase(meta.base, `${url.pathname}${url.search}${url.hash}`) };
  const own = baseWorkspace ?? meta.workspaceId;
  if (own !== null && requested !== own) {
    return {
      refused: failure("workspace_mismatch", `${href} is in another workspace than the one this run belongs to.`, {
        requested: href,
        workspaceId: own,
      }),
    };
  }
  return { target: baseWorkspace ? href : `${unscopedPath(url.pathname)}${url.search}${url.hash}` };
}

function escapeAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

function isCanvasHostMounted(): boolean {
  return typeof document !== "undefined" && document.querySelector('[data-testid="canvas-host"]') !== null;
}

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

function findNonCanvasPreview(targetId?: string): { container: HTMLElement; iframe: HTMLIFrameElement | null } | null {
  if (typeof document === "undefined") return null;
  if (targetId) {
    const esc = escapeAttr(targetId);
    const el =
      document.querySelector<HTMLElement>(`[data-artifact-id="${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-node-id="${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-live-panel-id="${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-testid="site-preview-${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-testid="${esc}"]`);
    if (!el || !isElementVisible(el)) return null;
    if (el instanceof HTMLIFrameElement) return { container: el, iframe: el };
    const iframe = [...el.querySelectorAll<HTMLIFrameElement>("iframe")].find(isElementVisible) ?? null;
    return { container: el, iframe };
  }

  const iframeSelectors = [
    "iframe[data-stash-preview]",
    'iframe[data-testid="component-widget-iframe"]',
    '[data-testid="component-widget-frame"] iframe',
    'iframe[data-testid="widget-iframe"]',
    '[data-testid="site-editor"] iframe',
    'iframe[data-testid^="site-preview-"]',
    "[data-artifact-id] iframe",
    "[data-live-panel-id] iframe",
  ];
  for (const selector of iframeSelectors) {
    const iframe = [...document.querySelectorAll<HTMLIFrameElement>(selector)].find(isElementVisible);
    if (iframe) return { container: iframe, iframe };
  }

  const container = [...document.querySelectorAll<HTMLElement>('[data-testid="component-widget-frame"], [data-artifact-id], [data-live-panel-id]')].find(isElementVisible);
  return container ? { container, iframe: null } : null;
}

function performNonCanvasDomAction(el: Element, cmd: InteractPreviewCommand): void {
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const clientX = cmd.x ?? rect.left + rect.width / 2;
  const clientY = cmd.y ?? rect.top + rect.height / 2;
  if (cmd.action === "resize" && el instanceof HTMLElement) {
    if (cmd.width !== undefined) el.style.width = `${cmd.width}px`;
    if (cmd.height !== undefined) el.style.height = `${cmd.height}px`;
    return;
  }
  if (cmd.action === "click") {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX, clientY }));
    if (el instanceof HTMLElement && typeof el.click === "function") el.click();
    else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX, clientY }));
    return;
  }
  if (cmd.action === "hover") {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: false, clientX, clientY }));
    el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX, clientY }));
    return;
  }
  if (cmd.action === "scroll") {
    if (el instanceof HTMLElement) {
      el.scrollLeft = cmd.x ?? 0;
      el.scrollTop = cmd.y ?? 0;
    }
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
    return;
  }
  if (cmd.action === "type") {
    const text = cmd.text ?? "";
    if (el instanceof HTMLElement && typeof el.focus === "function") el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el instanceof HTMLElement && el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
    el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
  }
}

async function interactWithNonCanvasPreview(
  commandId: string,
  command: InteractPreviewCommand,
  ackTimeoutMs = 1500,
): Promise<CommandResponse> {
  const found = findNonCanvasPreview(command.targetId);
  if (!found) {
    return failure(
      "preview_not_found",
      command.targetId ? `Preview not found for ${command.targetId}.` : "No active preview is mounted on this page.",
    );
  }

  const { container, iframe } = found;
  if (iframe) {
    if (command.action === "resize") {
      if (command.width !== undefined) iframe.style.width = `${command.width}px`;
      if (command.height !== undefined) iframe.style.height = `${command.height}px`;
    }
    const targetWindow = iframe.contentWindow;
    if (!targetWindow || typeof targetWindow.postMessage !== "function") {
      return failure("preview_failed", "Preview iframe is not ready for interaction.");
    }
    return new Promise<CommandResponse>((resolve) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
      };
      const finishAck = (res: CommandResponse) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(res);
      };
      const onMessage = (ev: MessageEvent) => {
        const data = ev.data as Record<string, unknown> | null;
        if (!data || typeof data !== "object") return;
        if (data.type !== "preview-interact-ack" && data.type !== "stash:preview-interact-ack") return;
        if (!ev.source || ev.source !== targetWindow || data.commandId !== commandId) return;
        if (data.ok !== true) {
          finishAck(
            failure(
              "preview_failed",
              typeof data.error === "string" && data.error ? data.error : "Preview interaction failed.",
            ),
          );
          return;
        }
        finishAck(
          handled(
            data.result !== undefined
              ? data.result
              : {
                  action: command.action,
                  targetId: command.targetId ?? null,
                  selector: command.selector ?? null,
                  via: "iframe-postMessage",
                },
          ),
        );
      };
      const timer = setTimeout(() => {
        finishAck(failure("preview_timeout", "Preview did not acknowledge interaction."));
      }, ackTimeoutMs);
      window.addEventListener("message", onMessage);
      const channelId = iframe.dataset.stashChannel;
      try {
        targetWindow.postMessage(
          {
            type: "stash:preview-interact",
            source: "stash-host",
            commandId,
            ...(channelId ? { channelId } : {}),
            action: command.action,
            selector: command.selector,
            x: command.x,
            y: command.y,
            width: command.width,
            height: command.height,
            text: command.text,
          },
          "*",
        );
      } catch (err) {
        finishAck(failure("preview_failed", err instanceof Error ? err.message : "Unable to message preview iframe."));
      }
    });
  }

  let target: Element | null = container;
  if (command.selector) {
    try {
      target = container.querySelector(command.selector);
    } catch (err) {
      return failure("preview_failed", `Invalid selector: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!target) return failure("preview_not_found", `Selector "${command.selector}" not found in preview.`);
  }
  // The bridge's own input is not the person's (see PersonIntent).
  ownInput++;
  try {
    performNonCanvasDomAction(target, command);
  } finally {
    ownInput--;
  }
  return handled({
    action: command.action,
    targetId: command.targetId ?? null,
    selector: command.selector ?? null,
    via: "dom",
  });
}

export function handleNonCanvasClientCommand(
  commandId: string,
  command: ClientCommand,
  opts?: { previewAckTimeoutMs?: number },
): CommandResponse | Promise<CommandResponse> | null {
  if (typeof window === "undefined") return null;
  if (command.type === "activate_action" && command.actionId === "chrome:refresh") {
    window.dispatchEvent(new CustomEvent("stash:chrome-updated"));
    return handled({ actionId: command.actionId, refreshed: true });
  }
  if (command.type === "interact_preview") {
    return interactWithNonCanvasPreview(commandId, command, opts?.previewAckTimeoutMs);
  }
  return null;
}

export interface ExecuteClientCommandEnv {
  router: CommandRouterLike;
  pathname: string;
  getRevision?: () => number;
  /** How long a canvas or preview handler may take to answer (default 4 s). */
  delegatedTimeoutMs?: number;
  /** How long to wait for the browser to reach the requested address or state before a negative ack (default 8 s). */
  navigationWaitMs?: number;
  previewAckTimeoutMs?: number;
  /** Where the command came from and its deadline (from the chat store). Without it: this page's workspace, no deadline. */
  origin?: ClientCommandMeta;
}

const DEFAULT_DELEGATED_TIMEOUT_MS = 4000;

function pageMeta(): ClientCommandMeta {
  const base = appPath("/");
  return { base, expiresAt: null, workspaceId: workspaceOf(base), canvasId: null };
}

/** The commands that navigate or close: each takes its turn when it is received, and waits out a close's traversal. */
const NAVIGATION_COMMANDS: ReadonlySet<ClientCommand["type"]> = new Set(["navigate", "apply_filters", "open_item", "close_modal"]);

/**
 * Runs one agent UI command in this tab and acknowledges it to the workspace the command came from. Before anything
 * runs, a command past its deadline or for another workspace or canvas than the tab shows is refused. A success is
 * sent only after the resulting state has been checked, and checked again after the revision settles: the address for
 * navigation, the search route's effective query for filters, the mounted item in the requested presentation for
 * open_item and the closed modal for close_modal. Failures, timeouts and superseded or expired commands send
 * `ok: false` with a reason from CLIENT_ACK_BROWSER_REASONS, at the top level and in `result`. A command whose run is
 * stopped or ends before it answers sends nothing: the server has settled it, and a navigation it pushed is discarded
 * the moment the run stops.
 */
export async function executeClientCommand(
  commandId: string,
  command: ClientCommand,
  env: ExecuteClientCommandEnv,
): Promise<ClientCommandOutcome> {
  // A navigation command's place in the order is when it arrived, whatever it waits for before it acts.
  const turn = NAVIGATION_COMMANDS.has(command.type) ? claimTurn() : 0;
  const meta = env.origin ?? pageMeta();
  const readRevision = () => env.getRevision?.() ?? getWorkspaceRevision();
  const cancelled = () => meta.signal?.aborted === true;
  /**
   * The answer of a command whose run was stopped or has ended while it ran: it does nothing more and is not
   * acknowledged, since the server has already settled it (the store drops a queued one the same way).
   */
  const dropped = (what: string, details: Record<string, unknown> = {}): ClientCommandOutcome => ({
    ok: false,
    error: `The run was stopped or has ended; ${what}.`,
    result: { ...details, reason: "run_ended" },
    revision: readRevision(),
    delivery: "not_sent",
  });
  /** Every answer goes through here, so none is acknowledged once the run has stopped or ended, success or failure. */
  const finish = async (proposed: ClientCommandAckPayload): Promise<ClientCommandOutcome> => {
    let answer = proposed;
    if (cancelled()) {
      return dropped("its answer was not acknowledged", { unacknowledged: answer.ok ? "ok" : (ackReasonOf(answer.result) ?? "client_error") });
    }
    // Only a success succeed made is one (review of 2fa60de): any other is refused.
    if (answer.ok && !provenSuccesses.has(answer)) answer = failure("client_error", "The command's success was not proven, so it is not reported.");
    // The server has settled a command past its deadline as timed out, so a success that comes later is not one.
    const payload =
      answer.ok && pastDeadline(meta.expiresAt)
        ? { ...failure("expired", "The command's deadline passed before its result could be acknowledged.", { late: "ok" }), ...(answer.revision !== undefined ? { revision: answer.revision } : {}) }
        : answer;
    const rev = payload.revision ?? readRevision();
    const delivery = await deliverClientAck(commandId, payload, meta.base, rev);
    return { ...payload, revision: rev, delivery };
  };
  const waitMs = clampVerifyMs(env.navigationWaitMs);
  const limits = (): VerifyLimits => ({ waitUntil: Date.now() + waitMs, expiresAt: meta.expiresAt, signal: meta.signal });
  /** How long the command may wait before it acts (a lookup, a close's traversal): its own wait from when it arrived. */
  const waitLimits = limits();
  /** After a pushed navigation's wait ended because the run stopped: what became of the push (see PushFate). */
  const droppedPush = (what: string, fate: PushFate | null) =>
    dropped(
      fate === "committed"
        ? `${what} has landed: Next committed it before the stop`
        : fate === "uncertain"
          ? `${what} may still land`
          : fate === "dropped"
            ? `${what} did not land: another navigation took its place`
            : `${what} was discarded`,
      pushDetails(fate),
    );
  /**
   * Checked in the same turn as the command acts, after any wait: a stopped run's command does nothing, one past its
   * deadline fails as expired, and one that a command received after it has overtaken fails as superseded. Null: it
   * may act.
   */
  const notToAct = (what: string, target: string | null): Promise<ClientCommandOutcome> | ClientCommandOutcome | null =>
    cancelled()
      ? dropped(`${what} did not run`)
      : pastDeadline(meta.expiresAt)
        ? finish(expiredFailure(what, target))
        : newestActed > turn
          ? finish(supersededFailure(what, target))
          : null;
  /** A navigation the person started is still pending: never push over it. */
  const personPendingFailure = (what: string, target: string | null): Promise<ClientCommandOutcome> =>
    finish(
      failure("superseded", `A navigation the person started is still pending, so ${what} did not run; nothing was changed.`, {
        ...(target !== null ? { expected: target } : {}),
        actual: displayLocation(currentUrl()),
        personNavigationPending: true,
        mayStillLand: true,
      }),
    );
  /**
   * An earlier command still owned a navigation Next had yet to settle when this command's wait ended (see
   * earlierNavigationOver): it does not act, since its push could be dropped, or a commit of that one taken for its own.
   */
  const earlierFailure = (earlier: EarlierNavigation, what: string, target: string | null) =>
    earlier.waited === "cancelled"
      ? dropped(`${what} did not run`)
      : earlier.waited === "expired"
        ? finish(expiredFailure(what, target))
        : finish(
            failure(
              "unavailable",
              earlier.on === "discard"
                ? `An earlier navigation is still being discarded, so ${what} did not run; nothing was changed.`
                : `An earlier close is still going back in history, so ${what} did not run; nothing was changed.`,
              {
                ...(target !== null ? { expected: target } : {}),
                actual: displayLocation(currentUrl()),
                ...(earlier.on === "discard" ? { discardPending: true } : { backPending: true }),
              },
            ),
          );

  /**
   * A close that shows the page at `href` with a replace navigation: the page at the address the tab shows, where Next
   * shows an item view over it (see viewBehindAddress), or, without the Navigation API, the page the item view was
   * opened over (see pageBehind). It adds no entry, so nothing is left to go back from. It is the close's own navigation,
   * verified like one: owned until Next commits it, superseded by a newer command, discarded by a stop. The view is
   * closed once Next has committed it, at the address the tab shows, and no item view is mounted.
   */
  const closeTo = async (href: string, expected: URL, beforeRev: number, how: Record<string, unknown>): Promise<ClientCommandOutcome> => {
    const itemThere = itemRouteId(expected);
    const epoch = startNavigation(env.router, href, expected, { options: { scroll: false }, replace: true, itemId: itemThere, turn });
    ownPush = epoch;
    const nav = inFlight;
    const there = () => {
      const now = currentUrl();
      return (
        nav?.outcome === "landed" &&
        now !== null &&
        sameAddress(now, expected) &&
        shownIsCommitted() &&
        (itemThere === null ? !isItemModalOpen() : mountedItemView(itemThere) === "modal")
      );
    };
    const outcome = await confirmState(there, epoch, limits(), beforeRev, readRevision, nav);
    const fate = await settleOwn(epoch, outcome, nav);
    if (outcome === "cancelled") return droppedPush(`showing the page at ${href}`, fate);
    if (outcome === "superseded") return finish(supersededFailure("closing the item", null));
    if (outcome === "dropped") return finish(droppedFailure(`showing the page at ${href}`, href, fate, nav));
    if (outcome === "redirected") return finish(redirectedFailure(`showing the page at ${href}`, href, nav));
    if (outcome === "expired") return finish(expiredFailure("closing the item", null, fate));
    if (outcome === "timeout" || outcome === "drifted") {
      return finish(
        failure("modal_still_open", `The item view is still open: the page at ${href} did not show.${pushSentence(fate)}`, {
          actual: displayLocation(currentUrl()),
          shownAddress: href,
          ...how,
          ...(outcome === "drifted" ? { drifted: true } : {}),
          ...pushDetails(fate),
        }),
      );
    }
    if (isItemModalOpen()) {
      return finish(failure("modal_still_open", `The page at ${href} is another item's view.`, { actual: displayLocation(currentUrl()), shownAddress: href }));
    }
    return finish(succeed(commandId, { closed: true }, { kind: "own_push", nav, check: there }));
  };
  /** The close that shows the page at the address the tab shows (see viewBehindAddress), or why it cannot. */
  const closeToAddress = (beforeRev: number): Promise<ClientCommandOutcome> => {
    const href = locationHref();
    const expected = isSafeInternalHref(href) ? parseHref(href) : null;
    if (expected === null || typeof env.router.replace !== "function") {
      return finish(
        failure("modal_still_open", `The item view is open over ${href}, and this tab cannot show the page there; nothing was changed.`, {
          actual: displayLocation(currentUrl()),
          shownAddress: href,
          viewBehindAddress: true,
        }),
      );
    }
    return closeTo(href, expected, beforeRev, { viewBehindAddress: true });
  };

  // The navigation this command has pushed, until it settles. A stop discards it at once, before Next can commit it: a
  // poll would leave it time to land.
  let ownPush: number | null = null;
  let settledOnStop: Settlement | null = null;
  const onStop = () => {
    if (ownPush === null) return;
    settledOnStop = settle(ownPush, "cancelled");
    ownPush = null;
  };
  /**
   * Settles this command's push (`own`) once its wait has ended, and says what became of it (see PushFate), whether the
   * run was stopped or not: a Stop after Next committed the push says so, not that it was discarded.
   */
  const settleOwn = async (epoch: number, outcome: VerifyOutcome, own: InFlightNavigation | null): Promise<PushFate | null> => {
    ownPush = null;
    const settled = settledOnStop ?? settle(epoch, outcome);
    return pushFateAfter(own, settled);
  };

  const refusal = clientCommandRefusal(command, meta);
  if (refusal) return finish(refusalFailure(refusal, meta));

  /**
   * The command itself. Every answer it returns, a promise included, settles inside the try below (it is awaited there),
   * so the stop handler stays on until the command has its answer, and a throw anywhere becomes a client_error.
   */
  const run = async (): Promise<ClientCommandOutcome> => {
    switch (command.type) {
      case "navigate": {
        const resolved = navigationTarget(command.href, meta);
        if ("refused" in resolved) return finish(resolved.refused);
        const { target } = resolved;
        const expected = isSafeInternalHref(target) ? parseHref(target) : null;
        if (!expected) {
          return finish(failure("invalid_href", "Only in-app paths are allowed"));
        }
        const skipped = () => finish(succeed(commandId, { skipped: true, reason: "follow_off", href: command.href }, { kind: "no_push" }));
        if (!getFollowAgent()) return skipped();
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const what = `navigation to ${target}`;
        // Where the person was when this command arrived, before any wait.
        const asked = workspaceOf(window.location.pathname);
        const earlier = earlierNavigationOwned() ? await earlierNavigationOver(waitLimits) : NOTHING_EARLIER;
        if (earlier.waited !== "over") return earlierFailure(earlier, what, target);
        const stop = notToAct(what, target);
        if (stop) return stop;
        // Follow may have been turned off while the command waited.
        if (!getFollowAgent()) return skipped();
        if (personNavigationPending()) return personPendingFailure(what, target);
        // Checked last, after any wait, so the answer is as fresh as it can be when the push goes out.
        const siteId = SITE_PAGE_RE.exec(collapsedPath(unscopedPath(expected.pathname)))?.[1];
        if (siteId !== undefined) {
          const known = MakeIdSchema.safeParse(siteId).success
            ? await siteKnown(meta.base, siteId, meta.expiresAt === null ? waitMs : Math.min(waitMs, meta.expiresAt - Date.now()), meta.signal)
            : false;
          // The lookup took time: an earlier command may own a navigation again, and everything that stops one is asked again.
          const again = earlierNavigationOwned() ? await earlierNavigationOver(waitLimits) : NOTHING_EARLIER;
          if (again.waited !== "over") return earlierFailure(again, what, target);
          const late = notToAct(what, target);
          if (late) return late;
          if (!getFollowAgent()) return skipped();
          if (personNavigationPending()) return personPendingFailure(what, target);
          // The person left for another workspace meanwhile: a push would take them back out of it.
          const here = workspaceOf(window.location.pathname);
          if (here !== asked && here !== workspaceOf(meta.base))
            return finish(failure("superseded", `The workspace changed while the site was being checked, so ${what} did not run; nothing was changed.`, { requested: command.href }));
          if (known === null) return finish(failure("unavailable", "The site could not be read to check it; nothing was opened.", { requested: command.href }));
          if (!known) return finish(failure("invalid_href", `This workspace has no site ${siteId.slice(0, 80)}; nothing was opened.`, { requested: command.href }));
        }
        const beforeRev = readRevision();
        // On an item's own full page (shown, not a not-found page) the address already matches. In-app navigation to it
        // shows the item in the modal, so arrival is the modal, not the address.
        const itemId = itemRouteId(expected);
        const from = currentUrl();
        const needsModal = itemId !== null && from !== null && samePath(from, expected) && mountedItemView(itemId) === "page";
        // A requested fragment is part of the address: the page is there only while the address ends in it.
        const wantHash = expected.hash;
        const hashShown = () => wantHash === "" || window.location.hash === wantHash;
        // The page is there only once Next has committed this push, even at the address the tab already shows: until
        // then the push is still to commit, and it may yet change the page (a fragment followed meanwhile, a parameter
        // the push drops or a view Next restored there that is not the address's own).
        const epoch = startNavigation(env.router, target, expected, { turn });
        ownPush = epoch;
        const pushed = inFlight;
        const shownAt = () => (wantHash === "" ? displayLocation(currentUrl()) : displayAddress());
        // Exactly the address requested, path and query (in any order): a parameter the page adds is another address
        // (Chromium run at 2fa60de, (h)).
        const atTarget = () => {
          const now = currentUrl();
          return (
            pushed?.outcome === "landed" &&
            now !== null &&
            samePath(now, expected) &&
            sameQuery(now, expected) &&
            hashShown() &&
            shownIsCommitted() &&
            (!needsModal || (itemId !== null && mountedItemView(itemId) === "modal"))
          );
        };
        const outcome = await confirmState(atTarget, epoch, limits(), beforeRev, readRevision, pushed);
        const fate = await settleOwn(epoch, outcome, pushed);
        if (outcome === "cancelled") return droppedPush(`the navigation to ${target}`, fate);
        if (outcome === "superseded") return finish(supersededFailure(what, target));
        if (outcome === "dropped") return finish(droppedFailure(what, target, fate, pushed));
        if (outcome === "redirected") return finish(redirectedFailure(what, target, pushed));
        if (outcome === "expired") return finish(expiredFailure(what, target, fate));
        if (outcome === "timeout" || outcome === "drifted") {
          const actual = shownAt();
          return finish(
            failure("navigation_mismatch", `Navigation to ${target} was not confirmed; the page is at ${actual ?? "an unknown address"}.${pushSentence(fate)}`, {
              expected: target,
              actual,
              ...shownElsewhere(),
              ...(outcome === "drifted" ? { drifted: true } : {}),
              ...pushDetails(fate),
            }),
          );
        }
        return finish(succeed(commandId, { navigated: target, location: shownAt() }, { kind: "own_push", nav: pushed, check: atTarget }));
      }
      case "apply_filters": {
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const planned = (plan: Extract<FilterPlan, { ok: false }>) => {
          const keys = [...plan.unsupported, ...plan.invalid];
          return finish(
            failure("filters_mismatch", `The search page cannot apply ${keys.join(", ")} as requested; nothing was changed.`, {
              unsupported: plan.unsupported,
              invalid: plan.invalid,
            }),
          );
        };
        // Checked on arrival, so a request the search page cannot honour fails at once; planned again before it acts.
        const first = planFilters(command.query, currentUrl());
        if (!first.ok) return planned(first);
        const firstTarget = underBase(meta.base, first.href);
        const tab = first.query.tab;
        if (tab !== undefined && tab !== "all") {
          const known = await tabKnown(tab, meta.expiresAt === null ? waitMs : Math.min(waitMs, meta.expiresAt - Date.now()), meta.signal);
          // Stopped during the lookup: the run's command does nothing more, and nothing is acknowledged.
          if (cancelled()) return dropped("the filters were not applied");
          if (newestActed > turn) return finish(supersededFailure("the filters", firstTarget));
          if (pastDeadline(meta.expiresAt)) return finish(expiredFailure("the filters", firstTarget));
          if (known === null) return finish(failure("unavailable", `The saved filter tabs could not be read to check ${tab}; nothing was changed.`, { tab }));
          if (!known) {
            return finish(
              failure("filters_mismatch", `There is no saved filter tab ${tab}; nothing was changed.`, { unsupported: [], invalid: ["tab"] }),
            );
          }
        }
        const earlier = earlierNavigationOwned() ? await earlierNavigationOver(waitLimits) : NOTHING_EARLIER;
        if (earlier.waited !== "over") return earlierFailure(earlier, "the filters", firstTarget);
        const stop = notToAct("the filters", firstTarget);
        if (stop) return stop;
        // Planned again from the page it now acts on: a wait (the lookup, a close going back) can change the page, and
        // with it the board the filters are scoped to.
        const plan = planFilters(command.query, currentUrl());
        if (!plan.ok) return planned(plan);
        const target = underBase(meta.base, plan.href);
        const expected = isSafeInternalHref(target) ? parseHref(target) : null;
        if (!expected) return finish(failure("invalid_href", "Filters did not produce an in-app address"));
        if (personNavigationPending()) return personPendingFailure("the filters", target);
        /** The search page shows the requested query, as far as Next's view and the tab's address both go. */
        const showsQuery = () => {
          const now = currentUrl();
          return (
            now !== null &&
            samePath(now, expected) &&
            sameQuery(now, expected) &&
            JSON.stringify(effectiveQuery(searchParamsInput(now.searchParams))) === JSON.stringify(plan.query) &&
            searchPageMounted() &&
            shownIsCommitted()
          );
        };
        // Applied once Next has committed this push, even where the page shows the query already: the push may yet
        // change the page (it drops a parameter the search route does not read, say).
        const beforeRev = readRevision();
        const epoch = startNavigation(env.router, target, expected, { itemId: null, turn });
        ownPush = epoch;
        const pushed = inFlight;
        const applied = () => pushed?.outcome === "landed" && showsQuery();
        const outcome = await confirmState(applied, epoch, limits(), beforeRev, readRevision, pushed);
        const fate = await settleOwn(epoch, outcome, pushed);
        if (outcome === "cancelled") return droppedPush("the filters", fate);
        if (outcome === "superseded") return finish(supersededFailure("the filters", target));
        if (outcome === "dropped") return finish(droppedFailure("the filters", target, fate, pushed));
        if (outcome === "redirected") return finish(redirectedFailure("the filters", target, pushed));
        if (outcome === "expired") return finish(expiredFailure("the filters", target, fate));
        if (outcome === "timeout" || outcome === "drifted") {
          const now = currentUrl();
          return finish(
            failure("filters_mismatch", `Filters were not applied; the page is at ${displayLocation(now) ?? "an unknown address"}.${pushSentence(fate)}`, {
              expected: target,
              actual: displayLocation(now),
              expectedQuery: plan.query,
              actualQuery: now ? effectiveQuery(searchParamsInput(now.searchParams)) : null,
              searchPage: searchPageMounted(),
              ...shownElsewhere(),
              ...(outcome === "drifted" ? { drifted: true } : {}),
              ...pushDetails(fate),
            }),
          );
        }
        const now = currentUrl();
        return finish(
          succeed(commandId, { href: target, query: plan.query, filters: now ? filterState(now) : filterState(expected) }, { kind: "own_push", nav: pushed, check: applied }),
        );
      }
      case "select_items": {
        const mode = command.mode ?? "replace";
        if (mode === "clear" || (mode === "replace" && command.ids.length === 0)) {
          selection.set({ active: false, ids: [] });
        } else if (mode === "add") {
          selection.set((s) => {
            const next = [...new Set([...s.ids, ...command.ids])];
            return { ...s, active: next.length > 0, ids: next };
          });
        } else {
          const next = [...new Set(command.ids)];
          selection.set({ active: next.length > 0, ids: next });
        }
        return finish(succeed(commandId, { ids: [...selection.get().ids] }, { kind: "no_push" }));
      }
      case "open_item": {
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const presentation = command.modal === false ? "page" : "modal";
        const target = underBase(meta.base, `/i/${encodeURIComponent(command.id)}`);
        const expected = parseHref(target);
        if (!expected) return finish(failure("invalid_href", "Item address is not valid"));
        const what = `opening item ${command.id}`;
        const earlier = earlierNavigationOwned() ? await earlierNavigationOver(waitLimits) : NOTHING_EARLIER;
        if (earlier.waited !== "over") return earlierFailure(earlier, what, target);
        const stop = notToAct(what, target);
        if (stop) return stop;
        if (presentation === "page") {
          // In-app navigation to /i/<id> always opens the modal; the full page needs a page load, which would end this
          // tab's part in the command before it could confirm anything. Only an item page already shown counts.
          const here = currentUrl();
          if (mountedItemView(command.id) !== "page" || here === null) {
            return finish(
              failure("item_not_open", `Item ${command.id} can only be opened as a modal from here; nothing was changed.`, {
                id: command.id,
                presentation,
                shown: mountedItemView(command.id),
                actual: displayLocation(here),
              }),
            );
          }
          // The page is the newest request: an older command still waiting is superseded, and a navigation it left
          // pending is discarded, so it cannot land afterwards and take the page away. If another navigation has
          // started since that one was pushed, what is pending may be that one: it is left alone, and the page open
          // fails, since that navigation may yet take the page away. The older command keeps its own answer.
          const pending = pendingNavigation();
          if (pending !== null && otherNavigationSince(pending)) {
            // Leaving it still takes precedence over older commands that have not acted yet (a filter lookup, say).
            newestActed = Math.max(newestActed, turn);
            return finish(
              failure("item_not_open", `Item ${command.id} shows as a page, but a navigation started since may still take it away; nothing was changed.`, {
                id: command.id,
                presentation,
                shown: mountedItemView(command.id),
                actual: displayLocation(here),
                pending: displayLocation(pending.target),
                mayStillLand: true,
              }),
            );
          }
          if (personNavigationPending()) return personPendingFailure(what, target);
          const epoch = act(turn);
          // Owned until Next is seen to commit the view the discard restored: only then can it no longer land.
          if (pending !== null) {
            discardPendingNavigation(pending);
            forgetWhenSettled(pending);
          }
          const beforeRev = readRevision();
          const stays = () => mountedItemView(command.id) === "page" && samePath(currentUrl() ?? here, here) && (pending === null || discardSeen(pending));
          const outcome = await confirmState(stays, epoch, limits(), beforeRev, readRevision);
          if (outcome === "cancelled") return dropped(`showing item ${command.id} was not confirmed`);
          if (outcome === "superseded") return finish(supersededFailure(`showing item ${command.id}`, null));
          const unseen = pending !== null && !discardSeen(pending);
          if (outcome === "expired") return finish(expiredFailure(`showing item ${command.id}`, null, unseen));
          if (outcome !== "matched") {
            const stillPage = mountedItemView(command.id) === "page";
            return finish(
              failure(
                "item_not_open",
                stillPage && unseen
                  ? `Item ${command.id} shows as a page, but the navigation it discarded has not been seen to go; it may still take the page away.`
                  : `Item ${command.id} is no longer shown; the page is at ${displayLocation(currentUrl()) ?? "an unknown address"}.`,
                {
                  id: command.id,
                  presentation,
                  shown: mountedItemView(command.id),
                  actual: displayLocation(currentUrl()),
                  ...(stillPage && unseen ? { pending: displayLocation(pending.target) } : { drifted: true }),
                  ...mayLand(unseen),
                },
              ),
            );
          }
          return finish(
            succeed(
              commandId,
              {
                id: command.id,
                presentation,
                href: displayLocation(here),
                ...(pending ? { discarded: displayLocation(pending.target) } : {}),
              },
              { kind: "no_push" },
            ),
          );
        }
        if (personNavigationPending()) return personPendingFailure(what, target);
        /** The modal shows the item at its route, as far as Next's view and the tab's address both go. */
        const showsItem = () => {
          const now = currentUrl();
          return now !== null && samePath(now, expected) && sameQuery(now, expected) && mountedItemView(command.id) === "modal" && shownIsCommitted();
        };
        // Open once Next has committed this push, even where the modal shows the item already: the push may yet change
        // the page (it drops the item route's query, say).
        const beforeRev = readRevision();
        const epoch = startNavigation(env.router, target, expected, { options: { scroll: false }, itemId: command.id, turn });
        ownPush = epoch;
        const pushed = inFlight;
        const shown = () => pushed?.outcome === "landed" && showsItem();
        const outcome = await confirmState(shown, epoch, limits(), beforeRev, readRevision, pushed);
        const fate = await settleOwn(epoch, outcome, pushed);
        if (outcome === "cancelled") return droppedPush(what, fate);
        if (outcome === "superseded") return finish(supersededFailure(what, target));
        if (outcome === "dropped") return finish(droppedFailure(what, target, fate, pushed));
        if (outcome === "redirected") return finish(redirectedFailure(what, target, pushed));
        if (outcome === "expired") return finish(expiredFailure(what, target, fate));
        if (outcome === "timeout" || outcome === "drifted") {
          const now = currentUrl();
          const atAddress = now !== null && samePath(now, expected);
          return finish(
            failure(
              "item_not_open",
              (atAddress
                ? `Item ${command.id} is not shown at ${target}; it may not exist.`
                : `Item ${command.id} did not open; the page is at ${displayLocation(now) ?? "an unknown address"}.`) + pushSentence(fate),
              {
                id: command.id,
                presentation,
                expected: target,
                actual: displayLocation(now),
                shown: mountedItemView(command.id),
                ...shownElsewhere(),
                ...(outcome === "drifted" ? { drifted: true } : {}),
                ...pushDetails(fate),
              },
            ),
          );
        }
        return finish(succeed(commandId, { id: command.id, presentation, href: target }, { kind: "own_push", nav: pushed, check: shown }));
      }
      case "close_modal": {
        // After an earlier close's traversal, the item may be closed already, or still going away: one close never goes
        // back twice. Waiting for the view to go may fail this close, but never lets it go back again.
        for (;;) {
          const earlier = earlierNavigationOwned() ? await earlierNavigationOver(waitLimits) : NOTHING_EARLIER;
          if (earlier.waited !== "over") return earlierFailure(earlier, "closing the item", null);
          if (!leftViewShown()) break;
          const gone = await waitWhile(leftViewShown, waitLimits);
          if (gone === "cancelled") return dropped("closing the item did not run");
          if (gone === "expired") return finish(expiredFailure("closing the item", null));
          if (gone === "timeout") {
            return finish(
              failure("modal_still_open", "The item view an earlier close went back from is still going away, so this close did not go back again; nothing was changed.", {
                actual: displayLocation(currentUrl()),
                unmounting: true,
              }),
            );
          }
        }
        const stop = notToAct("closing the item", null);
        if (stop) return stop;
        const here = currentUrl();
        // An earlier open that has not landed yet. Another kind of pending navigation (a page, filters) is not an item
        // view, so a close leaves it alone.
        const pending = pendingNavigation();
        const unlanded = pending !== null && pending.itemId !== null ? pending : null;
        if (!unlanded && !isItemModalOpen()) return finish(succeed(commandId, { closed: false }, { kind: "no_push" }));
        if (unlanded && !isItemModalOpen() && otherNavigationSince(unlanded)) {
          // Another navigation has started since the open was pushed: what Next has pending may be that one, which a
          // discard would cancel. Nothing is touched, and the close fails: the open may still land and show the item.
          return finish(
            failure("modal_still_open", "An earlier open may still show the item: since it was pushed, the person has acted or another navigation has started, which discarding it could cancel.", {
              closed: false,
              actual: displayLocation(here),
              pending: displayLocation(unlanded.target),
              mayStillLand: true,
            }),
          );
        }
        if (isItemModalOpen() && ((pending !== null && otherNavigationSince(pending)) || personNavigationPending())) {
          // Closing would also drop what Next has pending, which may be the person's own navigation. Nothing is
          // touched: the modal stays open, and the ack says why.
          return finish(
            failure("modal_still_open", "The item view is still open: the person has started a navigation that closing now would cancel.", {
              actual: displayLocation(here),
              ...(pending !== null ? { pending: displayLocation(pending.target) } : { personNavigationPending: true }),
              mayStillLand: true,
            }),
          );
        }
        const beforeRev = readRevision();
        if (unlanded && here && !isItemModalOpen()) {
          // Nothing is open yet. Discarding the unlanded open means a late open cannot land after this close and leave
          // the item open. The close acts, so it is the newest command: an older one still waiting is superseded. The
          // open stays owned until Next is seen to commit the view the discard restored.
          if (personNavigationPending()) return personPendingFailure("closing the item", null);
          const epoch = act(turn);
          discardPendingNavigation(unlanded);
          forgetWhenSettled(unlanded);
          // No item view, and the page stays where it was (on a full item page that is the open's own address) or at
          // least away from the open's address.
          const stays = () => {
            const now = currentUrl() ?? here;
            return discardSeen(unlanded) && !isItemModalOpen() && (sameAddress(now, here) || !samePath(now, unlanded.target));
          };
          const outcome = await confirmState(stays, epoch, limits(), beforeRev, readRevision);
          if (outcome === "cancelled") return dropped(`the open of ${displayLocation(unlanded.target)} was discarded`, mayLand(!discardSeen(unlanded)));
          if (outcome === "superseded") return finish(supersededFailure("closing the item", null));
          const unseen = !discardSeen(unlanded) && unlanded.outcome !== "landed";
          if (outcome === "expired") return finish(expiredFailure("closing the item", null, unseen));
          if (outcome !== "matched") {
            return finish(
              failure(
                "modal_still_open",
                unseen
                  ? "An earlier open of the item was discarded, but Next has not been seen to drop it; it may still show the item."
                  : "An earlier navigation opened the item view after all.",
                { actual: displayLocation(currentUrl()), ...(unseen ? { pending: displayLocation(unlanded.target), mayStillLand: true } : {}) },
              ),
            );
          }
          return finish(succeed(commandId, { closed: false, discarded: displayLocation(unlanded.target) }, { kind: "no_push" }));
        }
        // An item view is open. The close is planned before it acts, so one that cannot be done changes nothing: it
        // supersedes no older command, and a navigation still pending stays its command's, which a stop still discards.
        // Next shows the item view at an address that is not the tab's: showing the page there closes it, where going
        // back would leave that page instead.
        if (viewBehindAddress()) return await closeToAddress(beforeRev);
        const api = navigationApi();
        const current = api?.currentEntry ?? null;
        if (api === null || current === null) {
          // Without the Navigation API a back cannot be seen to reach a given entry (see Traversal): the close shows the
          // page the item view was opened over instead, when that is known.
          const behind = pageBehind;
          const expected = behind !== null && isSafeInternalHref(behind) ? parseHref(behind) : null;
          if (expected === null || itemRouteId(expected) !== null || typeof env.router.replace !== "function") {
            return finish(
              failure(
                "modal_still_open",
                "This browser cannot show which page going back would reach, and the page the item view was opened over is not known, so the close did not act; the item view is still open and nothing was changed.",
                { actual: displayLocation(here), backUnverifiable: true },
              ),
            );
          }
          return await closeTo(behind!, expected, beforeRev, { pageBehind: behind });
        }
        const target = entryBefore(api.entries(), current);
        if (!target || !target.sameDocument) {
          return finish(
            failure("modal_still_open", "There is no earlier page of this tab to go back to, so the item view is still open; nothing was changed.", {
              actual: displayLocation(here),
            }),
          );
        }
        // Going back closes the item, as the newest command: an older one still waiting is superseded, and its push still
        // pending is discarded first, since a back to an entry a fragment link made would leave it pending. The
        // traversal is owned until Next has applied it (see Traversal), so no later command acts before then.
        const epoch = act(turn);
        const closeStartSeq = navigationSeq;
        if (pending !== null) {
          discardPendingNavigation(pending);
          forgetWhenSettled(pending);
        }
        const owned = startTraversal(api, target);
        const closeLimits = limits();
        const waited = await traversalOver(owned, closeLimits);
        if (waited === "cancelled") return dropped("the close was not confirmed");
        if (waited === "expired") return finish(expiredFailure("closing the item", null));
        if (waited === "timeout") {
          return finish(
            failure("modal_still_open", "The item view is still open: going back has not happened yet.", {
              actual: displayLocation(currentUrl()),
              backPending: true,
            }),
          );
        }
        if ((await owned.done) === "not_applied") {
          if (cancelled()) return dropped("the close was not confirmed");
          return finish(
            failure("modal_still_open", "Going back did not happen, or did not reach the page the item was opened from; the item view is still open.", {
              actual: displayLocation(currentUrl()),
              backNotApplied: true,
            }),
          );
        }
        if (!owned.reachedNextEntry) {
          // The back reached an entry a fragment link made, which Next ignores: it still shows the item view. Showing the
          // page at that address closes it, unless a newer command has acted since the back (its own navigation does).
          if (cancelled()) return dropped("the close went back, but the page there was not shown");
          if (pastDeadline(meta.expiresAt)) return finish(expiredFailure("closing the item", null));
          if (newestActed > turn) return finish(supersededFailure("closing the item", null));
          if (viewBehindAddress()) return await closeToAddress(beforeRev);
        }
        // Applied: once Next has committed the entry the back reached, the item view it left is gone, or that entry shows
        // its own item view, or Next shows the item view at that entry, whose page the close then shows instead.
        let shown = viewAfterBack(owned);
        while (shown === null && !cancelled() && !pastDeadline(closeLimits.expiresAt) && Date.now() < closeLimits.waitUntil) {
          await pause(VERIFY_POLL_MS, closeLimits.signal);
          shown = viewAfterBack(owned);
        }
        if (cancelled()) return dropped("the close was not confirmed");
        if (shown === null && pastDeadline(closeLimits.expiresAt)) return finish(expiredFailure("closing the item", null));
        if (shown === "behind") {
          // As at an entry a fragment link made: the page at that address closes the view, unless a newer command has
          // acted since the back.
          if (pastDeadline(meta.expiresAt)) return finish(expiredFailure("closing the item", null));
          if (newestActed > turn) return finish(supersededFailure("closing the item", null));
          return await closeToAddress(beforeRev);
        }
        if (shown !== "closed") {
          return finish(
            failure(
              "modal_still_open",
              shown === "open" ? "The item view is still open after going back." : "Going back has happened, but the item view is still going away.",
              { actual: displayLocation(currentUrl()), ...(shown === null ? { unmounting: true } : {}), ...shownElsewhere() },
            ),
          );
        }
        // Seen closed before any newer command could act. A newer one acting during the revision wait (once the
        // traversal is over) does not undo that; anything else that opens an item view again in that time does.
        await settleRevision(beforeRev, readRevision);
        if (pastDeadline(meta.expiresAt)) return finish(expiredFailure("closing the item", null));
        if (epoch === navigationEpoch && isItemModalOpen()) {
          return finish(failure("modal_still_open", "The item view opened again.", { actual: displayLocation(currentUrl()), drifted: true }));
        }
        if (lastPersonSeq > closeStartSeq || lastPersonActivitySeq > closeStartSeq) {
          return finish(
            failure("superseded", "The person acted while closing the item view, so the close is not confirmed.", {
              actual: displayLocation(currentUrl()),
            }),
          );
        }
        return finish(succeed(commandId, { closed: true }, { kind: "no_push" }));
      }
      case "focus_nodes":
      case "set_viewport":
      case "open_inspector":
      case "activate_action":
      case "interact_preview": {
        if (typeof window === "undefined") {
          return finish(failure("unavailable", "Window is not available."));
        }
        if (isNewChatCommand(command)) {
          const confirmed = meta.newChatConfirmed;
          if (!confirmed) return finish(failure("unavailable", "Only a chat in this tab can start a new chat."));
          const outcome = await finish(succeed(commandId, { actionId: NEW_CHAT_ACTION, starts: "when this reply has finished", oldChat: "kept in Chat history" }, { kind: "no_push" }));
          // Only on the server's yes, in time: a refused, lost or late answer leaves the chat as it is.
          if (outcome.ok && outcome.delivery === "delivered" && !pastDeadline(meta.expiresAt)) confirmed();
          return outcome;
        }
        // A handler never gets longer than the command's deadline leaves.
        const timeoutMs = Math.max(
          0,
          Math.min(env.delegatedTimeoutMs ?? DEFAULT_DELEGATED_TIMEOUT_MS, meta.expiresAt === null ? Infinity : meta.expiresAt - Date.now()),
        );
        // Null: the run was stopped or ended before the view answered.
        const response = await new Promise<ClientCommandAckPayload | null>((resolve) => {
          let settled = false;
          let claimed = false;
          const done = (res: ClientCommandAckPayload | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            meta.signal?.removeEventListener("abort", onRunStop);
            resolve(res);
          };
          const onRunStop = () => done(null);
          const timer = setTimeout(() => {
            done(
              claimed || isCanvasHostMounted()
                ? failure("handler_timeout", `The workspace view did not finish ${command.type} in time.`)
                : failure("no_handler", `No active workspace view handled ${command.type}.`),
            );
          }, timeoutMs);
          meta.signal?.addEventListener("abort", onRunStop, { once: true });
          // A late or repeated reply after the first one, after the timeout or after the run stopped, is ignored. One
          // that comes past the deadline before the timer has fired (timers run late in a busy or background tab) fails
          // as expired.
          const respond = (res: CommandResponse) =>
            done(pastDeadline(meta.expiresAt) ? failure("expired", `The command's deadline passed before the workspace view answered ${command.type}.`) : normalizeResponse(commandId, res));
          const detail: ClientCommandEventDetail = { commandId, command, respond };
          const event = new CustomEvent<ClientCommandEventDetail>("stash:client-command", { detail, cancelable: true });
          window.dispatchEvent(event);
          claimed = event.defaultPrevented;
          if (!settled && !event.defaultPrevented && !isCanvasHostMounted()) {
            const fallback = handleNonCanvasClientCommand(commandId, command, {
              previewAckTimeoutMs: env.previewAckTimeoutMs,
            });
            if (fallback) {
              claimed = true;
              void Promise.resolve(fallback).then(respond, (err) =>
                respond({ ok: false, error: err instanceof Error ? err.message : "Client command failed." }),
              );
            }
          }
        });
        if (response === null) return dropped(`the answer to ${command.type} was not acknowledged`);
        return finish(response);
      }
    }
    return finish(failure("client_error", "Unknown client command."));
  };

  meta.signal?.addEventListener("abort", onStop, { once: true });
  try {
    return await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : "Client command failed.";
    return await finish(failure("client_error", message));
  } finally {
    meta.signal?.removeEventListener("abort", onStop);
  }
}

/** Acknowledges a command refused before it ran (expired, displaced, or for another workspace or canvas). */
export function refuseClientCommand(commandId: string, refusal: ClientCommandRefusal, meta: ClientCommandMeta): Promise<AckDelivery> {
  return deliverClientAck(commandId, { ...refusalFailure(refusal, meta), revision: getWorkspaceRevision() }, meta.base);
}

export function ClientCommandBridge() {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const live = useRef({ router, pathname });
  live.current = { router, pathname };

  useEffect(() => {
    watchPage();
    // Next patches the history writes in an effect of its own, which runs after this one: the bridge wraps them again
    // a moment later, outside that patch, to see the app's writes as the app made them (see noteHistoryWrite).
    const rewrap = setTimeout(watchPage, 0);
    // The store checks each command (replay, stopped run, deadline, workspace and canvas) before calling either one.
    const offExecutor = registerClientCommandExecutor(
      (commandId, command, meta) => {
        void executeClientCommand(commandId, command, {
          router: live.current.router,
          pathname: live.current.pathname,
          origin: meta,
        });
      },
      (commandId, _command, refusal, meta) => {
        void refuseClientCommand(commandId, refusal, meta);
      },
    );
    const onFallbackCommand = (ev: Event) => {
      if (ev.defaultPrevented || isCanvasHostMounted()) return;
      const detail = (ev as CustomEvent<ClientCommandEventDetail | undefined>).detail;
      if (!detail || !detail.command || typeof detail.respond !== "function") return;
      const fallback = handleNonCanvasClientCommand(detail.commandId, detail.command);
      if (!fallback) return;
      ev.preventDefault();
      void Promise.resolve(fallback).then(detail.respond, (err) =>
        detail.respond({ ok: false, error: err instanceof Error ? err.message : "Client command failed." }),
      );
    };
    window.addEventListener("stash:client-command", onFallbackCommand);
    return () => {
      clearTimeout(rewrap);
      offExecutor();
      window.removeEventListener("stash:client-command", onFallbackCommand);
    };
  }, []);

  return null;
}
