import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SearchFilters } from "@/app/(library)/(browse)/search/SearchFilters";
import { SearchTypeRow } from "@/library/pills/ReferenceTypeChips";
import { LibraryGrid } from "@/library/LibraryGrid";
import { PillRow } from "@/library/pills/PillRow";
import { api } from "@/library/api-client";
import { clearSelection, selection } from "@/library/stores";
import { Tray } from "@/library/Tray";
import { makeBoard, qc, wrap } from "./_ui";

const state = vi.hoisted(() => ({ viewer: "a", reduced: false, push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.push }), useSearchParams: () => new URLSearchParams(location.search) }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, ...props }: Record<string, unknown>) => <a {...props} /> }));
vi.mock("@/agent-ui/capabilities", () => ({ useAgentCapabilities: () => ({ authorityKey: state.viewer }) }));
vi.mock("motion/react", async importOriginal => ({ ...await importOriginal<typeof import("motion/react")>(), useReducedMotion: () => state.reduced }));

const initial = { items: [], pageInfo: { nextCursor: null, total: 0 } };
const filters = <PillRow active="all" initial={[{ id: "p1", slug: "all", label: "All saves", position: "a0", source: "builtin", filter: {}, hidden: false }]} />;
const tray = () => wrap(<LibraryGrid filters={filters} query={{}} initial={initial} />, qc(60000));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });

beforeEach(() => {
  state.viewer = "a";
  state.reduced = false;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ total: 2, kinds: [], types: [], sources: [], boards: [], colors: [], made: 0, favorites: 0 })));
});
afterEach(() => {
  cleanup();
  clearSelection();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, "", "/");
  state.push.mockReset();
});

it("morphs the same panel between filters, colour and view, and closes on the active mode", async () => {
  render(tray());
  const panel = document.getElementById(button("Filters").getAttribute("aria-controls")!);
  expect(panel?.contains(screen.getByTestId("pill-row"))).toBe(true);
  click("Colour");
  expect(panel?.contains(screen.getByTestId("grid-color-menu"))).toBe(true);
  expect(screen.getByTestId("grid-filters-menu").hasAttribute("inert")).toBe(true);
  await waitFor(() => expect(screen.queryByTestId("pill-row")).toBeNull());
  click("View");
  expect(panel?.contains(screen.getByTestId("grid-select"))).toBe(true);
  click("View");
  expect(button("View").getAttribute("aria-pressed")).toBe("false");
  await waitFor(() => expect(screen.queryByTestId("grid-settings-menu")).toBeNull());
  click("Filters");
  expect(screen.getByTestId("pill-all").getAttribute("aria-current")).toBe("page");
});

it("offers all modes on the compact trigger, toggles the active line and restores focus", () => {
  state.reduced = true;
  render(tray());
  const trigger = screen.getByTestId("grid-modes");
  expect(trigger.classList.contains("ui-lg")).toBe(true);
  const menu = () => within(screen.getByRole("dialog", { name: "Grid modes" }));
  fireEvent.click(trigger);
  expect(menu().getAllByRole("button").map(b => b.textContent)).toEqual(["Filters", "Colour", "View"]);
  fireEvent.click(menu().getByText("View"));
  expect(document.activeElement).toBe(trigger);
  expect(screen.getByTestId("grid-settings-menu")).toBeTruthy();
  fireEvent.click(trigger);
  fireEvent.click(menu().getByText("View"));
  expect(screen.queryByTestId("grid-settings-menu")).toBeNull();
  fireEvent.click(trigger);
  fireEvent.keyDown(menu().getByText("Colour"), { key: "Escape" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
});

it("keeps one open height across all three modes", async () => {
  state.reduced = true;
  render(tray());
  const panel = document.getElementById(button("Filters").getAttribute("aria-controls")!)!;
  expect(panel.style.height).toBe("60px");
  for (const mode of ["Colour", "View", "Filters"]) {
    click(mode);
    await waitFor(() => expect(panel.style.height).toBe("60px"));
  }
});

it("remembers open and closed per viewer, with the same server snapshot and no hydration error", async () => {
  const tree = () => wrap(<Tray filters={filters} color={null} />);
  const html = renderToString(tree());
  expect(html).toContain('data-testid="pill-all"');
  render(tree());
  click("Filters");
  cleanup();
  expect(renderToString(tree())).toBe(html);
  const container = document.body.appendChild(document.createElement("div"));
  container.innerHTML = html;
  const recover = vi.fn();
  render(tree(), { hydrate: true, container, onRecoverableError: recover });
  expect(recover).not.toHaveBeenCalled();
  expect(button("Filters").getAttribute("aria-pressed")).toBe("false");
  cleanup();
  state.viewer = "b";
  render(tree());
  expect(screen.getByTestId("pill-row")).toBeTruthy();
  cleanup();
  state.viewer = "a";
  render(tree());
  expect(screen.queryByTestId("pill-row")).toBeNull();
  click("View");
  cleanup();
  render(tree());
  expect(button("Filters").getAttribute("aria-pressed")).toBe("true");
});

it("works with blocked storage and removes outgoing controls immediately for reduced motion", () => {
  state.reduced = true;
  for (const method of ["getItem", "setItem"] as const) vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("blocked"); });
  render(tray());
  click("Colour");
  expect(screen.queryByTestId("pill-row")).toBeNull();
  click("View");
  expect(screen.queryByTestId("grid-color-menu")).toBeNull();
  click("View");
  expect(screen.queryByTestId("grid-settings-menu")).toBeNull();
});

