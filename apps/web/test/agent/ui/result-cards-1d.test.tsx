/** WARN 15 (design/1d): full-width 3-column cards, a working Place all, no repeated placement card, actions on touch. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Part, repeatedPlacements } from "@/agent-ui/ChatPanel";
import type { TurnPart } from "@/agent-ui/thread";
import { ResultCardActionsContext, ToolResultCards } from "@/agent-ui/thread/actions";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/canvas/main" }));
afterEach(cleanup);

const item = (n: number) => ({ itemId: `i${n}`, title: `Item ${n}`, cover: null });
type ToolPart = Extract<TurnPart, { kind: "tool" }>;
const tool = (name: ToolPart["name"], items: ToolPart["items"], callId: string = name): ToolPart => ({ kind: "tool", callId, name, status: "ok", summary: "", error: null, items });

describe("result cards", () => {
  it("fill a 3-column grid: square cards with no fixed 112px width", () => {
    render(<ToolResultCards items={[item(1), item(2), item(3), item(4)]} label="Results" />);
    const rows = screen.getAllByRole("row");
    for (const r of rows) expect(r.className).toMatch(/\bgrid-cols-3\b/);
    for (const c of screen.getAllByTestId("agent-result-card")) {
      expect(c.className).toMatch(/\baspect-square\b/);
      expect(c.className).toMatch(/\bw-full\b/);
      expect(c.className).not.toMatch(/\bsize-28\b/);
    }
  });

  it("show their actions at rest on a coarse pointer", () => {
    render(<ToolResultCards items={[item(1)]} label="Results" />);
    const actions = screen.getByTestId("agent-result-open").parentElement!;
    expect(actions.className).toContain("pointer-coarse:opacity-100");
  });

  it("Place all places every card in order and stops at the first failure", async () => {
    const placed: string[] = [];
    const place = vi.fn(async (c: { itemId: string }) => {
      if (c.itemId === "i3") throw new Error("gone");
      placed.push(c.itemId);
    });
    render(
      <ResultCardActionsContext.Provider value={{ place }}>
        <ToolResultCards items={[item(1), item(2), item(3), item(4)]} label="Results" />
      </ResultCardActionsContext.Provider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("agent-result-place-all"));
    });
    expect(placed).toEqual(["i1", "i2"]);
    expect(place).toHaveBeenCalledTimes(3);
    expect((await screen.findByTestId("agent-result-error")).textContent).toContain("Could not place Item 3");
  });

  it("no Place all for one card or without a place action", () => {
    const { unmount } = render(
      <ResultCardActionsContext.Provider value={{ place: () => {} }}>
        <ToolResultCards items={[item(1)]} label="Results" />
      </ResultCardActionsContext.Provider>,
    );
    expect(screen.queryByTestId("agent-result-place-all")).toBeNull();
    unmount();
    render(<ToolResultCards items={[item(1), item(2)]} label="Results" />);
    expect(screen.queryByTestId("agent-result-place-all")).toBeNull();
  });

  it("a place_item result repeating cards already shown keeps its tool line and drops its cards", () => {
    const parts: TurnPart[] = [tool("search_library", [item(1), item(2)], "s"), tool("place_item", [{ ...item(1), nodeIds: ["n1"] }], "p1"), tool("place_item", [item(9)], "p2")];
    expect([...repeatedPlacements(parts)]).toEqual([1]);
    render(<Part part={parts[1]!} live={false} hideCards />);
    expect(screen.getByTestId("agent-tool-line")).toBeTruthy();
    expect(screen.queryByTestId("agent-result-cards")).toBeNull();
  });
});
