import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasDots, dotGrid } from "@/canvas/CanvasDots";
import { MAX_ZOOM, MIN_ZOOM } from "@/canvas/viewport";

const viewport = { x: 0, y: 0, zoom: 1 };

function mount({ fine = true, reduce = false } = {}) {
  const media = new EventTarget();
  vi.stubGlobal("matchMedia", (query: string) => Object.assign(media, {
    matches: (!query.includes("pointer: fine") || fine) && (!query.includes("prefers-reduced-motion: no-preference") || !reduce),
  }));
  const ctx = { scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn() };
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const { container, rerender } = render(<CanvasDots viewport={viewport} />);
  const move = (pointerType = "mouse", buttons = 0) => {
    fireEvent.pointerMove(container, { pointerType, buttons, clientX: 100, clientY: 100 });
    vi.advanceTimersByTime(220);
  };
  return { container, context, ctx, move, rerender, patch: container.querySelector("canvas")! };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("canvas background", () => {
  it("tracks the viewport at 40 world units and keeps a readable pitch at both zoom limits", () => {
    expect(dotGrid(viewport)).toEqual({ x: 20, y: 20, step: 40 });
    expect(dotGrid({ x: -100.5, y: 80, zoom: 0.75 })).toEqual({ x: -85.5, y: 95, step: 30 });
    for (const zoom of [MIN_ZOOM, 0.16, 2, MAX_ZOOM]) {
      const { step } = dotGrid({ ...viewport, zoom });
      expect(step).toBeGreaterThanOrEqual(16);
      expect(step).toBeLessThanOrEqual(64);
      expect(Number.isInteger(Math.log2(step / (40 * zoom)))).toBe(true);
    }
  });

  it.each([
    ["reduced motion", { reduce: true }],
    ["a coarse pointer", { fine: false }],
  ] as const)("keeps the grid static for %s", (_, prefs) => {
    vi.useFakeTimers();
    const { move, patch, context } = mount(prefs);
    move();
    expect(patch.hidden).toBe(true);
    expect(context).not.toHaveBeenCalled();
  });

  it("pulls only on mouse hover, eases back, and stops on interaction or viewport changes", () => {
    vi.useFakeTimers();
    const { move, patch, ctx, container, rerender } = mount();
    expect(patch.getAttribute("aria-hidden")).toBe("true");
    move("touch");
    expect(patch.hidden).toBe(true);
    move();
    expect(patch.hidden).toBe(false);
    // The dot 40px right of the pointer moves 3px left. Coordinates are local to the patch.
    expect(ctx.fillRect).toHaveBeenCalledWith(124 + 40 - 3 - 1, 123, 2, 2);
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.pointerLeave(container);
    vi.advanceTimersByTime(64);
    expect(patch.hidden).toBe(false);
    vi.advanceTimersByTime(160);
    expect(patch.hidden).toBe(true);
    move();
    fireEvent.pointerDown(container);
    expect(patch.hidden).toBe(true);
    move("mouse", 1);
    expect(patch.hidden).toBe(true);
    move();
    rerender(<CanvasDots viewport={{ ...viewport, zoom: 2 }} />);
    expect(patch.hidden).toBe(true);
  });
});
