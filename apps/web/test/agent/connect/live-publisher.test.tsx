import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { useLiveCanvas } from "../../../src/canvas/useLiveCanvas";
import { LIVE_HEARTBEAT_MS, LIVE_RETRY_MS, LIVE_SELECTION_MAX } from "../../../src/contracts/live-canvas";
import { deferred, revisionOf } from "./_harness";
import { setupUiHooks } from "./_ui-harness";

type View = { x: number; y: number; width: number; height: number; zoom: number };
type Props = { canvasId: string; doc: Y.Doc | null; status: string; selected: string[]; view?: View };
let sent: Record<string, any>[] = [], replyStatus = 200, fetchGate: Promise<void> | null = null;
const fetchMock = vi.fn(async (_u: string, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  if (fetchGate) await fetchGate;
  return replyStatus === 200 ? Response.json({ accepted: true, cursor: "x.1" }) : Response.json({ error: "no" }, { status: replyStatus });
});
setupUiHooks(() => {
  sent = []; replyStatus = 200; fetchGate = null; fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

function mount(initial: Partial<Props> = {}) {
  const doc = new Y.Doc(); doc.getMap("artboards").set("n1", new Y.Map());
  const props: Props = { canvasId: "canvas-1", doc, status: "synced", selected: [], ...initial };
  return { doc, props, hook: renderHook((p: Props) => useLiveCanvas(p.canvasId, p.doc, p.status as never, p.selected, p.view), { initialProps: props }) };
}
const settle = async (ms = 200) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const waitSent = (n: number) => vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(n), { timeout: 3000, interval: 20 });
async function ackedEdit(doc: Y.Doc, hook: ReturnType<typeof mount>["hook"], props: Props, i: number) {
  act(() => { doc.getMap("artboards").set("drag" + i, new Y.Map()); });
  hook.rerender({ ...props, status: "syncing" }); await settle(50);
  hook.rerender({ ...props, status: "synced" }); await settle(50);
}
function gateDigest() {
  const real = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle), g = deferred();
  const spy = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (a, d) => { await g.promise; return real(a, d); });
  return { release: g.resolve, restore: () => spy.mockRestore() };
}

