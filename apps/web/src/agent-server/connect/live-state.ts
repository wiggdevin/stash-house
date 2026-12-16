/**
 * In-memory registry of live canvas tabs, keyed by personal workspace, browser owner hash, canvas and tab. Nothing is
 * written to disk: restart, revocation and expiry forget it. Freshness is judged by server time only. Kept on
 * globalThis (like the connection broker) so the publish route and the MCP route share one registry.
 */
import { randomBytes } from "node:crypto";
import { LIVE_STALE_MS, LIVE_UNAVAILABLE_MS, type LivePublish, type LiveViewport } from "@/contracts/live-canvas";

export const LIVE_LIMITS = { tabsPerKey: 8, keys: 256 } as const;
export type LiveKey = { workspaceId: string; owner: string; canvasId: string };
export type LiveTabInput = Omit<LivePublish, "action" | "canvasId">;
export type LiveTabView = {
  tabId: string; fresh: boolean; ageMs: number; cursor: string; changed: boolean; active: boolean;
  revision: string; selectedIds: string[]; overflow: number; focused?: boolean; visible?: boolean; viewport?: LiveViewport;
};
/**
 * `focusOrder`: a number from one counter, taken by the publish that first said focused and visible and kept through
 * later heartbeats; null when the tab does not say so now. Larger is later, so equal receipt times still order.
 */
type Tab = Omit<LiveTabView, "fresh" | "ageMs" | "cursor" | "changed" | "active"> & { seq: number; receivedAt: number; changedAt: number; focusOrder: number | null };
type Group = { key: LiveKey; counter: number; touched: number; tabs: Map<string, Tab> };
type Waiter = { group: string; tag: string; wake: () => void };
/** `counter` is one per epoch across all groups, so a cursor never repeats after a group is dropped and re-made. */
/** `dropped` keeps the last cursor of a removed group (bounded), so reads and waits agree after a drop. */
/** `goals`: the owner's shared goal per key, kept apart from `groups` so it outlives a tab drop. */
type State = { epoch: string; counter: number; focusSeq: number; groups: Map<string, Group>; dropped: Map<string, number>; waiters: Set<Waiter>; goals: Map<string, { key: LiveKey; goal: string }> };

/** An older or repeated sequence from one tab. */
export class LiveSequenceError extends Error {}

const KEY = Symbol.for("stash.v2.live-canvas");
const g = globalThis as typeof globalThis & { [KEY]?: State };
const fresh = (): State => ({ epoch: randomBytes(6).toString("hex"), counter: 0, focusSeq: 0, groups: new Map(), dropped: new Map(), waiters: new Set(), goals: new Map() });
const state = () => (g[KEY] ??= fresh());
const id = (k: LiveKey) => `${k.workspaceId}\u0000${k.owner}\u0000${k.canvasId}`;
const cursorOf = (n: number) => `${state().epoch}.${n}`;
/** Removes a group and remembers its final cursor; the oldest remembered cursors go first past the key limit. */
function dropGroup(k: string, counter: number) {
  const { groups, dropped } = state();
  groups.delete(k);
  dropped.delete(k);
  dropped.set(k, counter);
  while (dropped.size > LIVE_LIMITS.keys) dropped.delete(dropped.keys().next().value!);
}
/** The key's cursor count: its group's, else the one it had when dropped, else 0 (never seen). */
const countOf = (k: string) => state().groups.get(k)?.counter ?? state().dropped.get(k) ?? 0;
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameView = (a?: LiveViewport, b?: LiveViewport) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.zoom === b.zoom);
const isFresh = (t: Tab, now: number) => now - t.receivedAt < LIVE_STALE_MS;

/**
 * The fresh tab that most recently became focused and visible, or null. With `revision` given, only a tab on that
 * revision can be active: a tab on another revision is stale and never stands in for the canvas. Tabs are never merged.
 */
function activeOf(tabs: Iterable<Tab>, now: number, revision?: string): string | null {
  let best: Tab | null = null;
  for (const t of tabs) {
    if (t.focusOrder === null || !isFresh(t, now) || (revision !== undefined && t.revision !== revision)) continue;
    if (!best || t.focusOrder > best.focusOrder!) best = t;
  }
  return best?.tabId ?? null;
}