it("keeps a colour dot when closed and in other modes, and clears only colour parameters", () => {
  history.replaceState(null, "", "/search?q=ink&favorite=1&colors=E5484D#more");
  const view = render(tray());
  const dot = () => button("Colour").querySelector("span");
  expect(dot()?.style.backgroundColor).toBe("rgb(229, 72, 77)");
  click("Filters");
  expect(dot()).toBeTruthy();
  click("Colour");
  expect(button("Remove colour Red").textContent).toBe("Clear");
  fireEvent.click(screen.getByTestId("grid-color-clear"));
  expect(state.push).toHaveBeenCalledWith("/search?q=ink&favorite=1#more", { scroll: false });
  history.replaceState(null, "", "/search?q=ink&favorite=1#more");
  view.rerender(tray());
  expect(dot()).toBeNull();
  expect(button("Colour").getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(screen.getByLabelText(/Colour code/), { target: { value: "#abcdef" } });
  click("Find");
  expect(state.push).toHaveBeenLastCalledWith("/search?q=ink&favorite=1&nearColor=abcdef#more", { scroll: false });
});

it("leaves board selection controls available without offering Filters", () => {
  render(wrap(<LibraryGrid query={{ board: "one" }} writableBoard={{ id: "one", title: "Board" }} initial={initial} />, qc(60000)));
  const settings = screen.getByRole("group", { name: "Grid settings" });
  expect(within(settings).getAllByRole("button", { hidden: true })).toEqual([button("Colour"), button("View")]);
  click("Colour");
  expect(button("Select")).toBeTruthy();
  click("View");
  expect(screen.queryByTestId("grid-select")).toBeNull();
  expect(button("Select")).toBeTruthy();
});

it("keeps Select all disabled in the selection bar on an empty board", async () => {
  vi.spyOn(api, "saves").mockResolvedValue([]);
  render(wrap(<LibraryGrid query={{ board: "one" }} writableBoard={{ id: "one", title: "Board" }} initial={initial} />, qc(60000)));
  click("Select");
  const bar = screen.getByRole("group", { name: "Board selection" });
  const all = await screen.findByRole("button", { name: "Select all 0" });
  expect(bar.contains(all)).toBe(true);
  expect(all).toHaveProperty("disabled", true);
});

it("returns keyboard focus after Shift+F10 and Escape, and preserves the grid shortcuts", () => {
  render(tray());
  const pill = screen.getByTestId("pill-all");
  fireEvent.keyDown(pill, { key: "F10", shiftKey: true });
  expect(screen.getByTestId("pill-menu").closest(".ui-filters")).toBeNull();
  press("Escape");
  expect(document.activeElement).toBe(pill);
  press("g");
  expect(document.activeElement).toBe(button("View"));
  press("m");
  expect(selection.get().active).toBe(true);
  press("=");
  const fewer = localStorage.getItem("stash.grid.settings");
  press("-");
  expect(localStorage.getItem("stash.grid.settings")).not.toBe(fewer);
  press("Escape");
  expect(selection.get().active).toBe(false);
  act(() => screen.getByTestId("grid-fewer").focus());
  press("Escape");
  expect(document.activeElement).toBe(button("View"));
  expect(button("View").getAttribute("aria-pressed")).toBe("false");
});

it("keeps the default search filters compact in the scrolling row even with long board names", () => {
  const longBoard = makeBoard("blue", "A board with a very long name");
  const row = (board: string | null) => wrap(<SearchTypeRow query={{}}>
    <SearchFilters q="" boards={[longBoard]} filters={{ board, kind: null, favorite: false }} />
  </SearchTypeRow>);
  const { rerender } = render(row(null));
  const line = screen.getByRole("navigation", { name: "Search filters" });
  expect(line.classList.contains("overflow-x-auto")).toBe(true);
  expect(within(line).getByRole("button", { name: "Favourites" })).toBeTruthy();
  expect(within(line).getByDisplayValue("All boards").classList.contains("max-sm:w-25")).toBe(true);
  expect(within(line).getByDisplayValue("All kinds").classList.contains("max-sm:w-23")).toBe(true);
  rerender(row("blue"));
  expect(within(line).getByDisplayValue(longBoard.title).classList.contains("max-sm:w-25")).toBe(false);
});

it("puts search and reference filters in one line and keeps the query on board-scoped searches", () => {
  const query = { q: "sky", board: "blue", type: "photo" } as const;
  render(wrap(<LibraryGrid query={query} initial={initial} filters={
    <SearchTypeRow query={query}>
      <SearchFilters q="sky" boards={[]} filters={{ board: "blue", kind: null, favorite: false }} extra={{ type: "photo" }} />
    </SearchTypeRow>
  } />, qc(60000)));
  const line = screen.getByTestId("type-photo").closest(".ui-filters");
  expect(line).toBeTruthy();
  for (const part of ["kind", "favorite", "board", "clear"]) expect(line?.contains(screen.getByTestId("search-filter-" + part))).toBe(true);
  fireEvent.click(screen.getByTestId("search-filter-favorite"));
  expect(state.push).toHaveBeenCalledWith("/search?q=sky&favorite=1&board=blue&type=photo", { scroll: false });
  expect(button("Filters").getAttribute("aria-pressed")).toBe("true");
});
