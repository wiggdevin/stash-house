import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ItemGridCards, itemsLabel } from "@/genui/lib/chat/library";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// design/2y WARN 9: while the items load, one placeholder tile per item holds the grid's height.
describe("ItemGridCards loading", () => {
  it("shows one placeholder tile per distinct item", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<ItemGridCards itemIds={["a", "b", "c", "a"]} />);
    const grid = screen.getByTestId("genui-item-grid-loading");
    expect(grid.querySelectorAll("[aria-hidden].aspect-square")).toHaveLength(3);
    expect(screen.getByRole("status").textContent).toContain("Loading items");
  });
});

// design/2y WARN 10: the ItemGrid label counts its items.
describe("itemsLabel", () => {
  it("pluralises", () => {
    expect(itemsLabel(1)).toBe("1 item");
    expect(itemsLabel(0)).toBe("0 items");
    expect(itemsLabel(4)).toBe("4 items");
  });
});
