import { randomBytes } from "node:crypto";
import { LIVE_STALE_MS, LIVE_UNAVAILABLE_MS, type LivePublish, type LiveViewport } from "@/contracts/live-canvas";
import { globalState } from "./shared";

export const LIVE_LIMITS = { tabsPerKey: 8, keys: 256 } as const;
export type LiveKey = { workspaceId: string; owner: string; canvasId: string };
type LiveTabInput = Omit<LivePublish, "action" | "canvasId">;
export type LiveTabView = { tabId: string; fresh: boolean; ageMs: number; cursor: string; changed: boolean; active: boolean; revision: string; selectedIds: string[]; overflow: number; focused?: boolean; visible?: boolean; viewport?: LiveViewport };
type Tab = Omit<LiveTabView, "fresh" | "ageMs" | "cursor" | "changed" | "active"> & { seq: number; receivedAt: number; changedAt: number; focusOrder: number | null };
type Group = { key: LiveKey; counter: number; touched: number; tabs: Map<string, Tab> };
type Waiter = { group: string; tag: string; wake: () => void };
type State = { epoch: string; counter: number; focusSeq: number; groups: Map<string, Group>; dropped: Map<string, number>; waiters: Set<Waiter>; goals: Map<string, { key: LiveKey; goal: string }> };

export class LiveSequenceError extends Error {}

const fresh = (): State => ({ epoch: randomBytes(6).toString("hex"), counter: 0, focusSeq: 0, groups: new Map(), dropped: new Map(), waiters: new Set(), goals: new Map() });
const storeState = globalState("stash.v2.live-canvas", fresh), state = storeState.get;
const id = (k: LiveKey) => `${k.workspaceId}\u0000${k.owner}\u0000${k.canvasId}`, cursorOf = (n: number) => `${state().epoch}.${n}`;
const countOf = (k: string) => state().groups.get(k)?.counter ?? state().dropped.get(k) ?? 0;
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameView = (a?: LiveViewport, b?: LiveViewport) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.zoom === b.zoom);
const wake = (match: (w: Waiter) => boolean) => { for (const w of [...state().waiters]) if (match(w)) w.wake(); };

function dropGroup(k: string, counter: number) {
  const { groups, dropped } = state();
  groups.delete(k); dropped.delete(k); dropped.set(k, counter);
  while (dropped.size > LIVE_LIMITS.keys) dropped.delete(dropped.keys().next().value!);
}

