/**
 * 3z WARN 11: on touch every interaction surface is 44px. The New frame menu's rows are 44px on a coarse pointer and the
 * menu fades at its bottom edge while more make types sit below; the app's on-canvas Play chip has a 44px touch hit box
 * around its 22px pill; the output links (app sheet Open, PNG ready, saved item Open, Made board) are 44px tall on touch.
 * jsdom has no layout, so the sizes are read from the classes the browser applies (`pointer-coarse:` is
 * `@media (pointer: coarse)`); the 3z harness measures them in a real browser.
 */
import { createCanvasDoc, createFrame, joinMake, LOCAL, setFrameMake } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { NewFrameMenu } from "@/maker-canvas/NewFrameMenu";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("3z WARN 11: 44px touch targets", () => {
  it("the New frame menu has 44px rows on touch and a bottom fade while more sits below (3z WARN 11)", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    render(<NewFrameMenu onCreate={() => {}} />);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    const menu = screen.getByTestId("maker-new-frame-menu");
    const rows = menu.querySelectorAll("[role=menuitem]");
    expect(rows.length).toBeGreaterThan(5);
    for (const r of rows) expect(r.className).toContain("pointer-coarse:h-11");
    await waitFor(() => expect(menu.getAttribute("data-more")).toBe("true"));
    expect(menu.style.maskImage).toContain("linear-gradient");
  });

  it("the app Play chip has a 44px touch hit box (3z WARN 11)", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home" }, LOCAL);
    setFrameMake(doc, f, "m_" + "c".repeat(32), LOCAL);
    // A flow of two screens: the chip shows on its first one.
    joinMake(doc, createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 600, y: 0, name: "Detail" }, LOCAL), "m_" + "c".repeat(32), 1, LOCAL);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 390, height: 844 }} initialViewport={{ x: 195, y: 422, zoom: 0.6 }} />
      </QueryClientProvider>,
    );
    const chip = await screen.findByTestId("app-play-chip");
    expect(chip.className).toContain("h-[22px]");
    expect(chip.className).toMatch(/pointer-coarse:before:-inset-y-\[11px\]/);
    expect(chip.className).toContain("pointer-coarse:before:content-['']");
  });

  it("the output links are 44px tall on touch (3z WARN 11)", () => {
    const src = (f: string) => readFileSync(join(__dirname, "../../src", f), "utf8");
    const actions = src("maker/MakeActions.tsx");
    expect(actions).toMatch(/const LINK = "[^"]*pointer-coarse:min-h-11[^"]*"/);
    for (const id of ["make-export-link", "make-saved-link", "make-made-link"]) expect(actions).toMatch(new RegExp(`data-testid="${id}" className=\\{LINK\\}`));
    expect(src("maker/panels/app-screen.tsx")).toMatch(/data-testid="app-sheet-link" className="[^"]*pointer-coarse:min-h-11/);
  });
});