/** Drops tabs past the unavailable limit. A drop is a change: the group's cursor moves and its waiters wake. */
function sweep(now: number) {
  const { groups } = state();
  for (const [k, group] of groups) {
    let dropped = false;
    for (const [t, tab] of group.tabs) if (now - tab.receivedAt > LIVE_UNAVAILABLE_MS) { group.tabs.delete(t); dropped = true; }
    if (!dropped) continue;
    group.counter = ++state().counter;
    if (!group.tabs.size) dropGroup(k, group.counter);
    wake((w) => w.group === k);
  }
}

function oldest<T>(entries: Iterable<[string, T]>, at: (v: T) => number): string | undefined {
  let best: string | undefined, min = Infinity;
  for (const [k, v] of entries) if (at(v) < min) { min = at(v); best = k; }
  return best;
}

export function publishLive(key: LiveKey, input: LiveTabInput, now = Date.now()): { cursor: string } {
  sweep(now);
  const { groups } = state();
  let group = groups.get(id(key));
  if (!group) {
    if (groups.size >= LIVE_LIMITS.keys) {
      const o = oldest(groups, (x) => x.touched)!;
      dropGroup(o, ++state().counter);
      wake((w) => w.group === o);
    }
    state().dropped.delete(id(key));
    group = { key: { ...key }, counter: 0, touched: now, tabs: new Map() };
    groups.set(id(key), group);
  }
  const prior = group.tabs.get(input.tabId);
  if (prior && input.seq <= prior.seq) throw new LiveSequenceError("older or repeated sequence");
  const selectedIds = [...new Set(input.selectedIds)];
  const changed = !prior || prior.revision !== input.revision || prior.overflow !== input.overflow || !sameIds(prior.selectedIds, selectedIds)
    || prior.focused !== input.focused || prior.visible !== input.visible || !sameView(prior.viewport, input.viewport);
  const on = input.focused === true && input.visible === true;
  if (!prior && group.tabs.size >= LIVE_LIMITS.tabsPerKey) group.tabs.delete(oldest(group.tabs, (x) => x.receivedAt)!);
  if (changed) group.counter = ++state().counter;
  group.tabs.set(input.tabId, {
    tabId: input.tabId, seq: input.seq, revision: input.revision, selectedIds, overflow: input.overflow,
    ...(input.focused === undefined ? {} : { focused: input.focused }), ...(input.visible === undefined ? {} : { visible: input.visible }),
    ...(input.viewport === undefined ? {} : { viewport: { ...input.viewport } }),
    receivedAt: now, changedAt: changed ? group.counter : prior!.changedAt,
    focusOrder: on ? (prior?.focusOrder ?? ++state().focusSeq) : null,
  });
  group.touched = now;
  if (changed) wake((w) => w.group === id(key));
  return { cursor: cursorOf(group.counter) };
}

function sinceCount(since: string | undefined): number | null {
  if (!since) return null;
  const [epoch, n] = since.split(".");
  return epoch === state().epoch && /^[0-9]{1,15}$/.test(n ?? "") ? Number(n) : null;
}

export function readLive(key: LiveKey, opts: { tabId?: string; since?: string; revision?: string }, now = Date.now()): { cursor: string; activeTabId: string | null; tabs: LiveTabView[] } {
  sweep(now);
  const group = state().groups.get(id(key));
  const since = sinceCount(opts.since);
  // Over every tab of the key, before the tab id filter: a one-tab read still says which tab is active.
  const activeTabId = group ? activeOf(group.tabs.values(), now, opts.revision) : null;
  const tabs = group ? [...group.tabs.values()].filter((t) => !opts.tabId || t.tabId === opts.tabId) : [];
  return {
    // A dropped group reads the cursor of its drop, which is past every cursor it had and is what waits compare to.
    cursor: cursorOf(countOf(id(key))),
    activeTabId,
    tabs: tabs.map(({ seq: _s, receivedAt, changedAt, focusOrder: _f, ...t }) => ({
      ...t, selectedIds: [...t.selectedIds], ...(t.viewport ? { viewport: { ...t.viewport } } : {}),
      ageMs: now - receivedAt, fresh: now - receivedAt < LIVE_STALE_MS,
      cursor: cursorOf(changedAt), changed: since === null || changedAt > since, active: t.tabId === activeTabId,
    })),
  };
}

