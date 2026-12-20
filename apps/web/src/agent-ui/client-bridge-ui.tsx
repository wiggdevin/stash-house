"use client";
import { appPath, CLIENT_ACK_BROWSER_REASONS, ITEM_KINDS, ListItemsQuerySchema, unscopedPath, type ClientCommand } from "@stash/schema";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { itemsQueryFor, parseSearchParams, searchHref, type SearchParamsInput } from "@/app/(library)/(browse)/search/search-query";
import { makerApi } from "@/library/maker-api";
import { selection } from "@/library/stores";
import { createStore, lsGet, lsSet, useStore } from "./shared";
import {
  clientCommandRefusal,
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
  ownPushes.length = 0;
  traversal = null;
  leftItem = null;
  addressSeen = null;
  committedAddress = null;
  pushedFrom = null;
  // As a mounted bridge does: every history write and popstate from here on is seen.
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
 * never to the one the tab has moved to since.
 */
export async function deliverClientAck(commandId: string, payload: ClientCommandAckPayload, base?: string): Promise<AckDelivery> {
  if (typeof fetch !== "function") return "failed";
  try {
    const res = await fetch(appPath("/api/agent/client-ack", base === undefined ? undefined : scopeOfBase(base)), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: serializeAck(commandId, payload),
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

/** Only an explicit `ok: true` is a success; anything else becomes a negative ack with a known reason. */
function normalizeResponse(res: unknown): ClientCommandAckPayload {
  if (!isRecord(res)) return failure("client_error", "The workspace view returned no usable response.");
  const revision = typeof res.revision === "number" ? { revision: res.revision } : {};
  if (res.ok === true) {
    return { ok: true, ...(res.result !== undefined ? { result: res.result } : {}), ...revision };
  }
  const reason = ackReasonOf(res.result) ?? "client_error";
  const error = typeof res.error === "string" && res.error.trim() ? res.error : "Client command failed.";
  const details = isRecord(res.result) ? res.result : res.result !== undefined ? { detail: res.result } : {};
  return { ...failure(reason, error, details), ...revision };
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
const DEFAULT_NAVIGATION_VERIFY_MS = 8000;
const MAX_NAVIGATION_VERIFY_MS = 60_000;
const VERIFY_POLL_MS = 25;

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
 * The newest navigation pushed by a command, until its command settles. Next keeps only the newest pending navigation.
 * `from`: the address when it was pushed. `itemId`: the item an item route shows in the modal, or null.
 */
interface InFlightNavigation {
  readonly epoch: number;
  readonly target: URL;
  readonly from: URL | null;
  readonly itemId: string | null;
  /** Its order among this tab's navigations (see navigationSeq). */
  readonly seq: number;
  /**
   * A close's replace to the address the tab shows, to take down an item view Next shows there (see showAddress). Next
   * may already have that address committed, so it has landed only once no item view is mounted.
   */
  readonly closesView?: boolean;
  /** Its command has already failed, but the push was kept because it may be the person's turn (see settle). */
  readonly lingering?: boolean;
  /**
   * Set once the page has shown something Next cannot show with this push still pending: the push landed, or another
   * address was committed. It stays set, so a page that comes back to `from` afterwards does not make it pending again.
   */
  gone?: boolean;
  /** Set once the page has shown the push's exact address, query included. */
  reached?: boolean;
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
 * Orders the navigations this tab sees: each push by a command and each other navigation (every popstate, a close's own
 * traversal included) takes the next number. Clock time cannot order them: a traversal's popstate and the push it lets
 * go can share a millisecond.
 */
let navigationSeq = 0;
const noteOtherNavigation = () => {
  lastOtherNavigationSeq = ++navigationSeq;
};
let watchingPage = false;
let watchedFetch: typeof fetch | null = null;

/**
 * The bridge's recent pushes whose request Next has not sent yet. Next sends it a moment after the push, so a newer
 * command may already have replaced inFlight by then; that request is still a command's own, not someone else's.
 */
const ownPushes: { readonly target: URL; readonly at: number }[] = [];
const OWN_PUSH_MAX = 16;
const OWN_PUSH_REQUEST_MS = 5_000;

/** The event workspace-context.ts dispatches after every history pushState and replaceState. */
const LOCATION_CHANGE_EVENT = "stash:location-change";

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
 * Notes a navigation request that is someone else's: not for a command's own push, and not for the address the tab
 * already shows (router.refresh asks for that page again, and a navigation to it would leave the page where it is).
 */
function noteNavigationRequest(target: URL | null): void {
  if (target === null) return;
  const at = (url: URL | null) => url !== null && samePath(target, url) && sameQuery(target, url);
  const now = Date.now();
  while (ownPushes.length > 0 && now - ownPushes[0]!.at > OWN_PUSH_REQUEST_MS) ownPushes.shift();
  const own = ownPushes.findIndex((p) => at(p.target));
  if (own !== -1) {
    ownPushes.splice(own, 1);
    return;
  }
  const nav = inFlight;
  if (nav !== null && !nav.gone && at(nav.target)) return;
  if (at(currentUrl())) return;
  noteOtherNavigation();
}

/**
 * Watches for navigations that are not the bridge's own and for every address the page commits (see observeAddress).
 * The listeners go on once per tab; the request watch goes back on whenever something has replaced fetch since.
 */
function watchPage(): void {
  if (typeof window === "undefined") return;
  if (typeof globalThis.fetch === "function" && globalThis.fetch !== watchedFetch) {
    const inner = globalThis.fetch;
    const watched = ((input: RequestInfo | URL, init?: RequestInit) => {
      try {
        noteNavigationRequest(navigationRequestTarget(input, init));
      } catch {
        // Never let the watch break a request.
      }
      return inner.call(globalThis, input, init);
    }) as typeof fetch;
    watchedFetch = watched;
    globalThis.fetch = watched;
  }
  // Every history write, the app's own and Next's: what Next has committed, and the entry a push left behind.
  if (window.history.pushState !== watchedPush) {
    watchedPush = watchHistoryWrite(window.history.pushState, true);
    window.history.pushState = watchedPush;
  }
  if (window.history.replaceState !== watchedReplace) {
    watchedReplace = watchHistoryWrite(window.history.replaceState, false);
    window.history.replaceState = watchedReplace;
  }
  if (committedAddress === null) committedAddress = locationAddress();
  if (addressSeen === null) noteHistory();
  if (watchingPage) return;
  watchingPage = true;
  window.addEventListener("popstate", notePopstate, { capture: true, passive: true });
  window.addEventListener("popstate", observeAddress, { capture: true, passive: true });
  window.addEventListener(LOCATION_CHANGE_EVENT, observeAddress);
}

/** The address the tab shows: path and query, without the fragment. */
const locationAddress = () => `${window.location.pathname}${window.location.search}`;

/** The address the tab showed at the last history write or popstate the bridge saw. */
let addressSeen: string | null = null;
/**
 * The address Next has committed: the one its view belongs to. Next writes history on every commit (its own pushState
 * or replaceState), and a history write from the app is synced to Next as a restore at that address, so every write
 * sets it; so does a popstate with state, which Next restores. A popstate without state does not: it reaches an entry a
 * fragment link made, which Next ignores (it acts only on entries it made), so after a traversal to such an entry on
 * another route the tab shows one address while Next still shows, and has pending, what it had before.
 */
let committedAddress: string | null = null;
/**
 * The address of the entry before the current one, known only from a history push until the next popstate: a push
 * leaves the entry the tab was on behind it, and only a traversal or a fragment link (both fire a popstate) changes
 * which entry is current. A replace changes the current entry, not the one behind.
 */
let pushedFrom: string | null = null;
let watchedPush: History["pushState"] | null = null;
let watchedReplace: History["replaceState"] | null = null;
function noteHistory(): void {
  addressSeen = locationAddress();
}
function watchHistoryWrite(inner: History["pushState"], adds: boolean): History["pushState"] {
  return function watchedHistoryWrite(...args: Parameters<History["pushState"]>) {
    const from = locationAddress();
    const out = inner.apply(window.history, args);
    try {
      noteHistory();
      committedAddress = addressSeen;
      if (adds) pushedFrom = from;
    } catch {
      // Never let the watch break a history write.
    }
    return out;
  };
}

/**
 * A popstate. Next acts only on one with state: it restores that entry, dropping whatever navigation it has pending, so
 * that is a navigation the bridge did not push (the bridge's own close going back included), and Next's view now
 * belongs to that address. One without state comes from an entry a fragment link made, which Next ignores: following
 * such a link, or a traversal to such an entry, even one on another route. It leaves Next's view and its pending
 * navigation as they were, so it does not count, and the committed address stays. Either way the entry behind the
 * current one is no longer known.
 */
function notePopstate(event: Event): void {
  const state = (event as PopStateEvent).state as unknown;
  const before = addressSeen;
  noteHistory();
  pushedFrom = null;
  if (state !== null && state !== undefined) {
    committedAddress = addressSeen;
    noteOtherNavigation();
  }
  traversal?.onPopstate(state, before);
}

/** A navigation the bridge did not push has started since `nav` was pushed, so what Next has pending may be that one. */
const otherNavigationSince = (nav: InFlightNavigation) => lastOtherNavigationSeq > nav.seq;

/**
 * The history traversal a close_modal started, from then until Next has applied it. Next applies a traversal only when
 * its popstate arrives, a moment after it starts (39 ms in the browser, later on a busy tab), and the traversal drops
 * whatever navigation Next has pending then. So while one is outstanding, no command that navigates or closes acts:
 * each waits for it (traversalOver), and one whose own wait or deadline runs out first is refused with nothing
 * changed, since its push could be dropped.
 *
 * The traversal is owned apart from its command, which may have been answered long before (it timed out, or its run
 * was stopped). It ends only when it is known to have been applied, or known not to happen, never on a timer: a later
 * back would undo whatever had acted meanwhile.
 * - With the Navigation API (Chrome, Edge, Firefox 147 and Safari 26.2 on), the close goes by its key to the entry the
 *   item view was opened from (navigation.traverseTo): the nearest earlier one at another address, so an entry only a
 *   fragment change made is passed over. It is applied when that traversal commits there and its popstate has come;
 *   one that throws, is cancelled, or commits anywhere else, does not happen. Entries added meanwhile (a fragment
 *   change, say) change nothing: the key names the entry.
 * - Without it, a popstate does not say which entry it came from, so the close goes back only when it can see that back
 *   happen: when the entry behind is known (the item view was opened by a push, and no popstate has come since, see
 *   pushedFrom) and is at another address. It calls router.back() (one that throws does not happen), and the back is
 *   applied at the first popstate with state, or without state at another address. A popstate without state at the
 *   same address is never taken for it: following a fragment link fires one, with or without a new entry
 *   (location.replace, or a full history), and so would a back between two fragments of one page, which the close
 *   never makes. With the entry behind unknown, or at the same address, the close does not go back at all.
 * Once applied at an entry Next made, the item view the back left is remembered until it has unmounted (see leftItem),
 * so a later close never takes that view for one still open and goes back again. At an entry a fragment link made, Next
 * ignores the traversal and keeps showing the item view: the close then shows the page at that address instead (see
 * viewBehindAddress).
 */
type TraversalOutcome = "applied" | "not_applied";
interface Traversal {
  /** The item the modal showed when the traversal started. */
  readonly fromItem: string | null;
  /** Set once it has been applied at the entry it was meant for. */
  applied: boolean;
  /** Once applied: whether that entry is one Next made (it has history state), so that Next applies the traversal. */
  reachedNextEntry: boolean;
  /** Resolves when ownership ends: applied, or known not to happen. */
  readonly done: Promise<TraversalOutcome>;
  /** Called with each popstate while it is outstanding, and the address the tab showed just before it. */
  readonly onPopstate: (state: unknown, before: string | null) => void;
}
let traversal: Traversal | null = null;

/**
 * The item a close's back has left, from when the back was applied until its view is gone. Next unmounts that view a
 * moment later (much later on a busy tab), and until then no close may take it for an item still open: going back
 * again would leave the page the back reached. See leftViewShown.
 */
let leftItem: string | null = null;

/**
 * Whether the item view a close's back has left is still shown somewhere other than that item's own route. It is
 * forgotten once that view is gone (any later navigation by Next unmounts it), or once the address is that item's own
 * route (the back reached another entry of the same item, whose view stays). A navigation meanwhile does not forget
 * it: the view on screen is still the one going away.
 */
function leftViewShown(): boolean {
  const item = leftItem;
  if (item === null) return false;
  const here = currentUrl();
  if (mountedItemView(item) !== "modal" || (here !== null && itemRouteId(here) === item)) {
    leftItem = null;
    return false;
  }
  return true;
}

/**
 * Whether the item view shown belongs to another address than the one the tab shows: the modal shows an item, and the
 * address is not that item's route. Next commits an item view only at its item's route and unmounts it with any other
 * commit, so this means Next has not committed the address the tab shows: a traversal reached an entry a fragment link
 * made, which Next ignores. Going back from here would go back from that entry, not from the item view; showing the
 * page at the address the tab shows (a replace navigation there) closes the view instead.
 */
function viewBehindAddress(): boolean {
  const shown = modalItemId();
  if (shown === null || typeof window === "undefined") return false;
  const at = parseHref(locationAddress());
  return at !== null && itemRouteId(at) !== shown;
}

/**
 * What a close's applied back shows: "closed" once no item view is mounted, "open" once the address it reached shows
 * its own item view, null while the view it left is still going away.
 */
function viewAfterBack(): "closed" | "open" | null {
  if (!isItemModalOpen()) return "closed";
  const here = currentUrl();
  const id = here === null ? null : itemRouteId(here);
  return id !== null && mountedItemView(id) === "modal" ? "open" : null;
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

/**
 * Starts going back from the item view, and owns the traversal from now on. Nothing is started for "no_entry" (there is
 * no earlier entry of this document to go back to) or for "unverifiable" (without the Navigation API, the entry behind
 * is not known to be at another address, so the back could not be seen to happen: see Traversal).
 */
function startTraversal(router: CommandRouterLike): Traversal | "no_entry" | "unverifiable" {
  watchPage();
  noteHistory();
  const api = navigationApi();
  const current = api?.currentEntry ?? null;
  const target = api && current ? entryBefore(api.entries(), current) : undefined;
  if (api && current && (!target || !target.sameDocument)) return "no_entry";
  const viaApi = api !== null && current !== null && target !== undefined;
  if (!viaApi && (pushedFrom === null || pushedFrom === locationAddress())) return "unverifiable";
  let resolve!: (outcome: TraversalOutcome) => void;
  const done = new Promise<TraversalOutcome>((r) => (resolve = r));
  let ended = false;
  // Ownership ends a task after the popstate that applied it, never inside its dispatch: Next restores the entry in its
  // own popstate listener, which may run after the bridge's, and a push made before that restore would be dropped.
  const end = (outcome: TraversalOutcome, reachedState?: unknown) => {
    if (ended) return;
    ended = true;
    if (outcome === "applied") {
      t.applied = true;
      t.reachedNextEntry = reachedState !== null && reachedState !== undefined;
      // Next goes on to unmount the view only at an entry it made; at one a fragment link made, the view stays.
      if (t.fromItem !== null && t.reachedNextEntry) leftItem = t.fromItem;
    }
    setTimeout(() => {
      if (traversal === t) traversal = null;
      resolve(outcome);
    }, 0);
  };
  let popped = false;
  let poppedState: unknown = null;
  let committed = false;
  const t: Traversal = {
    fromItem: modalItemId(),
    applied: false,
    reachedNextEntry: false,
    done,
    onPopstate: (state, before) => {
      if (viaApi) {
        // The traversal's own popstate comes with its commit; whichever is seen second applies it.
        popped = true;
        poppedState = state;
        if (committed) end("applied", state);
        return;
      }
      // Without the Navigation API a popstate does not say which entry it came from. One with state is a traversal
      // (Next made that entry). One without state that changed the address is a traversal too, since a fragment link
      // keeps the address. One without state at the same address is never taken for the back (see Traversal). A
      // person's own back or forward in that time is taken as the close's; the close then reports what the page shows.
      if ((state !== null && state !== undefined) || (before !== null && locationAddress() !== before)) end("applied", state);
    },
  };
  traversal = t;
  if (viaApi) {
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
        if (api.currentEntry?.key !== target.key) return end("not_applied");
        committed = true;
        if (popped) end("applied", poppedState);
      },
      () => end("not_applied"),
    );
  } else {
    try {
      router.back();
    } catch {
      // Nothing was started, so nothing is owned.
      end("not_applied");
    }
  }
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

type VerifyOutcome = "matched" | "superseded" | "expired" | "cancelled" | "timeout" | "drifted";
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
 * The address the page is at as far as Next is concerned: the one it has committed (see committedAddress), which is the
 * address the tab shows except after a traversal to an entry a fragment link made on another route. Arrival, a push
 * still pending or gone, and the board filters apply to are all judged by it.
 */
function currentUrl(): URL | null {
  if (typeof window === "undefined") return null;
  return parseHref(committedAddress ?? locationAddress());
}

function displayLocation(url: URL | null): string | null {
  return url ? `${url.pathname}${url.search}` : null;
}

/** The tab's address with its fragment. */
function displayAddress(): string | null {
  return typeof window === "undefined" ? null : `${window.location.pathname}${window.location.search}${window.location.hash}`;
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

const workspaceOf = (pathname: string) => /^\/w\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1] ?? null;

/** Same route in the same workspace: an address in another workspace, or none where one was expected, never matches. */
function samePath(actual: URL, expected: URL): boolean {
  const a = normalizePathname(actual.pathname);
  const e = normalizePathname(expected.pathname);
  return workspaceOf(a) === workspaceOf(e) && a === e;
}

/**
 * Every requested query parameter is present with the same values, a repeated key's values in the same order: pages
 * read the first value (?q=Synthetic&q=Warm searches for Synthetic), so ?q=Warm&q=Synthetic is another address. The
 * page may add other keys.
 */
function paramsInclude(actual: URLSearchParams, expected: URLSearchParams): boolean {
  for (const key of new Set(expected.keys())) {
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
 * Supersession and the deadline are checked before the state, so a state that a newer command (or a late frame)
 * produced is never reported as this command's success. The first check runs after a frame, so an instant or
 * already-true state succeeds even with a zero wait.
 */
async function awaitState(matches: () => boolean, epoch: number, limits: VerifyLimits): Promise<VerifyOutcome> {
  await nextFrame();
  for (;;) {
    observeAddress();
    if (epoch !== navigationEpoch) return "superseded";
    if (limits.signal?.aborted) return "cancelled";
    if (pastDeadline(limits.expiresAt)) return "expired";
    if (matches()) return "matched";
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
): Promise<VerifyOutcome> {
  const outcome = await awaitState(matches, epoch, limits);
  if (outcome !== "matched") return outcome;
  await settleRevision(beforeRev, readRevision);
  if (epoch !== navigationEpoch) return "superseded";
  if (limits.signal?.aborted) return "cancelled";
  if (pastDeadline(limits.expiresAt)) return "expired";
  return matches() ? "matched" : "drifted";
}

interface NavigationStart {
  readonly options?: { scroll?: boolean };
  /** Replace the current entry (router.replace) rather than push one. */
  readonly replace?: boolean;
  /** See InFlightNavigation.closesView. */
  readonly closesView?: boolean;
  /** The item the address shows in the modal; by default read from an item route. */
  readonly itemId?: string | null;
  /** The command's turn, when it claimed one before an await. */
  readonly turn?: number;
}

/** Pushes a command's navigation and makes it the newest one: older commands still waiting are superseded. */
function startNavigation(router: CommandRouterLike, target: string, expected: URL, start: NavigationStart = {}): number {
  watchPage();
  const epoch = act(start.turn ?? claimTurn());
  inFlight = {
    epoch,
    target: expected,
    from: currentUrl(),
    itemId: start.itemId !== undefined ? start.itemId : itemRouteId(expected),
    seq: ++navigationSeq,
    ...(start.closesView === true ? { closesView: true } : {}),
  };
  const requested = parseHref(target);
  if (requested !== null) {
    ownPushes.push({ target: requested, at: Date.now() });
    if (ownPushes.length > OWN_PUSH_MAX) ownPushes.shift();
  }
  if (start.replace === true && router.replace) {
    if (start.options) router.replace(target, start.options);
    else router.replace(target);
  } else if (start.options) router.push(target, start.options);
  else router.push(target);
  return epoch;
}

const sameAddress = (a: URL, b: URL) => samePath(a, b) && a.search === b.search;

/**
 * The command that pushed `epoch` has its answer: its navigation no longer counts as pending. After a wait that failed
 * (timeout, expired, or the run stopped) with the page still where it was when the push was made, Next may still be
 * loading it (it has no navigation timeout), so the push is discarded: a command acknowledged as failed, or of a run
 * that was stopped, cannot land afterwards. A page that
 * moved anywhere since the push, to the target or elsewhere, has nothing of this command left pending, even if it has
 * come back since. A superseded command's entry is
 * already gone (a newer command replaced or cleared it), so this never touches a newer one.
 *
 * If another navigation has started since the push (the person followed a link, used a hotkey or form that navigates,
 * or went back), what Next has pending may be that one, so nothing is discarded. Returns true then: the failure ack
 * says the command's navigation may still land. A key or click that starts no navigation changes nothing here.
 */
function settle(epoch: number, outcome: VerifyOutcome): boolean {
  if (inFlight?.epoch !== epoch) return false;
  const nav = inFlight;
  inFlight = null;
  if (outcome !== "timeout" && outcome !== "expired" && outcome !== "cancelled") return false;
  const now = currentUrl();
  if (!nav.from || !now || !stillPending(nav, now) || !sameAddress(now, nav.from)) return false;
  if (otherNavigationSince(nav)) {
    // Still tracked, so a later close or page open does not report a state this push may yet undo.
    const kept: InFlightNavigation = { ...nav, lingering: true };
    inFlight = kept;
    forgetWhenSettled(kept);
    return true;
  }
  discardPendingNavigation();
  return false;
}

const mayLand = (yes: boolean) => (yes ? { mayStillLand: true } : {});

function itemRouteId(url: URL): string | null {
  return /^\/i\/([^/]+)$/.exec(normalizePathname(unscopedPath(url.pathname)))?.[1] ?? null;
}

/**
 * A command's navigation that has not landed: Next has it pending. An item open has landed once its item shows in the
 * modal, not when the address matches: on a full item page the address is already the item's.
 */
function pendingNavigation(here: URL | null): InFlightNavigation | null {
  if (inFlight === null || here === null) return null;
  if (!stillPending(inFlight, here)) {
    if (inFlight.lingering) inFlight = null;
    return null;
  }
  return inFlight;
}

/**
 * Whether Next may still have `nav` pending. Once the page has committed any address after the push, its own or
 * another, Next has dropped or landed it: Next keeps only the newest navigation and commits nothing older. Either one
 * marks the push gone for good, so the person going elsewhere and coming back to `from` does not make it pending again.
 */
function stillPending(nav: InFlightNavigation, here: URL): boolean {
  if (samePath(here, nav.target) && sameQuery(here, nav.target)) nav.reached = true;
  if (nav.gone) return false;
  if (!pendingAt(nav, here)) {
    nav.gone = true;
    return false;
  }
  return true;
}

/**
 * The address check behind stillPending. A push has landed only once its whole address shows, query included: from
 * /search?q=cold, a push to /search?q=warm is on the same route but has not landed, nor has one from /i/it_1?q=cold to
 * /i/it_1?q=warm while the modal already shows it_1. An item route has landed once its item also shows in the modal;
 * until then its address alone (on that item's full page, or while the modal mounts) keeps it pending. A close's
 * replace that takes an item view down has landed once no item view shows at its address.
 */
function pendingAt(nav: InFlightNavigation, here: URL): boolean {
  const atTarget = samePath(here, nav.target) && sameQuery(here, nav.target);
  if (nav.itemId !== null) {
    if (atTarget && mountedItemView(nav.itemId) === "modal") return false;
    return nav.from === null || sameAddress(here, nav.from) || atTarget;
  }
  if (nav.closesView === true) {
    if (atTarget && !isItemModalOpen()) return false;
    return nav.from === null || sameAddress(here, nav.from) || atTarget;
  }
  if (atTarget) return false;
  return nav.from === null || sameAddress(here, nav.from);
}

/** The same query parameters with the same values, in any order. */
const sameQuery = (a: URL, b: URL) => paramsInclude(a.searchParams, b.searchParams) && paramsInclude(b.searchParams, a.searchParams);

/**
 * Checks the tracked push against the address the page shows now, so that an address shown only for a moment still
 * marks it gone. Runs on every poll of a command's wait, on each tick that tracks a kept push, and on every history
 * change (popstate, and workspace-context's event for pushState and replaceState).
 */
function observeAddress(): void {
  const nav = inFlight;
  const here = nav === null ? null : currentUrl();
  if (nav !== null && here !== null) stillPending(nav, here);
}

/** How long a push kept after its command failed is still tracked: past this, it is taken as gone. */
const MAX_LINGER_MS = 60_000;

/**
 * Watches a kept push until it lands or the page commits something else, and then stops tracking it, so a later
 * command never reports as pending a push that has since landed, even if the page has come back to its address.
 */
function forgetWhenSettled(nav: InFlightNavigation): void {
  const until = Date.now() + MAX_LINGER_MS;
  const tick = () => {
    if (inFlight !== nav) return;
    const here = currentUrl();
    if (here === null || Date.now() >= until || !stillPending(nav, here)) {
      inFlight = null;
      return;
    }
    setTimeout(tick, VERIFY_POLL_MS * 4);
  };
  setTimeout(tick, VERIFY_POLL_MS * 4);
}

/**
 * Makes Next drop a navigation it has not committed. A history replace with the address the tab shows is a restore of
 * the current page from its own tree (Next syncs history.replaceState through ACTION_RESTORE): no request is made and
 * no route is intercepted, so it shows nothing new, even on a full item page, and the pending navigation is discarded.
 * It is always the address the tab shows, fragment included, even where Next's view belongs to another (see
 * committedAddress): the replace changes the current entry, and must not move it off the entry the person is on.
 */
function discardPendingNavigation(): void {
  window.history.replaceState(null, "", `${locationAddress()}${window.location.hash}`);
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

function supersededFailure(what: string, expected: string | null): ClientCommandAckPayload {
  return failure("superseded", `A newer UI command replaced this one before ${what} was confirmed.`, {
    ...(expected !== null ? { expected } : {}),
    actual: displayLocation(currentUrl()),
  });
}

function expiredFailure(what: string, expected: string | null, mayStillLand = false): ClientCommandAckPayload {
  return failure("expired", `The command's deadline passed before ${what} was confirmed.`, {
    ...(expected !== null ? { expected } : {}),
    actual: displayLocation(currentUrl()),
    ...mayLand(mayStillLand),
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
  /^\/(?:api|media|export|_next|auth|ingest)(?:\/|$)/.test(path) || /^\/makes\/site\/[^/]+\/[^/]+(?:\/|$)/.test(path);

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
  if (isRouteHandlerPath(normalizePathname(unscopedPath(url.pathname)))) {
    return { refused: failure("invalid_href", "Only in-app pages are allowed, not API, media, export or other non-page addresses.", { requested: href }) };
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
        finishAck({
          ok: true,
          result:
            data.result !== undefined
              ? data.result
              : {
                  action: command.action,
                  targetId: command.targetId ?? null,
                  selector: command.selector ?? null,
                  via: "iframe-postMessage",
                },
        });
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
  performNonCanvasDomAction(target, command);
  return {
    ok: true,
    result: {
      action: command.action,
      targetId: command.targetId ?? null,
      selector: command.selector ?? null,
      via: "dom",
    },
  };
}

export function handleNonCanvasClientCommand(
  commandId: string,
  command: ClientCommand,
  opts?: { previewAckTimeoutMs?: number },
): CommandResponse | Promise<CommandResponse> | null {
  if (typeof window === "undefined") return null;
  if (command.type === "activate_action" && command.actionId === "chrome:refresh") {
    window.dispatchEvent(new CustomEvent("stash:chrome-updated"));
    return { ok: true, result: { actionId: command.actionId, refreshed: true } };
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
  const finish = async (answer: ClientCommandAckPayload): Promise<ClientCommandOutcome> => {
    if (cancelled()) {
      return dropped("its answer was not acknowledged", { unacknowledged: answer.ok ? "ok" : (ackReasonOf(answer.result) ?? "client_error") });
    }
    // The server has settled a command past its deadline as timed out, so a success that comes later is not one.
    const payload =
      answer.ok && pastDeadline(meta.expiresAt)
        ? { ...failure("expired", "The command's deadline passed before its result could be acknowledged.", { late: "ok" }), ...(answer.revision !== undefined ? { revision: answer.revision } : {}) }
        : answer;
    const full: ClientCommandAckPayload = { ...payload, revision: payload.revision ?? readRevision() };
    const delivery = await deliverClientAck(commandId, full, meta.base);
    return { ...full, delivery };
  };
  const waitMs = clampVerifyMs(env.navigationWaitMs);
  const limits = (): VerifyLimits => ({ waitUntil: Date.now() + waitMs, expiresAt: meta.expiresAt, signal: meta.signal });
  /** How long the command may wait before it acts (a lookup, a close's traversal): its own wait from when it arrived. */
  const waitLimits = limits();
  /** After a pushed navigation's wait ended because the run stopped: it was discarded, or kept for another. */
  const droppedPush = (what: string, mayStillLand: boolean) =>
    dropped(mayStillLand ? `${what} may still land` : `${what} was discarded`, mayLand(mayStillLand));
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
  /** A close's traversal was still outstanding when the command's wait ended: it does not act, since its push could be dropped. */
  const traversalFailure = (waited: Exclude<TraversalWait, "over">, what: string, target: string | null) =>
    waited === "cancelled"
      ? dropped(`${what} did not run`)
      : waited === "expired"
        ? finish(expiredFailure(what, target))
        : finish(
            failure("unavailable", `An earlier close is still going back in history, so ${what} did not run; nothing was changed.`, {
              ...(target !== null ? { expected: target } : {}),
              actual: displayLocation(currentUrl()),
              backPending: true,
            }),
          );

  /**
   * A close where Next shows an item view at an address that is not its own (see viewBehindAddress): it shows the page
   * at the address the tab shows with a replace navigation, which makes Next render that page and gives the entry
   * Next's own state. It adds no entry and goes nowhere else, so nothing is left to go back from. It is the close's own
   * navigation, verified like one: a newer command supersedes it, and a stop discards it. The view is closed once Next
   * has committed that address and no item view is mounted.
   */
  const showAddress = async (beforeRev: number): Promise<ClientCommandOutcome> => {
    const shown = `${locationAddress()}${window.location.hash}`;
    const expected = isSafeInternalHref(shown) ? parseHref(shown) : null;
    if (expected === null || typeof env.router.replace !== "function") {
      return finish(
        failure("modal_still_open", `The item view is open over ${shown}, and this tab cannot show the page there; nothing was changed.`, {
          actual: displayLocation(currentUrl()),
          shownAddress: shown,
          viewBehindAddress: true,
        }),
      );
    }
    const itemThere = itemRouteId(expected);
    const epoch = startNavigation(env.router, shown, expected, {
      options: { scroll: false },
      replace: true,
      itemId: itemThere,
      closesView: itemThere === null,
      turn,
    });
    ownPush = epoch;
    const there = () => {
      const now = currentUrl();
      return now !== null && sameAddress(now, expected) && (itemThere === null ? !isItemModalOpen() : mountedItemView(itemThere) === "modal");
    };
    const outcome = await confirmState(there, epoch, limits(), beforeRev, readRevision);
    const mayStillLand = settleOwn(epoch, outcome);
    if (outcome === "cancelled") return droppedPush(`showing the page at ${shown}`, mayStillLand);
    if (outcome === "superseded") return finish(supersededFailure("closing the item", null));
    if (outcome === "expired") return finish(expiredFailure("closing the item", null, mayStillLand));
    if (outcome === "timeout" || outcome === "drifted") {
      return finish(
        failure("modal_still_open", `The item view is still open: the page at ${shown} did not show.`, {
          actual: displayLocation(currentUrl()),
          shownAddress: shown,
          viewBehindAddress: true,
          ...(outcome === "drifted" ? { drifted: true } : {}),
          ...mayLand(mayStillLand),
        }),
      );
    }
    if (isItemModalOpen()) {
      return finish(failure("modal_still_open", `The page at ${shown} is another item's view.`, { actual: displayLocation(currentUrl()), shownAddress: shown }));
    }
    return finish({ ok: true, result: { closed: true } });
  };

  // The navigation this command has pushed, until it settles. A stop discards it at once, before Next can commit it: a
  // poll would leave it time to land.
  let ownPush: number | null = null;
  let settledOnStop: boolean | null = null;
  const onStop = () => {
    if (ownPush === null) return;
    settledOnStop = settle(ownPush, "cancelled");
    ownPush = null;
  };
  const settleOwn = (epoch: number, outcome: VerifyOutcome): boolean => {
    ownPush = null;
    return settledOnStop ?? settle(epoch, outcome);
  };

  const refusal = clientCommandRefusal(command, meta);
  if (refusal) return finish(refusalFailure(refusal, meta));

  meta.signal?.addEventListener("abort", onStop, { once: true });
  try {
    switch (command.type) {
      case "navigate": {
        const resolved = navigationTarget(command.href, meta);
        if ("refused" in resolved) return finish(resolved.refused);
        const { target } = resolved;
        const expected = isSafeInternalHref(target) ? parseHref(target) : null;
        if (!expected) {
          return finish(failure("invalid_href", "Only in-app paths are allowed"));
        }
        const skipped = () => finish({ ok: true, result: { skipped: true, reason: "follow_off", href: command.href } });
        if (!getFollowAgent()) return skipped();
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const what = `navigation to ${target}`;
        for (let t = traversal; t !== null; t = traversal) {
          const waited = await traversalOver(t, waitLimits);
          if (waited !== "over") return traversalFailure(waited, what, target);
        }
        const stop = notToAct(what, target);
        if (stop) return stop;
        // Follow may have been turned off while the command waited.
        if (!getFollowAgent()) return skipped();
        const beforeRev = readRevision();
        // On an item's own full page (shown, not a not-found page) the address already matches. In-app navigation to it
        // shows the item in the modal, so arrival is the modal, not the address.
        const itemId = itemRouteId(expected);
        const from = currentUrl();
        const needsModal = itemId !== null && from !== null && samePath(from, expected) && mountedItemView(itemId) === "page";
        const epoch = startNavigation(env.router, target, expected, { turn });
        ownPush = epoch;
        const pushed = inFlight;
        // The page may add parameters once it has landed, but the unchanged starting address is not arrival unless it
        // is exactly the requested one: from /search?q=cold&kind=image, a push to /search?q=cold has not landed yet.
        const fromIsTarget = from !== null && samePath(from, expected) && sameQuery(from, expected);
        const unmoved = (now: URL) => from !== null && !fromIsTarget && sameAddress(now, from) && !pushed?.reached;
        // A requested fragment is part of the address: the page is there only while the address ends in it.
        const wantHash = expected.hash;
        const shownAt = () => (wantHash === "" ? displayLocation(currentUrl()) : displayAddress());
        const atTarget = () => {
          const now = currentUrl();
          return (
            now !== null &&
            samePath(now, expected) &&
            paramsInclude(now.searchParams, expected.searchParams) &&
            (wantHash === "" || window.location.hash === wantHash) &&
            !unmoved(now) &&
            (!needsModal || (itemId !== null && mountedItemView(itemId) === "modal"))
          );
        };
        const outcome = await confirmState(atTarget, epoch, limits(), beforeRev, readRevision);
        const mayStillLand = settleOwn(epoch, outcome);
        if (outcome === "cancelled") return droppedPush(`the navigation to ${target}`, mayStillLand);
        if (outcome === "superseded") return finish(supersededFailure(what, target));
        if (outcome === "expired") return finish(expiredFailure(what, target, mayStillLand));
        if (outcome === "timeout" || outcome === "drifted") {
          const actual = shownAt();
          return finish(
            failure("navigation_mismatch", `Navigation to ${target} was not confirmed; the page is at ${actual ?? "an unknown address"}.`, {
              expected: target,
              actual,
              ...(outcome === "drifted" ? { drifted: true } : {}),
              ...mayLand(mayStillLand),
            }),
          );
        }
        return finish({ ok: true, result: { navigated: target, location: shownAt() } });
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
        for (let t = traversal; t !== null; t = traversal) {
          const waited = await traversalOver(t, waitLimits);
          if (waited !== "over") return traversalFailure(waited, "the filters", firstTarget);
        }
        const stop = notToAct("the filters", firstTarget);
        if (stop) return stop;
        // Planned again from the page it now acts on: a wait (the lookup, a close going back) can change the page, and
        // with it the board the filters are scoped to.
        const plan = planFilters(command.query, currentUrl());
        if (!plan.ok) return planned(plan);
        const target = underBase(meta.base, plan.href);
        const expected = isSafeInternalHref(target) ? parseHref(target) : null;
        if (!expected) return finish(failure("invalid_href", "Filters did not produce an in-app address"));
        const applied = () => {
          const now = currentUrl();
          return (
            now !== null &&
            samePath(now, expected) &&
            JSON.stringify(effectiveQuery(searchParamsInput(now.searchParams))) === JSON.stringify(plan.query) &&
            searchPageMounted()
          );
        };
        const beforeRev = readRevision();
        const epoch = startNavigation(env.router, target, expected, { itemId: null, turn });
        ownPush = epoch;
        const outcome = await confirmState(applied, epoch, limits(), beforeRev, readRevision);
        const mayStillLand = settleOwn(epoch, outcome);
        if (outcome === "cancelled") return droppedPush("the filters", mayStillLand);
        if (outcome === "superseded") return finish(supersededFailure("the filters", target));
        if (outcome === "expired") return finish(expiredFailure("the filters", target, mayStillLand));
        if (outcome === "timeout" || outcome === "drifted") {
          const now = currentUrl();
          return finish(
            failure("filters_mismatch", `Filters were not applied; the page is at ${displayLocation(now) ?? "an unknown address"}.`, {
              expected: target,
              actual: displayLocation(now),
              expectedQuery: plan.query,
              actualQuery: now ? effectiveQuery(searchParamsInput(now.searchParams)) : null,
              searchPage: searchPageMounted(),
              ...(outcome === "drifted" ? { drifted: true } : {}),
              ...mayLand(mayStillLand),
            }),
          );
        }
        const now = currentUrl();
        return finish({
          ok: true,
          result: { href: target, query: plan.query, filters: now ? filterState(now) : filterState(expected) },
        });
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
        return finish({ ok: true, result: { ids: [...selection.get().ids] } });
      }
      case "open_item": {
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const presentation = command.modal === false ? "page" : "modal";
        const target = underBase(meta.base, `/i/${encodeURIComponent(command.id)}`);
        const expected = parseHref(target);
        if (!expected) return finish(failure("invalid_href", "Item address is not valid"));
        const what = `opening item ${command.id}`;
        for (let t = traversal; t !== null; t = traversal) {
          const waited = await traversalOver(t, waitLimits);
          if (waited !== "over") return traversalFailure(waited, what, target);
        }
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
          const pending = pendingNavigation(here);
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
          const epoch = act(turn);
          inFlight = null;
          if (pending) discardPendingNavigation();
          const beforeRev = readRevision();
          const stays = () => mountedItemView(command.id) === "page" && samePath(currentUrl() ?? here, here);
          const outcome = await confirmState(stays, epoch, limits(), beforeRev, readRevision);
          if (outcome === "cancelled") return dropped(`showing item ${command.id} was not confirmed`);
          if (outcome === "superseded") return finish(supersededFailure(`showing item ${command.id}`, null));
          if (outcome === "expired") return finish(expiredFailure(`showing item ${command.id}`, null));
          if (outcome !== "matched") {
            return finish(
              failure("item_not_open", `Item ${command.id} is no longer shown; the page is at ${displayLocation(currentUrl()) ?? "an unknown address"}.`, {
                id: command.id,
                presentation,
                shown: mountedItemView(command.id),
                actual: displayLocation(currentUrl()),
                drifted: true,
              }),
            );
          }
          return finish({
            ok: true,
            result: {
              id: command.id,
              presentation,
              href: displayLocation(here),
              ...(pending ? { discarded: displayLocation(pending.target) } : {}),
            },
          });
        }
        const shown = () => {
          const now = currentUrl();
          return now !== null && samePath(now, expected) && mountedItemView(command.id) === "modal";
        };
        const beforeRev = readRevision();
        const epoch = startNavigation(env.router, target, expected, { options: { scroll: false }, itemId: command.id, turn });
        ownPush = epoch;
        const outcome = await confirmState(shown, epoch, limits(), beforeRev, readRevision);
        const mayStillLand = settleOwn(epoch, outcome);
        if (outcome === "cancelled") return droppedPush(what, mayStillLand);
        if (outcome === "superseded") return finish(supersededFailure(what, target));
        if (outcome === "expired") return finish(expiredFailure(what, target, mayStillLand));
        if (outcome === "timeout" || outcome === "drifted") {
          const now = currentUrl();
          const atAddress = now !== null && samePath(now, expected);
          return finish(
            failure(
              "item_not_open",
              atAddress
                ? `Item ${command.id} is not shown at ${target}; it may not exist.`
                : `Item ${command.id} did not open; the page is at ${displayLocation(now) ?? "an unknown address"}.`,
              {
                id: command.id,
                presentation,
                expected: target,
                actual: displayLocation(now),
                shown: mountedItemView(command.id),
                ...(outcome === "drifted" ? { drifted: true } : {}),
                ...mayLand(mayStillLand),
              },
            ),
          );
        }
        return finish({ ok: true, result: { id: command.id, presentation, href: target } });
      }
      case "close_modal": {
        // After an earlier close's traversal, the item may be closed already, or still going away: one close never goes
        // back twice. Waiting for the view to go may fail this close, but never lets it go back again.
        for (;;) {
          for (let t = traversal; t !== null; t = traversal) {
            const waited = await traversalOver(t, waitLimits);
            if (waited !== "over") return traversalFailure(waited, "closing the item", null);
          }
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
        const pending = pendingNavigation(here);
        const unlanded = pending !== null && pending.itemId !== null ? pending : null;
        if (!unlanded && !isItemModalOpen()) return finish({ ok: true, result: { closed: false } });
        if (unlanded && !isItemModalOpen() && otherNavigationSince(unlanded)) {
          // Another navigation has started since the open was pushed: what Next has pending may be that one, which a
          // discard would cancel. Nothing is touched, and the close fails: the open may still land and show the item.
          return finish(
            failure("modal_still_open", "An earlier open may still show the item: the person has started a navigation that discarding it would cancel.", {
              closed: false,
              actual: displayLocation(here),
              pending: displayLocation(unlanded.target),
              mayStillLand: true,
            }),
          );
        }
        if (isItemModalOpen() && pending !== null && otherNavigationSince(pending)) {
          // Going back would also drop what Next has pending, which may be the person's own navigation. Nothing is
          // touched: the modal stays open, and the ack says why.
          return finish(
            failure("modal_still_open", "The item view is still open: the person has started a navigation that closing now would cancel.", {
              actual: displayLocation(here),
              pending: displayLocation(pending.target),
              mayStillLand: true,
            }),
          );
        }
        // The close acts, so it is the newest command: an older one still waiting is superseded.
        const epoch = act(turn);
        inFlight = null;
        const beforeRev = readRevision();
        if (unlanded && here && !isItemModalOpen()) {
          // Nothing is open yet. Discarding the unlanded open means a late open cannot land after this close and
          // leave the item open.
          discardPendingNavigation();
          // No item view, and the page stays where it was (on a full item page that is the open's own address) or at
          // least away from the open's address.
          const stays = () => {
            const now = currentUrl() ?? here;
            return !isItemModalOpen() && (sameAddress(now, here) || !samePath(now, unlanded.target));
          };
          const outcome = await confirmState(stays, epoch, limits(), beforeRev, readRevision);
          if (outcome === "cancelled") return dropped(`the open of ${displayLocation(unlanded.target)} was discarded`);
          if (outcome === "superseded") return finish(supersededFailure("closing the item", null));
          if (outcome === "expired") return finish(expiredFailure("closing the item", null));
          if (outcome !== "matched") {
            return finish(failure("modal_still_open", "An earlier navigation opened the item view after all.", { actual: displayLocation(currentUrl()) }));
          }
          return finish({ ok: true, result: { closed: false, discarded: displayLocation(unlanded.target) } });
        }
        // An item view is open, but Next has not committed the address the tab shows: showing the page there closes it,
        // where going back would leave that page instead.
        if (viewBehindAddress()) return showAddress(beforeRev);
        // An item is open. Going back closes it, and as the newest navigation it also discards one still pending. The
        // traversal is owned until Next has applied it (see Traversal), so no later command acts before then.
        const owned = startTraversal(env.router);
        if (owned === "no_entry") {
          return finish(
            failure("modal_still_open", "There is no earlier page of this tab to go back to, so the item view is still open; nothing was changed.", {
              actual: displayLocation(here),
            }),
          );
        }
        if (owned === "unverifiable") {
          return finish(
            failure(
              "modal_still_open",
              "This browser cannot show which page going back would reach, so the close did not go back; the item view is still open and nothing was changed.",
              { actual: displayLocation(here), backUnverifiable: true },
            ),
          );
        }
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
          if (viewBehindAddress()) return showAddress(beforeRev);
        }
        // Applied: the item view it left goes away, or the address it reached shows its own item view.
        let shown: "closed" | "open" | null = viewAfterBack();
        while (shown === null && !cancelled() && !pastDeadline(closeLimits.expiresAt) && Date.now() < closeLimits.waitUntil) {
          await pause(VERIFY_POLL_MS, closeLimits.signal);
          shown = viewAfterBack();
        }
        if (cancelled()) return dropped("the close was not confirmed");
        if (shown === null && pastDeadline(closeLimits.expiresAt)) return finish(expiredFailure("closing the item", null));
        if (shown !== "closed") {
          return finish(
            failure(
              "modal_still_open",
              shown === "open" ? "The item view is still open after going back." : "Going back has happened, but the item view is still going away.",
              { actual: displayLocation(currentUrl()), ...(shown === null ? { unmounting: true } : {}) },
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
        return finish({ ok: true, result: { closed: true } });
      }
      case "focus_nodes":
      case "set_viewport":
      case "open_inspector":
      case "activate_action":
      case "interact_preview": {
        if (typeof window === "undefined") {
          return finish(failure("unavailable", "Window is not available."));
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
            done(pastDeadline(meta.expiresAt) ? failure("expired", `The command's deadline passed before the workspace view answered ${command.type}.`) : normalizeResponse(res));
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
  } catch (err) {
    const message = err instanceof Error ? err.message : "Client command failed.";
    return finish(failure("client_error", message));
  } finally {
    meta.signal?.removeEventListener("abort", onStop);
  }
  return finish(failure("client_error", "Unknown client command."));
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
      offExecutor();
      window.removeEventListener("stash:client-command", onFallbackCommand);
    };
  }, []);

  return null;
}
