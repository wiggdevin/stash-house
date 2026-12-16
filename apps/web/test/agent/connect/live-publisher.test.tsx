// The browser side of the live canvas read: what a mounted canvas publishes, and when. fetch is mocked; no server.
import { createHash } from "node:crypto";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { useLiveCanvas } from "../../../src/canvas/useLiveCanvas";
import { LIVE_HEARTBEAT_MS, LIVE_RETRY_MS, LIVE_SELECTION_MAX } from "../../../src/contracts/live-canvas";

type View = { x: number; y: number; width: number; height: number; zoom: number };
type Props = { canvasId: string; doc: Y.Doc | null; status: string; selected: string[]; view?: View };
const revisionOf = (d: Y.Doc) => createHash("sha256").update(Y.encodeSnapshot(Y.snapshot(d))).digest("hex");
let sent: Record<string, any>[] = [];
let replyStatus = 200;
/** When set, every reply waits for it (the request has already gone out). */
let fetchGate: Promise<void> | null = null;
const fetchMock = vi.fn(async (_u: string, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  if (fetchGate) await fetchGate;
  return replyStatus === 200 ? Response.json({ accepted: true, cursor: "x.1" }) : Response.json({ error: "no" }, { status: replyStatus });
});

function mount(initial: Partial<Props> = {}) {
  const doc = new Y.Doc();
  doc.getMap("artboards").set("n1", new Y.Map());
  const props: Props = { canvasId: "canvas-1", doc, status: "synced", selected: [], ...initial };
  const hook = renderHook((p: Props) => useLiveCanvas(p.canvasId, p.doc, p.status as never, p.selected, p.view), { initialProps: props });
  return { doc, hook, props };
}
const settle = async (ms = 200) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const waitSent = (n: number) => vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(n), { timeout: 3000, interval: 20 });