function sweep(now: number) {
  for (const [k, group] of state().groups) {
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
  const { groups } = state(), k = id(key);
  let group = groups.get(k);
  if (!group) {
    if (groups.size >= LIVE_LIMITS.keys) { const o = oldest(groups, (x) => x.touched)!; dropGroup(o, ++state().counter); wake((w) => w.group === o); }
    state().dropped.delete(k);
    groups.set(k, (group = { key: { ...key }, counter: 0, touched: now, tabs: new Map() }));
  }
  const prior = group.tabs.get(input.tabId);
  if (prior && input.seq <= prior.seq) throw new LiveSequenceError("older or repeated sequence");
  const selectedIds = [...new Set(input.selectedIds)];
  const changed = !prior || prior.revision !== input.revision || prior.overflow !== input.overflow || !sameIds(prior.selectedIds, selectedIds)
    || prior.focused !== input.focused || prior.visible !== input.visible || !sameView(prior.viewport, input.viewport);
  if (!prior && group.tabs.size >= LIVE_LIMITS.tabsPerKey) group.tabs.delete(oldest(group.tabs, (x) => x.receivedAt)!);
  if (changed) group.counter = ++state().counter;
  group.tabs.set(input.tabId, {
    tabId: input.tabId, seq: input.seq, revision: input.revision, selectedIds, overflow: input.overflow,
    ...(input.focused === undefined ? {} : { focused: input.focused }), ...(input.visible === undefined ? {} : { visible: input.visible }),
    ...(input.viewport === undefined ? {} : { viewport: { ...input.viewport } }),
    receivedAt: now, changedAt: changed ? group.counter : prior!.changedAt,
    focusOrder: input.focused === true && input.visible === true ? (prior?.focusOrder ?? ++state().focusSeq) : null,
  });
  group.touched = now;
  if (changed) wake((w) => w.group === k);
  return { cursor: cursorOf(group.counter) };
}

function sinceCount(since: string | undefined): number | null {
  if (!since) return null;
  const [epoch, n] = since.split(".");
  return epoch === state().epoch && /^[0-9]{1,15}$/.test(n ?? "") ? Number(n) : null;
}

export function readLive(key: LiveKey, opts: { tabId?: string; since?: string; revision?: string }, now = Date.now()): { cursor: string; activeTabId: string | null; tabs: LiveTabView[] } {
  sweep(now);
  const k = id(key), group = state().groups.get(k), since = sinceCount(opts.since);
  let best: Tab | null = null;
  for (const t of group?.tabs.values() ?? [])
    if (t.focusOrder !== null && now - t.receivedAt < LIVE_STALE_MS && (opts.revision === undefined || t.revision === opts.revision) && (!best || t.focusOrder > best.focusOrder!)) best = t;
  const activeTabId = best?.tabId ?? null, tabs = group ? [...group.tabs.values()].filter((t) => !opts.tabId || t.tabId === opts.tabId) : [];
  return {
    cursor: cursorOf(countOf(k)), activeTabId,
    tabs: tabs.map(({ seq: _s, receivedAt, changedAt, focusOrder: _f, ...t }) => ({
      ...t, selectedIds: [...t.selectedIds], ...(t.viewport ? { viewport: { ...t.viewport } } : {}),
      ageMs: now - receivedAt, fresh: now - receivedAt < LIVE_STALE_MS, cursor: cursorOf(changedAt), changed: since === null || changedAt > since, active: t.tabId === activeTabId,
    })),
  };
}

export function dropLiveOwnerCanvas(owner: string, canvasId: string): void {
  for (const [k, group] of state().groups) if (group.key.owner === owner && group.key.canvasId === canvasId) { dropGroup(k, ++state().counter); wake((w) => w.group === k); }
}
export function touchLive(key: LiveKey): void {
  const k = id(key), group = state().groups.get(k), n = ++state().counter;
  if (group) group.counter = n; else dropGroup(k, n);
  wake((w) => w.group === k);
}
export function setLiveGoal(key: LiveKey, goal: string): void {
  if (goal.trim()) state().goals.set(id(key), { key: { ...key }, goal }); else state().goals.delete(id(key));
  touchLive(key);
}
export const liveGoal = (key: LiveKey): string | null => state().goals.get(id(key))?.goal ?? null;
export function dropLiveGoal(owner: string, canvasId: string): void {
  for (const [k, entry] of state().goals) if (entry.key.owner === owner && entry.key.canvasId === canvasId) { state().goals.delete(k); touchLive(entry.key); }
}

export function waitLive(key: LiveKey, since: string | undefined, ms: number, tag: string, signal: AbortSignal): Promise<void> {
  const group = id(key);
  sweep(Date.now());
  if (countOf(group) > (sinceCount(since) ?? state().counter) || ms <= 0 || signal.aborted) return Promise.resolve();
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); state().waiters.delete(w); resolve(); };
    const w: Waiter = { group, tag, wake: done };
    const arm = () => {
      const now = Date.now(), left = deadline - now;
      if (left <= 0) return done();
      let expiry = left;
      for (const tab of state().groups.get(group)?.tabs.values() ?? []) expiry = Math.min(expiry, Math.max(0, tab.receivedAt + LIVE_UNAVAILABLE_MS + 1 - now));
      timer = setTimeout(() => { sweep(Date.now()); if (state().waiters.has(w)) arm(); }, expiry);
    };
    signal.addEventListener("abort", done, { once: true }); state().waiters.add(w); arm();
  });
}

export const wakeLiveTag = (tag: string): void => wake((w) => w.tag === tag);
export const resetLiveForTests = (): void => storeState.reset(() => wake(() => true));
