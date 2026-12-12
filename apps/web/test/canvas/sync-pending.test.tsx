import { HocuspocusProvider } from "@hocuspocus/provider";
import { addCard, getCard, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import * as animation from "@/agent-ui/dock/fileIn";
import { CanvasHost } from "@/canvas/CanvasHost";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { useCanvasDoc } from "@/canvas/useCanvasDoc";
import { statusLabel } from "@/canvas/status-label";

const authority = { workspaceId: "personal", userId: "A", mode: "open" } as const;
const grant = () => Response.json({ documentName: "workspace:personal:project:pending", token: "x".repeat(43) });
let peer: HocuspocusProvider;
beforeEach(() => {
  // Run the real grant, handshake and acknowledgment accounting. Only the transport is inert.
  vi.stubGlobal("WebSocket", class extends EventTarget { readyState = 1; send() {} close() {} });
  vi.stubGlobal("fetch", vi.fn(async () => grant()));
  const attach = HocuspocusProvider.prototype.attach;
  vi.spyOn(HocuspocusProvider.prototype, "attach").mockImplementation(function (this: HocuspocusProvider) {
    peer = this;
    attach.call(this);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

const mount = () => renderHook(() => useCanvasDoc("pending", undefined, authority));
const ack = () => act(() => peer.decrementUnsyncedChanges());
async function connect() {
  await act(async () => { await peer.onOpen(new Event("open")); });
  ack();
}
function note() {
  let id!: string;
  act(() => { id = addCard(peer.document, { cardKind: "note", title: "Keep this" }, LOCAL); });
  return id;
}
function warnsOnExit() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

it("keeps two edits made during a slow grant pending across the handshake", async () => {
  let release!: (value: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>(resolve => { release = resolve; }));
  const { result } = mount();
  const opening = peer.onOpen(new Event("open"));
  note();
  note();
  release(grant());
  await act(async () => { await opening; });
  act(() => { peer.synced = true; });
  ack();
  expect.soft(warnsOnExit()).toBe(true);
  expect(statusLabel(result.current.status, 2, 0)).toBe("Syncing · 2 items");
  note(); // Another write while the handshake reply is outstanding.
  ack();
  ack();
  expect(warnsOnExit()).toBe(true);
  ack();
  expect(result.current.status).toBe("synced");
  expect(warnsOnExit()).toBe(false);
});

it("reopens a clean cache without prompting before the handshake", async () => {
  const first = mount();
  await connect();
  const id = note();
  ack();
  first.unmount();
  mount();
  expect(getCard(peer.document, id)).toBeTruthy();
  expect(warnsOnExit()).toBe(false);
});

it("guards unsent edits when storage is full and releases the guard on acknowledgment", async () => {
  vi.useFakeTimers();
  const { result } = mount();
  await connect();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  note();
  act(() => vi.advanceTimersByTime(750));
  expect(result.current.offlineSaveFailed).toBe(true);
  expect(warnsOnExit()).toBe(true);
  expect(statusLabel(result.current.status, 1, 0)).toBe("Syncing · 1 item");
  ack();
  expect(warnsOnExit()).toBe(false);
  expect(result.current.status).toBe("synced");
});

it("shows Syncing until the last outstanding write is acknowledged", async () => {
  const { result } = mount();
  await connect();
  const label = () => statusLabel(result.current.status, 2, 0);
  note();
  note();
  expect(label()).toBe("Syncing · 2 items");
  ack();
  expect(label()).toBe("Syncing · 2 items");
  expect(warnsOnExit()).toBe(true);
  ack();
  expect(label()).toBe("Synced · 2 items");
  expect(warnsOnExit()).toBe(false);
});

it("flies an on-screen result once while its placement is pending", async () => {
  const item = summaryFromItem(FIXTURES.image);
  const flight = vi.spyOn(animation, "fileIn").mockResolvedValue("flew");
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <div data-testid="agent-result-card" data-item-id={item.id} />
    <CanvasHost canvasId="pending" authority={authority} viewportSize={{ width: 1200, height: 800 }}
      initialViewport={{ x: 600, y: 400, zoom: 1 }} />
  </QueryClientProvider>);
  screen.getByTestId("agent-result-card").getBoundingClientRect = () => new DOMRect(40, 40, 96, 96);
  await connect();
  act(() => { ops.placeItem(peer.document, { itemId: item.id, itemKind: item.kind, x: 0, y: 0, cache: cacheFromSummary(item) }, LOCAL); });
  expect(screen.getByTestId("canvas-status").textContent).toBe("Syncing · 1 item");
  expect(flight).toHaveBeenCalledTimes(1);
  ack();
  expect(flight).toHaveBeenCalledTimes(1);
});
