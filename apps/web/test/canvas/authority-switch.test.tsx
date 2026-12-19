import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { loadOfflineState, syncUrl, useCanvasDoc } from "@/canvas/useCanvasDoc";

type ProviderOptions = {
  url: string; name: string; document: Y.Doc; token: () => Promise<string>;
  onSynced: (v: { state: boolean }) => void; onAuthenticationFailed: () => void;
  onStatus: (v: { status: "connecting" | "connected" | "disconnected" }) => void;
};
const peers = vi.hoisted(() => [] as { options: ProviderOptions; destroy: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[]);
vi.mock("@hocuspocus/provider", () => ({
  HocuspocusProvider: class {
    destroy = vi.fn();
    connect = vi.fn(async () => {});
    disconnect = vi.fn();
    constructor(options: ProviderOptions) { peers.push({ options, destroy: this.destroy, connect: this.connect, disconnect: this.disconnect }); }
  },
}));
afterEach(() => { cleanup(); peers.length = 0; vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); document.documentElement.removeAttribute("data-stash-canvas-sync"); });

const openAuthority = { workspaceId: "personal", userId: "A", mode: "open" as const };
const okGrant = () => Response.json({ documentName: "workspace:personal:project:retry", token: "x".repeat(43) });

it("cancels stale workspace grant on switch and denies without touching cache in Google mode", async () => {
  let deliver!: (r: Response) => void;
  vi.stubGlobal("fetch", vi.fn((p: string) => (p.includes("/west/") ? new Promise<Response>((r) => { deliver = r; }) : Promise.resolve(new Response(null, { status: 403 })))));
  const get = vi.spyOn(Storage.prototype, "getItem");
  const set = vi.spyOn(Storage.prototype, "setItem");
  try {
    const { result, rerender } = renderHook(({ workspaceId, userId }) => useCanvasDoc("same", undefined, { workspaceId, userId, mode: "google" }), { initialProps: { workspaceId: "west", userId: "A" } });
    expect(result.current.doc).toBeNull();
    const west = peers[0]!;
    const pending = west.options.token();
    act(() => west.options.onSynced({ state: true }));
    expect(result.current.doc).toBe(west.options.document);
    rerender({ workspaceId: "east", userId: "B" });
    expect(result.current.doc).toBeNull();
    expect(west.destroy).toHaveBeenCalledOnce();
    deliver(Response.json({ documentName: "workspace:west:project:same", token: "x".repeat(43) }));
    await expect(pending).rejects.toThrow(/refused/);
    const east = peers[1]!;
    expect(east.options.name).toBe("workspace:east:project:same");
    await expect(east.options.token()).rejects.toThrow(/refused/);
    act(() => east.options.onAuthenticationFailed());
    expect(result.current.doc).toBeNull();
    expect(east.destroy).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  } finally { get.mockRestore(); set.mockRestore(); }
});

it.each(["network", "5xx", "wait-disconnect"] as const)("retries transient %s grant failure while retaining open doc", async (kind) => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(() => (kind === "5xx" ? Promise.resolve(new Response(null, { status: 503 })) : Promise.reject(new Error("temporary")))).mockImplementation(() => Promise.resolve(okGrant())));
  const { result } = renderHook(() => useCanvasDoc("retry", undefined, openAuthority));
  const p = peers[0]!;
  const doc = result.current.doc!;
  doc.getMap("meta").set("recent", "unsaved");
  if (kind === "wait-disconnect") act(() => p.options.onStatus({ status: "connected" }));
  await expect(p.options.token()).rejects.toThrow();
  act(() => p.options.onAuthenticationFailed());
  expect(result.current.doc).toBe(doc);
  expect(p.destroy).not.toHaveBeenCalled();
  if (kind === "wait-disconnect") {
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(p.connect).not.toHaveBeenCalled();
    act(() => p.options.onStatus({ status: "disconnected" }));
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(p.connect).toHaveBeenCalledOnce();
  await expect(p.options.token()).resolves.toHaveLength(43);
  act(() => p.options.onSynced({ state: true }));
  expect(result.current).toMatchObject({ doc, status: "synced" });
});

it("403 closes canvas after flushing offline save, and unmatched origin creates no provider", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 403 })));
  const { result } = renderHook(() => useCanvasDoc("retry", undefined, openAuthority));
  result.current.doc!.getMap("meta").set("recent", "unsaved");
  await expect(peers[0]!.options.token()).rejects.toThrow(/refused/);
  act(() => peers[0]!.options.onAuthenticationFailed());
  expect(peers[0]!.destroy).toHaveBeenCalledOnce();
  expect(result.current.doc).toBeNull();
  const saved = new Y.Doc();
  try { Y.applyUpdate(saved, loadOfflineState("workspace:personal:project:retry")!); expect(saved.getMap("meta").get("recent")).toBe("unsaved"); } finally { saved.destroy(); }

  peers.length = 0;
  document.documentElement.setAttribute("data-stash-canvas-sync", JSON.stringify({ localOrigins: ["http://127.0.0.1:5694"], remoteOrigin: "https://fixture.example:5696", remoteSyncHost: "fixture.example:5697" }));
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const unmatched = renderHook(() => useCanvasDoc("unmatched", undefined, openAuthority));
  expect(unmatched.result.current).toMatchObject({ doc: null, status: "disconnected" });
  expect(peers).toHaveLength(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(syncUrl("ws://127.0.0.1:5695")).toBeNull();
});