/** Revocation of an owner's last enabled pairing on a canvas: forget its tabs there, in every workspace. */
export function dropLiveOwnerCanvas(owner: string, canvasId: string): void {
  for (const [k, group] of state().groups) if (group.key.owner === owner && group.key.canvasId === canvasId) {
    dropGroup(k, ++state().counter);
    wake((w) => w.group === k);
  }
}

/** Something outside the tabs changed for this key (the pairing's task): its cursor moves and its waits end. */
export function touchLive(key: LiveKey): void {
  const k = id(key);
  const group = state().groups.get(k);
  if (group) group.counter = ++state().counter;
  else dropGroup(k, ++state().counter);
  wake((w) => w.group === k);
}

/** Sets (or, with blank text, clears) the owner's shared goal for this key. An edit moves the cursor and ends waits. */
export function setLiveGoal(key: LiveKey, goal: string): void {
  if (goal.trim()) state().goals.set(id(key), { key: { ...key }, goal });
  else state().goals.delete(id(key));
  touchLive(key);
}
export function liveGoal(key: LiveKey): string | null { return state().goals.get(id(key))?.goal ?? null; }
/** The owner's last eligible pairing on a canvas ended: forget its goal there, in every workspace. */
export function dropLiveGoal(owner: string, canvasId: string): void {
  for (const [k, g] of state().goals) if (g.key.owner === owner && g.key.canvasId === canvasId) { state().goals.delete(k); touchLive(g.key); }
}

function wake(match: (w: Waiter) => boolean) {
  for (const w of [...state().waiters]) if (match(w)) w.wake();
}

/** Milliseconds until the group's next tab passes the unavailable limit, or null with no tabs. */
function nextExpiry(group: string, now: number): number | null {
  let min: number | null = null;
  for (const tab of state().groups.get(group)?.tabs.values() ?? []) {
    const at = tab.receivedAt + LIVE_UNAVAILABLE_MS + 1 - now;
    min = min === null ? at : Math.min(min, at);
  }
  return min === null ? null : Math.max(0, min);
}

/**
 * Waits up to `ms` for this key to change after `since` (or after now, without a usable cursor). Ends early on a
 * change, a tab ageing out, a drop, `wakeLiveTag(tag)` or abort. It only waits: the caller reads and re-authorizes.
 */
export function waitLive(key: LiveKey, since: string | undefined, ms: number, tag: string, signal: AbortSignal): Promise<void> {
  const group = id(key);
  sweep(Date.now());
  const counter = countOf(group);
  const baseline = sinceCount(since) ?? state().counter;
  if (counter > baseline || ms <= 0 || signal.aborted) return Promise.resolve();
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); state().waiters.delete(w); resolve(); };
    const w: Waiter = { group, tag, wake: done };
    // Wake at the deadline or when the next tab can age out; an expiry sweep wakes this waiter itself.
    const arm = () => {
      const now = Date.now(), left = deadline - now;
      if (left <= 0) return done();
      const expiry = nextExpiry(group, now);
      timer = setTimeout(() => { sweep(Date.now()); if (state().waiters.has(w)) arm(); }, expiry === null ? left : Math.min(left, expiry));
    };
    signal.addEventListener("abort", done, { once: true });
    state().waiters.add(w);
    arm();
  });
}

/** Ends the waits of one pairing (its revocation or expiry). */
export function wakeLiveTag(tag: string): void { wake((w) => w.tag === tag); }

/** Restart in tests: end every wait, forget everything and start a new cursor epoch. */
export function resetLiveForTests(): void { wake(() => true); g[KEY] = fresh(); }
