/** Wave 2 BLOCK 2 (2Y): on a touch screen the result-card actions sit under the thumb, and a narrow grid has 2 columns. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { columnsFor, ResultCards } from "@/agent-ui/thread/ResultCards";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const item = (n: number) => ({ itemId: `i${n}`, title: `Item ${n}`, cover: null });
const coarse = () => vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: coarse)", media: q, addEventListener() {}, removeEventListener() {} }));
const width = (w: number) => vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(w);

describe("columnsFor", () => {
  it("drops to two columns only for a touch grid under 380px", () => {
    expect(columnsFor(336, true)).toBe(2);
    expect(columnsFor(379, true)).toBe(2);
    expect(columnsFor(380, true)).toBe(3);
    expect(columnsFor(336, false)).toBe(3);
    expect(columnsFor(0, true)).toBe(3);
  });
});

describe("result cards on a touch screen (BLOCK 2)", () => {
  it("a 336px grid lays out two per row, and arrows move by two", () => {
    coarse();
    width(336);
    render(<ResultCards items={[item(1), item(2), item(3), item(4)]} reduced onOpen={() => {}} />);
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.className).toMatch(/\bgrid-cols-2\b/);
    const cards = screen.getAllByTestId("agent-result-card");
    cards[0]!.focus();
    fireEvent.keyDown(cards[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cards[2]);
  });

  it("a fine pointer keeps three columns at the same width", () => {
    width(336);
    render(<ResultCards items={[item(1), item(2), item(3), item(4)]} reduced />);
    expect(screen.getAllByRole("row")[0]!.className).toMatch(/\bgrid-cols-3\b/);
  });

  it("the action row leaves the thumb on a coarse pointer and the thumb stays square", () => {
    render(<ResultCards items={[item(1)]} reduced onOpen={() => {}} onPlace={() => {}} />);
    const actions = screen.getByTestId("agent-result-open").parentElement!;
    expect(actions.className).toContain("pointer-coarse:static");
    expect(actions.className).toContain("pointer-coarse:opacity-100");
    expect(screen.getByTestId("agent-result-thumb").className).toContain("pointer-coarse:aspect-square");
    expect(screen.getByTestId("agent-result-card").className).toContain("pointer-coarse:aspect-auto");
  });
});

describe("ItemGrid placeholder (BLOCK 2)", () => {
  it("uses the cards' columns on a narrow touch grid and keeps room for the Place all row", async () => {
    const { ItemGridCards } = await import("@/genui/lib/chat/library");
    coarse();
    width(336);
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    render(<ItemGridCards itemIds={["a", "b", "c", "d"]} />);
    const loading = screen.getByTestId("genui-item-grid-loading");
    expect(loading.className).toMatch(/\bgrid-cols-2\b/);
    expect(loading.querySelectorAll(".aspect-square")).toHaveLength(4);
    expect(loading.querySelector(".col-span-full")).toBeTruthy();
  });
});
