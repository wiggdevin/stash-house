/**
 * 3z WARN 9: a storyboard has one edited shot. The inspector heading names it, the paused player shows it after a
 * selection or a reorder, and while the board plays the shot under the playhead is marked on its own ("Playing shot N",
 * amber) while the edited shot stays. A pause makes the shot it stopped on the edited one.
 */
import { createCanvasDoc, createFrame, joinMake, LOCAL, setFrameMake, setShot } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  // jsdom has neither; the panel measures its width and scrolls the strip.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = function () {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let n = 0;
function board() {
  const doc = createCanvasDoc();
  const make = `m_${String(++n).padStart(32, "9")}`;
  const ids = ["Opening", "Chase", "Ending"].map((name, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2400, y: 0, name }, LOCAL);
    // Pages set here: three frames with no page tie, and a tie is ordered by uuidv7 id, random within a millisecond.
    if (i === 0) setFrameMake(doc, id, make, LOCAL);
    else joinMake(doc, id, make, i, LOCAL);
    setShot(doc, id, { shotDurationS: 0.5 }, LOCAL);
    return id;
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 450, zoom: 0.05 }} />
    </QueryClientProvider>,
  );
  return ids;
}
function pick(id: string) {
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${id}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
}
const title = () => screen.getByTestId("maker-inspector-title").textContent;
const clock = () => screen.getByTestId("sb-clock").textContent ?? "";

describe("3z WARN 9: one edited shot", () => {
  it("the heading names the edited shot, and the paused player follows a canvas pick, a strip pick and a reorder", async () => {
    const [, , third] = board();
    pick(third!);
    await waitFor(() => expect(screen.getByTestId("sb-thumb-3")).toBeTruthy());
    expect(title()).toBe("Shot 3 of 3");
    await waitFor(() => expect(clock()).toMatch(/^Shot 3 · /));
    // A strip pick moves the heading and the player; the canvas selection stays on the third frame.
    fireEvent.keyDown(screen.getByTestId("sb-thumb-3"), { key: "ArrowLeft" });
    await waitFor(() => expect(title()).toBe("Shot 2 of 3"));
    await waitFor(() => expect(clock()).toMatch(/^Shot 2 · /));
    // Alt+Left moves the edited shot first: the paused player goes with it.
    fireEvent.keyDown(screen.getByTestId("sb-thumb-2"), { key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(title()).toBe("Shot 1 of 3"));
    await waitFor(() => expect(clock()).toMatch(/^Shot 1 · /));
  });

  it("while playing the playing shot is marked apart and the edited shot stays; a pause makes it the edited shot", async () => {
    const [first] = board();
    pick(first!);
    await waitFor(() => expect(screen.getByTestId("sb-thumb-1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("sb-play"));
    await waitFor(() => expect(clock()).toMatch(/^Playing shot 2 · /), { timeout: 3000 });
    expect(title()).toBe("Shot 1 of 3");
    expect(screen.getByRole("group", { name: "Shot 1" }) ?? null).toBeTruthy();
    expect(within(screen.getByTestId("sb-thumb-2")).getByTestId("sb-thumb-playing").textContent).toBe("Playing");
    expect(screen.getByTestId("sb-thumb-1").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("sb-play-ring")).toBeTruthy();
    fireEvent.click(screen.getByTestId("sb-play"));
    await waitFor(() => expect(title()).toMatch(/^Shot [23] of 3$/));
    const at = /^Shot (\d)/.exec(title() ?? "")![1];
    expect(clock()).toMatch(new RegExp(`^Shot ${at} · `));
    expect(screen.queryByTestId("sb-thumb-playing")).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("sb-play-ring")).toBeNull());
  });
});