describe("useLiveCanvas", () => {
  it("publishes on sync/selection/doc/heartbeat, caches digest, allocates unique tabIds and tracks overflow", async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest");
    const { doc, hook, props } = mount({ status: "connecting", selected: ["n1"] });
    await settle(); expect(sent).toEqual([]);
    hook.rerender({ ...props, status: "synced" }); await waitSent(1);
    expect(Object.keys(sent[0]!).sort()).toEqual(["action", "canvasId", "focused", "overflow", "revision", "selectedIds", "seq", "tabId", "visible"].sort());
    expect(sent[0]).toMatchObject({ action: "publishLiveCanvas", canvasId: "canvas-1", seq: 1, selectedIds: ["n1"], overflow: 0, revision: revisionOf(doc) });
    expect(sent[0]!.tabId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(fetchMock.mock.calls[0]![0]).toMatch(/\/api\/agent\/connect$/);

    hook.rerender({ ...props, status: "synced", selected: [] }); await waitSent(2);
    expect(sent[1]).toMatchObject({ seq: 2, selectedIds: [], tabId: sent[0]!.tabId });
    await settle(LIVE_HEARTBEAT_MS + 50); await waitSent(3);
    expect(digest).toHaveBeenCalledTimes(1); digest.mockRestore();

    const before = sent[1]!.revision; act(() => { doc.getMap("artboards").delete("n1"); }); await waitSent(4);
    expect(sent[3]!.revision).not.toBe(before); expect(sent[3]!.revision).toBe(revisionOf(doc));
    hook.rerender({ ...props, status: "connecting" }); await settle(LIVE_HEARTBEAT_MS * 3); expect(sent).toHaveLength(4);
    hook.rerender({ ...props, status: "synced", selected: ["n1"] }); await waitSent(5); expect(sent[4]!.seq).toBe(5);

    const b = mount(); await waitSent(6); expect(sent[5]!.tabId).not.toBe(sent[0]!.tabId);
    const oldIds = new Set(sent.map((s) => s.tabId)); hook.unmount(); b.hook.unmount();
    const c = mount(); await waitSent(7); expect(oldIds.has(sent[6]!.tabId)).toBe(false); c.hook.unmount();

    sent = [];
    const ov = mount({ selected: ["n1", "n1", "bad id!", "bad id!", ...Array.from({ length: LIVE_SELECTION_MAX + 5 }, (_, i) => "id" + i)] });
    await waitSent(1); expect(sent[0]!.selectedIds).toHaveLength(LIVE_SELECTION_MAX); expect(sent[0]!.selectedIds.slice(0, 2)).toEqual(["n1", "id0"]); expect(sent[0]!.overflow).toBe(7); ov.hook.unmount();
    mount({ selected: ["bad id!"] }); await waitSent(2); expect(sent[1]).toMatchObject({ selectedIds: [], overflow: 1 });
  });

  it("handles BYOA flag, 403 refusal, slow retry, in-flight refusal, bursts, drags, digest/selection races, viewports & focus", async () => {
    vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0");
    const off = mount({ selected: ["n1"] }); await settle(LIVE_HEARTBEAT_MS * 2); expect(sent).toEqual([]); off.hook.unmount();
    vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1"); replyStatus = 403;
    const { doc, hook, props } = mount({ selected: ["n1"] }); await waitSent(1);
    act(() => { doc.getMap("artboards").set("n2", new Y.Map()); });
    for (let i = 0; i < 5; i++) await ackedEdit(doc, hook, props, i);
    await settle(LIVE_HEARTBEAT_MS * 2); expect(sent).toHaveLength(1);
    replyStatus = 200; await settle(LIVE_RETRY_MS); await waitSent(2);
    expect(sent[1]).toMatchObject({ seq: 2, selectedIds: ["n1"], revision: revisionOf(doc) }); hook.unmount();

    sent = []; replyStatus = 403; const s = mount({ selected: ["n1"] }); await waitSent(1); replyStatus = 200;
    s.hook.rerender({ ...s.props, status: "syncing" }); await settle(LIVE_RETRY_MS + 100); expect(sent).toHaveLength(1);
    s.hook.rerender({ ...s.props, status: "synced" }); await waitSent(2); await settle(1_000); expect(sent).toHaveLength(2); s.hook.unmount();

    sent = []; replyStatus = 403; const g = deferred(); fetchGate = g.promise;
    const r = mount({ selected: ["n1"] }); await waitSent(1); await ackedEdit(r.doc, r.hook, r.props, 0); await settle(1_000);
    fetchGate = null; g.resolve(); await settle(LIVE_HEARTBEAT_MS * 2); expect(sent).toHaveLength(1);
    for (const st of ["disconnected", "connected", "synced"]) { r.hook.rerender({ ...r.props, status: st }); await settle(100); }
    await waitSent(2); r.hook.rerender({ ...r.props, selected: [] }); await waitSent(3); r.hook.unmount();

    // Bursts, drags, selection during acked edit, reconnect+selection, pending digest races.
    sent = []; replyStatus = 200;
    const b = mount({ selected: ["n1"] }); await waitSent(1);
    for (let i = 0; i < 20; i++) { act(() => { b.doc.getMap("artboards").set("burst" + i, new Y.Map()); }); await settle(20); }
    await waitSent(2); await settle(1_000); expect(sent).toHaveLength(2); expect(sent[1]!.revision).toBe(revisionOf(b.doc));
    for (let i = 0; i < 60; i++) await ackedEdit(b.doc, b.hook, b.props, i);
    await vi.waitFor(() => expect(sent.at(-1)?.revision).toBe(revisionOf(b.doc)), { timeout: 3000, interval: 20 });
    expect(sent.length).toBeLessThanOrEqual(5); b.hook.unmount();

    sent = []; const e = mount({ selected: ["n1"] }); await waitSent(1);
    act(() => { e.doc.getMap("artboards").set("n2", new Y.Map()); });
    e.hook.rerender({ ...e.props, status: "syncing" }); await settle(20);
    e.hook.rerender({ ...e.props, status: "syncing", selected: ["n2"] }); await settle(80);
    e.hook.rerender({ ...e.props, status: "synced", selected: ["n2"] });
    await vi.waitFor(() => expect(sent.at(-1)?.selectedIds).toEqual(["n2"]), { timeout: 3000, interval: 20 });
    await settle(1_000); expect(sent).toHaveLength(2); expect(sent[1]).toMatchObject({ selectedIds: ["n2"], revision: revisionOf(e.doc) });
    e.hook.rerender({ ...e.props, status: "disconnected" }); await settle(50);
    e.hook.rerender({ ...e.props, status: "synced", selected: [] }); await waitSent(3); await settle(1_000);
    expect(sent.map((x) => x.selectedIds)).toEqual([["n1"], ["n2"], []]); e.hook.unmount();

    sent = []; const d1 = gateDigest();
    const u1 = mount({ selected: ["n1"] }), u2 = mount({ selected: ["n1"] }); await settle(50);
    u1.hook.unmount(); u2.hook.rerender({ ...u2.props, status: "disconnected" }); d1.release(); await settle(500);
    expect(sent).toEqual([]); d1.restore(); u2.hook.unmount();

    const d2 = gateDigest(), u3 = mount({ selected: ["n1"] }); await settle(50);
    u3.hook.rerender({ ...u3.props, status: "disconnected" }); await settle(50);
    u3.hook.rerender({ ...u3.props, status: "synced", selected: [] }); await settle(50);
    d2.release(); await waitSent(1); await settle(1_000); expect(sent.map((x) => x.selectedIds)).toEqual([[]]); d2.restore(); u3.hook.unmount();

    sent = []; const g2 = deferred(); fetchGate = g2.promise;
    const u4 = mount({ selected: ["n1"] }); await waitSent(1); u4.hook.rerender({ ...u4.props, selected: [] }); await settle(50);
    fetchGate = null; g2.resolve(); await waitSent(2); await settle(1_000); expect(sent.map((x) => x.selectedIds)).toEqual([["n1"], []]); u4.hook.unmount();

    // Viewport rounding/coalescing, invalid viewports, focus/blur/visibility.
    sent = []; const view = { x: -100.123456, y: 50.5, width: 1560.4444, height: 1000, zoom: 0.987654 };
    const vp = mount({ view }); await waitSent(1);
    expect(sent[0]!.viewport).toEqual({ x: -100.12, y: 50.5, width: 1560.44, height: 1000, zoom: 0.9877 });
    for (let i = 1; i <= 60; i++) { vp.hook.rerender({ ...vp.props, view: { ...view, x: view.x + i * 10 } }); await settle(16); }
    await settle(400); await vi.waitFor(() => expect(sent.at(-1)!.viewport.x).toBe(499.88), { timeout: 3000, interval: 20 });
    expect(sent.length).toBeLessThanOrEqual(6); const n = sent.length;
    vp.hook.rerender({ ...vp.props, view: { ...view, x: view.x + 600 } }); await settle(400); expect(sent.length).toBe(n); vp.hook.unmount();

    sent = []; const bad = mount({ view: { x: Number.NaN, y: 0, width: 100, height: 100, zoom: 1 } }); await waitSent(1);
    expect(sent[0]).not.toHaveProperty("viewport");
    bad.hook.rerender({ ...bad.props, view: { x: 0, y: 0, width: 0, height: 100, zoom: 1 } }); await settle(400);
    expect(sent.every((x) => !("viewport" in x))).toBe(true); bad.hook.unmount();

    let focused = true; const hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const f = mount(); await waitSent(sent.length + 1);
    expect(sent.at(-1)).toMatchObject({ focused: true }); expect(sent.at(-1)).not.toHaveProperty("viewport");
    focused = false; act(() => { window.dispatchEvent(new Event("blur")); }); await settle(400);
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ focused: false }), { timeout: 3000, interval: 20 });
    const k = sent.length; focused = true; act(() => { window.dispatchEvent(new Event("focus")); }); await settle(400);
    await vi.waitFor(() => expect(sent.length).toBe(k + 1), { timeout: 3000, interval: 20 }); expect(sent.at(-1)).toMatchObject({ focused: true });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); }); await settle(400); expect(sent.length).toBe(k + 1);
    hasFocus.mockRestore(); f.hook.unmount();
  });
});
