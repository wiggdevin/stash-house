/**
 * 3z W9: a generated panel that throws while rendering is caught by Stash's own boundary around the panel. The panel
 * shows "This panel could not be shown", Try again works once, and the rest of the chat keeps working.
 * The motion library is replaced by a double: a host part (Stash code around the vendor Renderer, like the storyboard
 * or flow hosts) and a MotionAudition inside the vendor Renderer, each throwing on demand. The vendor's own element
 * boundary (which shows the last good children again) is in the path.
 * A vendor element that throws on its first render: the vendor boundary draws nothing for it and reports it only to
 * `Renderer.onError`. The double's host passes `usePanelErrors()` there, as every real library file does (checked below).
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createContext, useContext, type Context } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ hostThrows: false, throwFrom: Infinity, renders: 0, hostRenders: 0 }));
/** Stands for any context a real panel reads (the canvas doc, the host): a change re-renders it past the vendor memo. */
const Tick = vi.hoisted(() => ({ ctx: null as unknown as Context<number> }));
Tick.ctx = createContext(0);

vi.mock("@/genui/lib/motion/library", async () => {
  const { motionAuditionProps, motionLibraryId } = await import("@/genui/lib/motion/source");
  const MotionAudition = defineComponent({
    name: "MotionAudition",
    description: "test double",
    props: motionAuditionProps,
    component: function Element() {
      useContext(Tick.ctx);
      mode.renders++;
      if (mode.renders >= mode.throwFrom) throw new Error("panel element failed");
      return <p data-testid="motion-ok">ok</p>;
    },
  });
  const library = createLibrary({ id: motionLibraryId, components: [MotionAudition] });
  // Before the fix PanelBoundary has no usePanelErrors: the host then passes no onError, as the libraries did.
  const boundary = (await import("@/genui/PanelBoundary")) as { usePanelErrors?: () => (e: unknown[]) => void };
  const useErrors = boundary.usePanelErrors ?? (() => undefined);
  return {
    default: function Host({ program }: { program: string }) {
      mode.hostRenders++;
      const onError = useErrors();
      if (mode.hostThrows) throw new Error("panel host failed");
      return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
    },
  };
});

const { GeneratedBlock } = await import("@/genui/GeneratedBlock");
const src = (id: string) => `root = MotionAudition(${JSON.stringify(id)})`;
const ui = (id: string, t = 0) => (
  <Tick.ctx.Provider value={t}>
    <GeneratedBlock libraryId="motion" version={1} source={src(id)} />
    <p data-testid="next-turn">next turn</p>
  </Tick.ctx.Provider>
);
const FALLBACK = "This panel could not be shown.";
const settle = () => new Promise((r) => setTimeout(r, 50));

afterEach(() => {
  cleanup();
  Object.assign(mode, { hostThrows: false, throwFrom: Infinity, renders: 0, hostRenders: 0 });
  vi.restoreAllMocks();
});

describe("3z W9: Stash's own boundary around each generated panel", () => {
  it("a panel whose host always throws shows the fallback; Try again works once; the chat goes on (3z W9)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mode.hostThrows = true;
    render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.getByTestId("next-turn")).toBeTruthy();
    const first = mode.hostRenders;
    await settle();
    expect(mode.hostRenders).toBe(first);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mode.hostRenders).toBeGreaterThan(first));
    await settle();
    expect(screen.getByText(FALLBACK)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    const second = mode.hostRenders;
    await settle();
    expect(mode.hostRenders).toBe(second);
  }, 10_000);

  it("a panel that rendered once and then throws is caught and not drawn again and again (3z W9)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(ui("f1", 0));
    await waitFor(() => expect(screen.getByTestId("motion-ok")).toBeTruthy());
    const before = mode.renders;
    mode.throwFrom = before + 1;
    rerender(ui("f1", 1));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.getByTestId("next-turn")).toBeTruthy();
    const n = mode.renders;
    expect(n - before).toBeLessThanOrEqual(6);
    await settle();
    expect(mode.renders).toBe(n);
  }, 10_000);

  it("Try again draws the panel again when the fault has gone (3z W9)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mode.hostThrows = true;
    render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    mode.hostThrows = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("motion-ok")).toBeTruthy());
  }, 10_000);

  it("a new source starts again: the fallback goes and the new panel shows (3z W9)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mode.hostThrows = true;
    const { rerender } = render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    mode.hostThrows = false;
    rerender(ui("f2"));
    await waitFor(() => expect(screen.getByTestId("motion-ok")).toBeTruthy());
  }, 10_000);

  it("a vendor element that throws on its first render shows the fallback, not an empty panel (3z W9)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mode.throwFrom = 1;
    render(ui("f1"));
    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.getByTestId("next-turn")).toBeTruthy();
    expect(screen.queryByTestId("motion-ok")).toBeNull();
  }, 10_000);

  it("every generated library passes usePanelErrors to the vendor Renderer (3z W9)", () => {
    for (const lib of ["ad", "app", "campaign", "chat", "direction", "motion", "storyboard", "tray"]) {
      const src = readFileSync(join(__dirname, `../../src/genui/lib/${lib}/library.tsx`), "utf8");
      expect(src, lib).toMatch(/const onError = usePanelErrors\(\);/);
      expect(src.match(/<Renderer /g)?.length, lib).toBe(src.match(/onError=\{onError\}/g)?.length);
    }
  });

  it("every host that draws a library renderer outside the chat block has its own PanelBoundary (3z W9)", () => {
    for (const f of ["genui/canvas/LivePanelNode.tsx", "genui/lib/tray/TrayBlock.tsx", "genui/lib/direction/DirectionBlock.tsx", "maker/panels/ad-sheet.tsx", "genui/GeneratedBlock.tsx"])
      expect(readFileSync(join(__dirname, `../../src/${f}`), "utf8"), f).toContain("<PanelBoundary ");
  });
});
