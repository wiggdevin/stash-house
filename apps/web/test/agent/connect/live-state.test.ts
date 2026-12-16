// @vitest-environment node
// The in-memory live canvas registry: keys, sequence order, freshness by server time, cursor, bounds and cleanup.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dropLiveOwnerCanvas, LIVE_LIMITS, LiveSequenceError, publishLive, readLive, resetLiveForTests, touchLive, waitLive,
} from "../../../src/agent-server/connect/live-state";
import { LIVE_STALE_MS, LIVE_UNAVAILABLE_MS } from "../../../src/contracts/live-canvas";

const key = (owner = "o1", canvasId = "c1", workspaceId = "w1") => ({ workspaceId, owner, canvasId });
const pub = (tabId: string, seq: number, selectedIds: string[] = [], revision = "a".repeat(64)) => ({ tabId, seq, revision, selectedIds, overflow: 0 });
const T0 = 1_000_000;

beforeEach(() => resetLiveForTests());
afterEach(() => { vi.useRealTimers(); });

describe("live registry", () => {
  it("keys records by workspace, owner and canvas", () => {
    const t = randomUUID();
    publishLive(key(), pub(t, 1, ["n1"]), T0);
    expect(readLive(key(), {}, T0).tabs).toHaveLength(1);
    for (const other of [key("o2"), key("o1", "c2"), key("o1", "c1", "w2")]) expect(readLive(other, {}, T0).tabs).toEqual([]);
  });

  it("refuses duplicate and older sequences without extending freshness", () => {
    const t = randomUUID();
    publishLive(key(), pub(t, 5, ["n1"]), T0);
    expect(() => publishLive(key(), pub(t, 5, ["n2"]), T0 + 10_000)).toThrow(LiveSequenceError);
    expect(() => publishLive(key(), pub(t, 4, ["n2"]), T0 + 10_000)).toThrow(LiveSequenceError);
    const tab = readLive(key(), {}, T0 + LIVE_STALE_MS + 1).tabs[0]!;
    expect(tab).toMatchObject({ fresh: false, selectedIds: ["n1"] });
  });

  it("is fresh before 15 s, stale after, and gone after 60 s by server time", () => {
    const t = randomUUID();
    publishLive(key(), pub(t, 1), T0);
    expect(readLive(key(), {}, T0 + LIVE_STALE_MS - 1).tabs[0]!.fresh).toBe(true);
    expect(readLive(key(), {}, T0 + LIVE_STALE_MS + 1).tabs[0]).toMatchObject({ fresh: false, ageMs: LIVE_STALE_MS + 1 });
    expect(readLive(key(), {}, T0 + LIVE_UNAVAILABLE_MS + 1).tabs).toEqual([]);
  });

  it("moves the cursor on a selection or revision change, not on a heartbeat", () => {
    const t = randomUUID();
    const c1 = publishLive(key(), pub(t, 1, ["n1"]), T0).cursor;
    const c2 = publishLive(key(), pub(t, 2, ["n1"]), T0 + 5000).cursor;
    expect(c2).toBe(c1);
    const c3 = publishLive(key(), pub(t, 3, ["n1"], "b".repeat(64)), T0 + 6000).cursor;
    expect(c3).not.toBe(c2);
    const c4 = publishLive(key(), pub(t, 4, []), T0 + 7000).cursor;
    expect(c4).not.toBe(c3);
    expect(readLive(key(), { since: c4 }, T0 + 7000).tabs[0]!.changed).toBe(false);
    expect(readLive(key(), { since: c1 }, T0 + 7000).tabs[0]!.changed).toBe(true);
  });

  it("never matches a cursor from before a reset", () => {
    const t = randomUUID();
    const c = publishLive(key(), pub(t, 1, ["n1"]), T0).cursor;
    resetLiveForTests();
    publishLive(key(), pub(t, 1, ["n1"]), T0);
    expect(readLive(key(), { since: c }, T0).tabs[0]!.changed).toBe(true);
  });

  it("keeps tabs apart and a tab id picks one", () => {
    const x = randomUUID(), y = randomUUID();
    publishLive(key(), pub(x, 1, ["n1"]), T0);
    publishLive(key(), pub(y, 1, ["n2"]), T0);
    publishLive(key(), pub(x, 2, ["n1"]), T0 + 1000);
    expect(Object.fromEntries(readLive(key(), {}, T0 + 1000).tabs.map((t) => [t.tabId, t.selectedIds]))).toEqual({ [x]: ["n1"], [y]: ["n2"] });
    expect(readLive(key(), { tabId: y }, T0).tabs.map((t) => t.tabId)).toEqual([y]);
    expect(readLive(key(), { tabId: randomUUID() }, T0).tabs).toEqual([]);
  });

  it("stays bounded: tabs per key and keys overall, oldest first", () => {
    const tabs = Array.from({ length: LIVE_LIMITS.tabsPerKey + 2 }, () => randomUUID());
    tabs.forEach((t, i) => publishLive(key(), pub(t, 1), T0 + i));
    const kept = readLive(key(), {}, T0 + 100).tabs.map((t) => t.tabId);
    expect(kept).toHaveLength(LIVE_LIMITS.tabsPerKey);
    expect(kept).not.toContain(tabs[0]);
    for (let i = 0; i < LIVE_LIMITS.keys + 3; i++) publishLive(key("o" + i, "c"), pub(randomUUID(), 1), T0 + i);
    expect(readLive(key("o0", "c"), {}, T0 + 500).tabs).toEqual([]);
    expect(readLive(key("o" + (LIVE_LIMITS.keys + 2), "c"), {}, T0 + 500).tabs).toHaveLength(1);
  });

  it("an evicted key reads a moved cursor", () => {
    publishLive(key("o0"), pub(randomUUID(), 1, ["n1"]), T0);
    const before = readLive(key("o0"), {}, T0).cursor;
    for (let i = 1; i <= LIVE_LIMITS.keys; i++) publishLive(key("o" + i), pub(randomUUID(), 1), T0 + i);
    const after = readLive(key("o0"), { since: before }, T0 + LIVE_LIMITS.keys + 1);
    expect(after.tabs).toEqual([]);
    expect(after.cursor).not.toBe(before);
  });

  it("drops an owner's records for one canvas on revocation", () => {
    publishLive(key(), pub(randomUUID(), 1), T0);
    publishLive(key("o1", "c2"), pub(randomUUID(), 1), T0);
    dropLiveOwnerCanvas("o1", "c1");
    expect(readLive(key(), {}, T0).tabs).toEqual([]);
    expect(readLive(key("o1", "c2"), {}, T0).tabs).toHaveLength(1);
  });

  it("never repeats a cursor after a key is dropped and made again", () => {
    const old = publishLive(key(), pub("t1", 1, ["n1"]), T0).cursor;
    dropLiveOwnerCanvas("o1", "c1");
    publishLive(key(), pub("t2", 1, ["n2"]), T0);
    const r = readLive(key(), { since: old }, T0);
    expect(r.tabs[0]).toMatchObject({ tabId: "t2", changed: true });
    expect(r.cursor).not.toBe(old);
  });

  it("dedupes ids and keeps the browser's overflow count", () => {
    const t = randomUUID();
    publishLive(key(), { ...pub(t, 1, ["n1", "n1", "n2"]), overflow: 3 }, T0);
    expect(readLive(key(), {}, T0).tabs[0]).toMatchObject({ selectedIds: ["n1", "n2"], overflow: 3 });
  });

  it("an overflow-only change moves the cursor and ends a wait", async () => {
    vi.useFakeTimers({ now: T0 });
    const ids = Array.from({ length: 200 }, (_, i) => "n" + i);
    const t = randomUUID();
    const first = publishLive(key(), { ...pub(t, 1, ids), overflow: 0 }, T0).cursor;
    let woke = false;
    void waitLive(key(), first, 60_000, "tag", new AbortController().signal).then(() => { woke = true; });
    const second = publishLive(key(), { ...pub(t, 2, ids), overflow: 1 }, T0 + 1).cursor;
    await Promise.resolve();
    expect(second).not.toBe(first);
    expect(woke).toBe(true);
    expect(readLive(key(), { since: first }, T0 + 1).tabs[0]).toMatchObject({ changed: true, overflow: 1 });
  });

  it("a tab that ages out ends a pending wait and moves the cursor", async () => {
    vi.useFakeTimers({ now: T0 });
    const t = randomUUID();
    const first = publishLive(key(), pub(t, 1, ["n1"])).cursor;
    vi.setSystemTime(T0 + 55_000);
    let woke = false;
    void waitLive(key(), first, 15_000, "tag", new AbortController().signal).then(() => { woke = true; });
    await vi.advanceTimersByTimeAsync(5_000); // 60 s: still there
    expect(woke).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000); // 61 s: gone
    expect(woke).toBe(true);
    const r = readLive(key(), { since: first });
    expect(r.tabs).toEqual([]);
    expect(r.cursor).not.toBe(first);
  });

  it("a last tab that ages out just before a wait starts ends that wait at once", async () => {
    vi.useFakeTimers({ now: T0 });
    const first = publishLive(key(), pub(randomUUID(), 1, ["n1"])).cursor;
    vi.setSystemTime(T0 + 60_001);
    let woke = false;
    void waitLive(key(), first, 15_000, "tag", new AbortController().signal).then(() => { woke = true; });
    await Promise.resolve();
    expect(woke).toBe(true);
    const r = readLive(key(), { since: first });
    expect(r.tabs).toEqual([]);
    expect(Number(r.cursor.split(".")[1])).toBeGreaterThan(Number(first.split(".")[1]));
    // A wait from the new cursor is pending again.
    let again = false;
    void waitLive(key(), r.cursor, 15_000, "tag", new AbortController().signal).then(() => { again = true; });
    await Promise.resolve();
    expect(again).toBe(false);
  });

  it("a viewport or focus change moves the cursor; a repeat does not", () => {
    const t = randomUUID();
    const view = { x: 0, y: 0, width: 100, height: 100, zoom: 1 };
    let c = publishLive(key(), { ...pub(t, 1), viewport: view, focused: true, visible: true }, T0).cursor;
    const step = (n: number, extra: object) => { const next = publishLive(key(), { ...pub(t, n), ...extra }, T0 + n).cursor; const moved = next !== c; c = next; return moved; };
    expect(step(2, { viewport: view, focused: true, visible: true })).toBe(false);
    expect(step(3, { viewport: { ...view, x: 5 }, focused: true, visible: true })).toBe(true);
    expect(step(4, { viewport: { ...view, x: 5 }, focused: false, visible: true })).toBe(true);
    expect(step(5, { viewport: { ...view, x: 5 }, focused: false, visible: false })).toBe(true);
    expect(readLive(key(), {}, T0 + 5).tabs[0]!.viewport).toEqual({ ...view, x: 5 });
  });

  it("the active tab is the fresh one most recently focused and visible, by server receipt", () => {
    const a = randomUUID(), b = randomUUID();
    const on = { focused: true, visible: true };
    publishLive(key(), { ...pub(a, 1), ...on }, T0);
    publishLive(key(), { ...pub(b, 1), ...on }, T0 + 10);
    expect(readLive(key(), {}, T0 + 20).activeTabId).toBe(b);
    publishLive(key(), { ...pub(a, 2), ...on }, T0 + 30); // still focused since T0: no change
    const r = readLive(key(), {}, T0 + 40);
    expect(r.activeTabId).toBe(b);
    expect(r.tabs.map((x) => [x.tabId, x.active])).toEqual([[a, false], [b, true]]);
    expect(readLive(key(), { tabId: a }, T0 + 40).activeTabId).toBe(b);
    publishLive(key(), { ...pub(b, 2), focused: true, visible: false }, T0 + 50);
    expect(readLive(key(), {}, T0 + 60).activeTabId).toBe(a);
    publishLive(key(), { ...pub(a, 3), focused: false, visible: true }, T0 + 70);
    expect(readLive(key(), {}, T0 + 80).activeTabId).toBeNull();
    publishLive(key(), { ...pub(a, 4), ...on }, T0 + 90);
    expect(readLive(key(), {}, T0 + 90 + LIVE_STALE_MS + 1).activeTabId).toBeNull();
  });

  // Review of 0f8efc2f..7a50b825, WARN 3: equal receipt times are ordered by arrival, and heartbeats keep the order.
  it("two tabs focused in the same millisecond: the later arrival is active, and heartbeats do not swap them", () => {
    const a = randomUUID(), b = randomUUID();
    const on = { focused: true, visible: true };
    publishLive(key(), { ...pub(a, 1), ...on }, T0);
    publishLive(key(), { ...pub(b, 1), ...on }, T0);
    const first = readLive(key(), {}, T0);
    expect(first.activeTabId).toBe(b);
    publishLive(key(), { ...pub(b, 2), ...on }, T0 + 5_000);
    publishLive(key(), { ...pub(a, 2), ...on }, T0 + 5_001);
    const later = readLive(key(), {}, T0 + 5_002);
    expect(later.activeTabId).toBe(b);
    expect(later.cursor).toBe(first.cursor);
  });

  it("touchLive moves the key's cursor and ends its waits, with or without tabs", async () => {
    const before = readLive(key(), {}).cursor;
    const pending = waitLive(key(), before, 5_000, "tag", new AbortController().signal);
    let done = false; void pending.then(() => { done = true; });
    touchLive(key());
    await pending;
    expect(done).toBe(true);
    const after = readLive(key(), {}).cursor;
    expect(after).not.toBe(before);
    publishLive(key(), pub(randomUUID(), 1, ["n1"]));
    const third = readLive(key(), {}).cursor;
    touchLive(key());
    expect(readLive(key(), {}).cursor).not.toBe(third);
  });
});