beforeEach(() => {
  sent = []; replyStatus = 200; fetchGate = null; fetchMock.mockClear();
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
// Unmount every hook: a window focus event would otherwise reach the tabs of earlier tests.
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("useLiveCanvas", () => {
  it("publishes once synced, with only the canvas, tab, sequence, revision and selection", async () => {
    const { doc, hook, props } = mount({ status: "connecting", selected: ["n1"] });
    await settle();
    expect(sent).toEqual([]);
    hook.rerender({ ...props, status: "synced" });
    await waitSent(1);
    const body = sent[0]!;
    expect(Object.keys(body).sort()).toEqual(["action", "canvasId", "focused", "overflow", "revision", "selectedIds", "seq", "tabId", "visible"].sort());
    expect(body).toMatchObject({ action: "publishLiveCanvas", canvasId: "canvas-1", seq: 1, selectedIds: ["n1"], overflow: 0, revision: revisionOf(doc) });
    expect(body.tabId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(fetchMock.mock.calls[0]![0]).toMatch(/\/api\/agent\/connect$/);
  });

  it("publishes on a selection change, a document change and a 5 second heartbeat, with an increasing sequence", async () => {
    const { doc, hook, props } = mount({ selected: [] });
    await waitSent(1);
    hook.rerender({ ...props, selected: ["n1"] });
    await waitSent(2);
    expect(sent[1]).toMatchObject({ seq: 2, selectedIds: ["n1"], tabId: sent[0]!.tabId });
    const before = sent[1]!.revision;
    act(() => { doc.getMap("artboards").delete("n1"); });
    await waitSent(3);
    expect(sent[2]!.revision).not.toBe(before);
    expect(sent[2]!.revision).toBe(revisionOf(doc));
    const n = sent.length;
    await settle(LIVE_HEARTBEAT_MS + 50);
    await waitSent(n + 1);
    expect(sent[n]).toMatchObject({ seq: n + 1, selectedIds: ["n1"], revision: sent[2]!.revision });
  });

  it("stops while not synced and publishes again on reconnect", async () => {
    const { hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    hook.rerender({ ...props, selected: ["n1"], status: "connecting" });
    await settle(LIVE_HEARTBEAT_MS * 3);
    expect(sent).toHaveLength(1);
    hook.rerender({ ...props, selected: ["n1"], status: "synced" });
    await waitSent(2);
    expect(sent[1]!.seq).toBe(2);
  });

  it("dedupes, drops ids that are not node ids, and counts dropped and capped ids as overflow", async () => {
    const many = Array.from({ length: LIVE_SELECTION_MAX + 5 }, (_, i) => "id" + i);
    mount({ selected: ["n1", "n1", "bad id!", "bad id!", ...many] });
    await waitSent(1);
    expect(sent[0]!.selectedIds).toHaveLength(LIVE_SELECTION_MAX);
    expect(sent[0]!.selectedIds.slice(0, 2)).toEqual(["n1", "id0"]);
    // 6 over the cap plus one distinct invalid id: a reader never sees a dropped id as a smaller selection.
    expect(sent[0]!.overflow).toBe(7);
  });

  it("an invalid id alone is overflow, not an empty selection", async () => {
    mount({ selected: ["bad id!"] });
    await waitSent(1);
    expect(sent[0]!.selectedIds).toEqual([]);
    expect(sent[0]!.overflow).toBe(1);
  });

  it("hashes the document once per update, not once per publish", async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest");
    const { hook, props } = mount({ selected: [] });
    await waitSent(1);
    hook.rerender({ ...props, selected: ["n1"] });
    await waitSent(2);
    await settle(LIVE_HEARTBEAT_MS + 50);
    await waitSent(3);
    expect(digest).toHaveBeenCalledTimes(1);
    digest.mockRestore();
  });

  it("gives each mounted canvas its own tab id and keeps it for the mount", async () => {
    const a = mount(), b = mount();
    await waitSent(2);
    expect(new Set(sent.map((s) => s.tabId)).size).toBe(2);
    a.hook.unmount(); b.hook.unmount();
    const ids = new Set(sent.map((s) => s.tabId));
    const c = mount();
    await waitSent(3);
    expect(ids.has(sent[2]!.tabId)).toBe(false);
    c.hook.unmount();
  });

  it("publishes nothing when the personal Connect flag is off, and stops heartbeats after a refusal", async () => {
    vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0");
    const off = mount({ selected: ["n1"] });
    await settle(LIVE_HEARTBEAT_MS * 2);
    expect(sent).toEqual([]);
    off.hook.unmount();
    vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
    replyStatus = 403;
    const on = mount({ selected: ["n1"] });
    await waitSent(1);
    await settle(LIVE_HEARTBEAT_MS * 2);
    expect(sent).toHaveLength(1);
    // A real change tries again.
    on.hook.rerender({ ...on.props, selected: [] });
    await waitSent(2);
  });

  it("after a refusal retries slowly without a selection change, and a doc edit does not lift the refusal", async () => {
    replyStatus = 403;
    const { doc } = mount({ selected: ["n1"] });
    await waitSent(1);
    act(() => { doc.getMap("artboards").set("n2", new Y.Map()); });
    await settle(LIVE_HEARTBEAT_MS * 2);
    expect(sent).toHaveLength(1);
    // The owner creates the live pairing elsewhere: the slow retry picks it up.
    replyStatus = 200;
    await settle(LIVE_RETRY_MS);
    await waitSent(2);
    expect(sent[1]).toMatchObject({ seq: 2, selectedIds: ["n1"], revision: revisionOf(doc) });
  });

  it("coalesces a burst of doc updates into one publish", async () => {
    const { doc } = mount({ selected: ["n1"] });
    await waitSent(1);
    // Remote edits arrive one by one (a drag, a collaborator typing), not in one React batch.
    for (let i = 0; i < 20; i++) {
      act(() => { doc.getMap("artboards").set("burst" + i, new Y.Map()); });
      await settle(20);
    }
    await waitSent(2);
    await settle(1_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.revision).toBe(revisionOf(doc));
  });

  // Review BLOCK: useCanvasDoc moves synced -> syncing -> synced on every acknowledged local edit.
  async function ackedEdit(doc: Y.Doc, hook: ReturnType<typeof mount>["hook"], props: Props, i: number) {
    act(() => { doc.getMap("artboards").set("drag" + i, new Y.Map()); });
    hook.rerender({ ...props, status: "syncing" });
    await settle(50);
    hook.rerender({ ...props, status: "synced" });
    await settle(50);
  }

  it("a 6 second drag of acknowledged local edits publishes a few times, not once per edit", async () => {
    const { doc, hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    for (let i = 0; i < 60; i++) await ackedEdit(doc, hook, props, i);
    // Fake timers do not await the real Web Crypto digest: wait for the final revision itself.
    await vi.waitFor(() => expect(sent.at(-1)?.revision).toBe(revisionOf(doc)), { timeout: 3000, interval: 20 });
    expect(sent.length).toBeLessThanOrEqual(4);
  });

  it("keeps a refusal through acknowledged edits; only a real reconnect lifts it", async () => {
    replyStatus = 403;
    const { doc, hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    for (let i = 0; i < 10; i++) await ackedEdit(doc, hook, props, i);
    await settle(LIVE_HEARTBEAT_MS * 2);
    expect(sent).toHaveLength(1);
    hook.rerender({ ...props, status: "disconnected" });
    await settle(100);
    hook.rerender({ ...props, status: "connected" });
    await settle(100);
    hook.rerender({ ...props, status: "synced" });
    await waitSent(2);
  });

  it("a digest still pending when the tab unmounts or drops sync sends nothing", async () => {
    const real = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (a, d) => { await gate; return real(a, d); });
    const one = mount({ selected: ["n1"] });
    const two = mount({ selected: ["n1"] });
    await settle(50);
    one.hook.unmount();
    two.hook.rerender({ ...two.props, status: "disconnected" });
    release();
    await settle(500);
    expect(sent).toEqual([]);
    digest.mockRestore();
    two.hook.unmount();
  });

  // Verify round on 0f8efc2f.
  it("drops a queued edit publish when the request in flight is refused", async () => {
    replyStatus = 403;
    let release!: () => void;
    fetchGate = new Promise<void>((r) => { release = r; });
    const { doc, hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    await ackedEdit(doc, hook, props, 0);
    await settle(1_000); // the edit's settle timer fires while the first request is still out
    fetchGate = null; release();
    await settle(LIVE_HEARTBEAT_MS * 2);
    expect(sent).toHaveLength(1);
  });

  it("sends a slow retry that fell due during syncing once sync returns", async () => {
    replyStatus = 403;
    const { hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    replyStatus = 200;
    hook.rerender({ ...props, status: "syncing" });
    await settle(LIVE_RETRY_MS + 100);
    expect(sent).toHaveLength(1);
    hook.rerender({ ...props, status: "synced" });
    await waitSent(2);
    await settle(1_000);
    expect(sent).toHaveLength(2);
  });

  it("a selection change during an acknowledged edit publishes once, with the new selection and revision", async () => {
    const { doc, hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    act(() => { doc.getMap("artboards").set("n2", new Y.Map()); });
    hook.rerender({ ...props, status: "syncing" });
    await settle(20);
    hook.rerender({ ...props, status: "syncing", selected: ["n2"] });
    await settle(80);
    hook.rerender({ ...props, status: "synced", selected: ["n2"] });
    await vi.waitFor(() => expect(sent.at(-1)?.selectedIds).toEqual(["n2"]), { timeout: 3000, interval: 20 });
    await settle(1_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ selectedIds: ["n2"], revision: revisionOf(doc) });
  });

  // Review of 0f8efc2f..7a50b825, WARN 1: a request the outgoing publish already represents is not sent again.
  it("a reconnect and a selection change in the same render publish once", async () => {
    const { hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    hook.rerender({ ...props, status: "disconnected" });
    await settle(50);
    hook.rerender({ ...props, status: "synced", selected: [] });
    await waitSent(2);
    await settle(1_000);
    expect(sent.map((x) => x.selectedIds)).toEqual([["n1"], []]);
  });

  it("a selection change while the first digest is pending publishes once, with the newest selection", async () => {
    const real = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (a, d) => { await gate; return real(a, d); });
    const { hook, props } = mount({ selected: ["n1"] });
    await settle(50);
    hook.rerender({ ...props, selected: [] });
    await settle(50);
    release();
    await waitSent(1);
    await settle(1_000);
    expect(sent.map((x) => x.selectedIds)).toEqual([[]]);
    digest.mockRestore();
  });

  it("a selection change after the publish went out is still sent", async () => {
    let release!: () => void;
    fetchGate = new Promise<void>((r) => { release = r; });
    const { hook, props } = mount({ selected: ["n1"] });
    await waitSent(1);
    hook.rerender({ ...props, selected: [] });
    await settle(50);
    fetchGate = null; release();
    await waitSent(2);
    await settle(1_000);
    expect(sent.map((x) => x.selectedIds)).toEqual([["n1"], []]);
  });

  it("a reconnect while a digest is pending never sends the selection from before it", async () => {
    const real = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (a, d) => { await gate; return real(a, d); });
    const { hook, props } = mount({ selected: ["n1"] });
    await settle(50);
    hook.rerender({ ...props, status: "disconnected" });
    await settle(50);
    hook.rerender({ ...props, status: "synced", selected: [] });
    await settle(50);
    release();
    await waitSent(1);
    await settle(1_000);
    expect(sent.map((x) => x.selectedIds)).toEqual([[]]);
    digest.mockRestore();
  });

  it("sends the viewport rounded, and a pan or zoom publishes once it settles, not per frame", async () => {
    const view = { x: -100.123456, y: 50.5, width: 1560.4444, height: 1000, zoom: 0.987654 };
    const { hook, props } = mount({ view });
    await waitSent(1);
    expect(sent[0]!.viewport).toEqual({ x: -100.12, y: 50.5, width: 1560.44, height: 1000, zoom: 0.9877 });
    // 60 frames of panning over 1 s: a few publishes at most, the last with the final viewport.
    for (let i = 1; i <= 60; i++) { hook.rerender({ ...props, view: { ...view, x: view.x + i * 10 } }); await settle(16); }
    await settle(400);
    await vi.waitFor(() => expect(sent.at(-1)!.viewport.x).toBe(499.88), { timeout: 3000, interval: 20 });
    expect(sent.length).toBeLessThanOrEqual(6);
    // The same viewport again sends nothing new.
    const n = sent.length;
    hook.rerender({ ...props, view: { ...view, x: view.x + 600 } });
    await settle(400);
    expect(sent.length).toBe(n);
  });

  it("leaves out a viewport that is not finite or not positive, and sends none without one", async () => {
    const { hook, props } = mount({ view: { x: Number.NaN, y: 0, width: 100, height: 100, zoom: 1 } });
    await waitSent(1);
    expect(sent[0]).not.toHaveProperty("viewport");
    hook.rerender({ ...props, view: { x: 0, y: 0, width: 0, height: 100, zoom: 1 } });
    await settle(400);
    expect(sent.every((b) => !("viewport" in b))).toBe(true);
    const plain = mount();
    await waitSent(sent.length + 1);
    expect(sent.at(-1)).not.toHaveProperty("viewport");
    plain.hook.unmount();
  });

  it("publishes a focus, blur or visibility change, with the new flags", async () => {
    let focused = true;
    const hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    mount();
    await waitSent(1);
    expect(sent[0]).toMatchObject({ focused: true });
    focused = false;
    act(() => { window.dispatchEvent(new Event("blur")); });
    await settle(400);
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ focused: false }), { timeout: 3000, interval: 20 });
    const n = sent.length;
    focused = true;
    act(() => { window.dispatchEvent(new Event("focus")); });
    await settle(400);
    await vi.waitFor(() => expect(sent.length).toBe(n + 1), { timeout: 3000, interval: 20 });
    expect(sent.at(-1)).toMatchObject({ focused: true });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle(400);
    expect(sent.length).toBe(n + 1); // flags unchanged: nothing new to say
    hasFocus.mockRestore();
  });
});

