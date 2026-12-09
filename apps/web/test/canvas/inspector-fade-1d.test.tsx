/** NIT 22 (design/1d): the phone Inspector closes with a down chevron, and the Inspector body and the agent thread
 * fade at the bottom while more sits below, updated on content and size changes as well as on scroll. */
import { createCanvasDoc, createFrame, addText, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { bottomFadeMask, moreBelow, useMoreBelow } from "@/canvas/useEdgeFade";

const RECT = (w: number, h: number) => () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0, toJSON: () => ({}) });

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("bottom fade", () => {
  it("is on only while more sits below the fold, with a 24px mask", () => {
    expect(moreBelow({ scrollTop: 0, scrollHeight: 300, clientHeight: 300 })).toBe(false);
    expect(moreBelow({ scrollTop: 0, scrollHeight: 500, clientHeight: 300 })).toBe(true);
    expect(moreBelow({ scrollTop: 200, scrollHeight: 500, clientHeight: 300 })).toBe(false);
    expect(bottomFadeMask(false)).toBeUndefined();
    expect(bottomFadeMask(true)?.maskImage).toBe("linear-gradient(to bottom, #000 calc(100% - 24px), transparent)");
  });

  it("updates when the content grows, without a scroll event", async () => {
    let height = 300;
    function Probe() {
      const { ref, more } = useMoreBelow<HTMLDivElement>();
      const [rows, setRows] = useState(1);
      return (
        <>
          <div
            ref={(el) => {
              if (el) Object.defineProperties(el, { scrollHeight: { get: () => height, configurable: true }, clientHeight: { value: 300, configurable: true } });
              ref(el);
            }}
            data-testid="scroller"
            data-more={more || undefined}
          >
            {Array.from({ length: rows }, (_, i) => (
              <p key={i}>row</p>
            ))}
          </div>
          <button type="button" onClick={() => setRows((r) => r + 1)}>
            add
          </button>
        </>
      );
    }
    render(<Probe />);
    expect(screen.getByTestId("scroller").dataset.more).toBeUndefined();
    height = 600;
    fireEvent.click(screen.getByText("add"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId("scroller").dataset.more).toBe("true");
  });
});

describe("phone inspector", () => {
  it("closes with a down chevron, not a sidebar icon", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Moodboard" }, LOCAL);
    addText(doc, { frameId: frame, text: "Hello", x: 100, y: 100, width: 600, height: 120 }, LOCAL);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 390, height: 844 }} initialViewport={{ x: 195, y: 422, zoom: 1 }} />
      </QueryClientProvider>,
    );
    screen.getByTestId("canvas-host").getBoundingClientRect = RECT(390, 844);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    const close = screen.getByTestId("maker-inspector-close");
    expect(close.querySelector("svg")?.getAttribute("class")).toContain("lucide-chevron-down");
    expect(close.querySelector(".lucide-panel-right-close")).toBeNull();
    expect(screen.getByTestId("maker-inspector-body")).toBeTruthy();
  });
});
