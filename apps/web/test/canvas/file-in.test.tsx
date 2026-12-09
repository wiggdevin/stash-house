/** File-in (dock.md; slice 2A): ghost flight from a result card to its new node, its limits, and the host hook-up. */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileIn, fileInCount, FILE_IN_MAX, FILE_IN_STAGGER_MS, FLY_MS } from "@/agent-ui/dock/fileIn";
import { CanvasHost } from "@/canvas/CanvasHost";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

function nodeEl() {
  const el = document.createElement("div");
  el.getBoundingClientRect = () => rect(500, 300, 200, 150);
  document.body.appendChild(el);
  return el;
}
const ghosts = () => document.querySelectorAll("[data-testid=file-in-ghost]").length;

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 }))));
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("fileIn", () => {
  it("flies one ghost, fades the node in, and removes the ghost when the flight ends", async () => {
    const node = nodeEl();
    let peak = 0;
    const mo = new MutationObserver(() => (peak = Math.max(peak, ghosts())));
    mo.observe(document.body, { childList: true });
    const done = fileIn({ from: rect(20, 20, 80, 80), node, label: "Dune", reduced: false });
    expect(node.style.opacity).toBe("0");
    expect(await done).toBe("flew");
    mo.disconnect();
    expect(peak).toBe(1);
    expect(ghosts()).toBe(0);
    expect(fileInCount()).toBe(0);
    expect(node.style.opacity).toBe("");
  });

  it("makes no ghost under reduced motion or for a card off screen: the node only fades in", async () => {
    const [a, b, c] = [nodeEl(), nodeEl(), nodeEl()];
    const created = vi.spyOn(document, "createElement");
    expect(await fileIn({ from: rect(20, 20, 80, 80), node: a, reduced: true })).toBe("faded");
    expect(await fileIn({ from: rect(-500, 20, 80, 80), node: b, reduced: false })).toBe("faded");
    expect(await fileIn({ from: null, node: c, reduced: false })).toBe("faded");
    expect(created.mock.calls.filter(([t]) => t === "div")).toHaveLength(0);
  });

  it("flies at most four at once, started 60ms apart; the rest fade in", async () => {
    const starts: number[] = [];
    let peak = 0;
    const mo = new MutationObserver((recs) => {
      for (const r of recs) for (const n of r.addedNodes) if ((n as HTMLElement).dataset?.testid === "file-in-ghost") starts.push(performance.now());
      peak = Math.max(peak, ghosts());
    });
    mo.observe(document.body, { childList: true });
    const runs = Array.from({ length: 6 }, () => fileIn({ from: rect(20, 20, 80, 80), node: nodeEl(), reduced: false }));
    const out = await Promise.all(runs);
    mo.disconnect();
    expect(out.filter((r) => r === "flew")).toHaveLength(FILE_IN_MAX);
    expect(out.filter((r) => r === "faded")).toHaveLength(2);
    expect(peak).toBeLessThanOrEqual(FILE_IN_MAX);
    // Staggered, not at once. The gaps are read from MutationObserver callbacks, so a busy test machine adds timer and
    // callback jitter of several ms (a full-suite run measured 54.6 ms for a 60 ms stagger): half a stagger is the floor.
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(FILE_IN_STAGGER_MS / 2);
    expect(ghosts()).toBe(0);
  });

  it("runs on the FLY spring (about 0.7s)", () => {
    expect(FLY_MS).toBeGreaterThan(500);
    expect(FLY_MS).toBeLessThan(1000);
  });
});

describe("file-in on the canvas", () => {
  it("flies from an on-screen result card when its item is placed, not on load and not on undo/redo", async () => {
    const s = summaryFromItem(FIXTURES.image);
    const doc = createCanvasDoc();
    const first = ops.placeItem(doc, { itemId: s.id, itemKind: s.kind, x: 0, y: 0, cache: cacheFromSummary(s) }, LOCAL);
    // A result card for the same item, on screen.
    const card = document.createElement("div");
    card.dataset.testid = "agent-result-card";
    card.dataset.itemId = s.id;
    card.getBoundingClientRect = () => rect(40, 40, 96, 96);
    document.body.appendChild(card);
    let made = 0;
    const mo = new MutationObserver((recs) => recs.forEach((r) => r.addedNodes.forEach((n) => (n as HTMLElement).dataset?.testid === "file-in-ghost" && made++)));
    mo.observe(document.body, { childList: true });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1200, height: 800 }} initialViewport={{ x: 600, y: 400, zoom: 1 }} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId(`canvas-node-${first}`)).toBeTruthy();
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(made).toBe(0); // the node that was there on load does not fly
    let second = "";
    act(() => {
      second = ops.placeItem(doc, { itemId: s.id, itemKind: s.kind, x: 400, y: 0, cache: cacheFromSummary(s) }, LOCAL);
    });
    await act(async () => new Promise((r) => setTimeout(r, FILE_IN_STAGGER_MS + 20)));
    expect(made).toBe(1);
    await act(async () => new Promise((r) => setTimeout(r, FLY_MS + 300)));
    expect(ghosts()).toBe(0);
    expect(screen.getByTestId(`canvas-node-${second}`).style.opacity).toBe("");
    // Delete and undo brings the same id back: it does not fly again.
    act(() => ops.deleteNodes(doc, [second], LOCAL));
    expect(screen.queryByTestId(`canvas-node-${second}`)).toBeNull();
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", metaKey: true });
    expect(screen.getByTestId(`canvas-node-${second}`)).toBeTruthy();
    act(() => ops.placeItem(doc, { itemId: "other", itemKind: "image", x: 900, y: 0, cache: cacheFromSummary(s) }, LOCAL));
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    mo.disconnect();
    expect(made).toBe(1); // "other" has no card on screen
  });
});
