import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createContext, useContext, type Context } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ hostThrows: false, throwFrom: Infinity, renders: 0, hostRenders: 0 }));
const Tick = vi.hoisted(() => ({ ctx: null as unknown as Context<number> }));
Tick.ctx = createContext(0);

vi.mock("@/genui/lib/motion/library", async () => {
  const { motionAuditionProps, motionLibraryId } = await import("@/genui/lib/motion/source");
  const MotionAudition = defineComponent({
    name: "MotionAudition", description: "test double", props: motionAuditionProps,
    component: function Element() { useContext(Tick.ctx); if (++mode.renders >= mode.throwFrom) throw new Error("panel element failed"); return <p data-testid="motion-ok">ok</p>; },
  });
  const library = createLibrary({ id: motionLibraryId, components: [MotionAudition] }), { usePanelErrors } = await import("@/genui/PanelBoundary");
  return {
    default: function Host({ program }: { program: string }) {
      mode.hostRenders++;
      const onError = usePanelErrors();
      if (mode.hostThrows) throw new Error("panel host failed");
      return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
    },
  };
});

const { GeneratedBlock } = await import("@/genui/GeneratedBlock");
const ui = (id: string, t = 0) => <Tick.ctx.Provider value={t}><GeneratedBlock libraryId="motion" version={1} source={`root = MotionAudition(${JSON.stringify(id)})`} /><p data-testid="next-turn">next turn</p></Tick.ctx.Provider>;
const FALLBACK = "This panel could not be shown.", settle = () => new Promise((r) => setTimeout(r, 50));

afterEach(() => { cleanup(); Object.assign(mode, { hostThrows: false, throwFrom: Infinity, renders: 0, hostRenders: 0 }); vi.restoreAllMocks(); });

describe("PanelBoundary", () => {
  it("catches host throws, retries once, recovers when fault clears or source changes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mode.hostThrows = true;
    const { rerender } = render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.getByTestId("next-turn")).toBeTruthy();
    const first = mode.hostRenders;
    await settle(); expect(mode.hostRenders).toBe(first);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mode.hostRenders).toBeGreaterThan(first));
    await settle(); expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    mode.hostThrows = false; rerender(ui("f2"));
    await waitFor(() => expect(screen.getByTestId("motion-ok")).toBeTruthy());
    cleanup();
    mode.hostThrows = true; render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    mode.hostThrows = false; fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("motion-ok")).toBeTruthy());
  }, 10_000);

  it("catches element throws on first render or later re-render without looping", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mode.throwFrom = 1; render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.queryByTestId("motion-ok")).toBeNull();
    cleanup(); Object.assign(mode, { throwFrom: Infinity, renders: 0 });
    const { rerender } = render(ui("f1", 0));
    await waitFor(() => expect(screen.getByTestId("motion-ok")).toBeTruthy());
    const before = mode.renders;
    mode.throwFrom = before + 1; rerender(ui("f1", 1));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    const n = mode.renders;
    expect(n - before).toBeLessThanOrEqual(6);
    await settle(); expect(mode.renders).toBe(n);
  }, 10_000);

  it("every library passes usePanelErrors to Renderer and every host uses PanelBoundary", () => {
    expect(readFileSync(join(__dirname, "../../src/genui/lib/panel-ui.tsx"), "utf8")).toContain("onError={usePanelErrors()}");
    for (const lib of ["ad", "app", "campaign", "chat", "direction", "motion", "storyboard", "tray"]) {
      expect(readFileSync(join(__dirname, `../../src/genui/lib/${lib}/library.tsx`), "utf8"), lib).toMatch(/PanelRenderer|onError=\{usePanelErrors\(\)\}/);
    }
    for (const f of ["genui/canvas/LivePanelNode.tsx", "genui/lib/tray/TrayBlock.tsx", "genui/lib/direction/DirectionBlock.tsx", "maker/panels/ad-sheet.tsx", "genui/GeneratedBlock.tsx"]) {
      expect(readFileSync(join(__dirname, `../../src/${f}`), "utf8"), f).toContain("<PanelBoundary ");
    }
  });
});
