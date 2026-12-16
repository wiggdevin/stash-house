import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Board, ItemsPage, Save } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { StrictMode, type AnchorHTMLAttributes } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summaryFromItem } from "@/canvas/summary";
import { LibraryGrid } from "@/library/LibraryGrid";
import { BoardTile } from "@/library/BoardTile";
import { api } from "@/library/api-client";
import { selection } from "@/library/stores";
import { hideToast, Toaster } from "@/library/Toast";

const { refresh, push } = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push }), useSearchParams: () => new URLSearchParams(location.search) }));
vi.mock("next/link", () => ({
  default: ({ scroll: _, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { scroll?: boolean }) => <a {...props} />,
}));
vi.mock("@/kinds/registry", () => ({ KIND_RENDERERS: { image: { Card: () => null } } }));
vi.mock("@/favorites/FavoriteButton", () => ({ FavoriteButton: () => null }));
vi.mock("@/library/PlaceOnCanvas", () => ({ PlaceOnCanvasButton: () => null }));
vi.mock("@/agent-ui/RemixPopover", () => ({ RemixPopover: () => <button>Remix</button> }));

function board(id: string, title: string, itemCount: number, origin: Board["origin"] = "user"): Board {
  return { id, title, itemCount, origin, slug: id, description: null, cover: null, parentId: null,
    isPrivate: false, createdAt: null, updatedAt: null };
}
const source = board("b_source", "Studio picks", 32);
const other = board("b_other", "Art direction", 31);
function entry(n: number, itemId = `item-${n}`, part: string | null = null): Save {
  return { id: `save-${n}`, itemId, part, boardId: source.id, order: `a${n}`, note: null, savedAt: "2026-12-10" };
}
const rows = Array.from({ length: 32 }, (_, i) => entry(i));
const scope = { boardId: source.id, saveIds: rows.map((s) => s.id) };
const impact = { eligible: 31, skipped: 1, boards: [
  { id: source.id, title: source.title, count: 31 }, { id: other.id, title: other.title, count: 30 },
], confirmation: "first" };
const fail = (error: string, status = 409) => Response.json({ error }, { status });
const post = vi.fn<() => Response | Promise<Response>>();
const requests: unknown[] = [];
let saves: Save[];
let client: QueryClient;
let page: ItemsPage;

beforeEach(() => {
  saves = rows;
  requests.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/saves/batch" && init?.method === "POST") {
      requests.push(JSON.parse(String(init.body)));
      return post();
    }
    if (url === `/api/saves?boardId=${source.id}`) return Response.json({ saves });
    if (url.startsWith("/api/items?")) return Response.json(page);
    if (url.startsWith("/api/saves?itemIds=")) return Response.json({ saved: [] });
    if (url === "/api/boards") return Response.json({ boards: [source, other, board("lib", "Library", 2, "library"), board("made", "Made", 0)] });
    throw new Error(`Unexpected request ${url}`);
  }));
});

afterEach(() => {
  cleanup();
  client.clear();
  hideToast();
  post.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function grid(board = source, loaded = saves) {
  const items = [...new Set(loaded.map((s) => s.itemId))].map((id) => ({
    ...summaryFromItem(FIXTURES.image), id, title: `Image ${id}`, origin: id === "item-31" ? "library" as const : "user" as const,
  }));
  page = { items, pageInfo: { nextCursor: null, total: items.length } };
  return (
    <QueryClientProvider client={client}>
      <LibraryGrid query={{ board: board.id }} writableBoard={board.origin === "user" ? board : undefined} initial={page} />
      <Toaster />
    </QueryClientProvider>
  );
}

it("links a swatch without losing the current search", () => {
  const original = location.href;
  try {
    history.replaceState(null, "", "/search?q=typography");
    render(grid());
    fireEvent.click(screen.getByTestId("grid-color"));
    fireEvent.click(screen.getByTestId("grid-color-orange"));
    expect(push).toHaveBeenCalledWith("/search?q=typography&colors=F76B15", { scroll: false });
  } finally {
    history.replaceState(null, "", original);
  }
});

const button = (name: string) => screen.getByRole("button", { name });
const dialog = () => within(screen.getByRole("dialog"));
const bar = () => within(screen.getByTestId("selection-bar"));
const clickAction = (name: string) => fireEvent.click(bar().getByRole("button", { name }));
const confirm = (name: string) => fireEvent.click(dialog().getByRole("button", { name }));
async function selectAll(count = 32) {
  fireEvent.click(button("Select"));
  fireEvent.click(await screen.findByRole("button", { name: `Select all ${count}` }));
  expect(bar().getByText(`${count} selected`)).toBeTruthy();
}

it("shows the placeholder when a board cover failed before hydration", () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  const tile = render(<BoardTile board={{ ...source, coverUrl: "/missing.png" }} />);
  expect(tile.container.querySelector("img")).toBeNull();
});

it("a failed board cover leaves the placeholder and a new cover can load", () => {
  const tile = render(<BoardTile board={{ ...source, coverUrl: "/missing.png" }} />);
  fireEvent.error(tile.container.querySelector("img")!);
  expect(tile.container.querySelector("img")).toBeNull();
  tile.rerender(<BoardTile board={{ ...source, coverUrl: "/new.png" }} />);
  expect(tile.container.querySelector("img")?.getAttribute("src")).toBe("/new.png");
});

it.each([0, 1, 2])("labels a board and its grid with the right noun for %i", (count) => {
  const board = { ...source, itemCount: count, coverUrl: null };
  render(<><BoardTile board={board} />{grid(board, rows.slice(0, count))}</>);
  const label = count === 1 ? "1 item" : `${count} items`;
  expect(screen.getByRole("link", { name: `${source.title}, ${label}` })).toBeTruthy();
  expect(screen.getByTestId("grid-count").textContent).toBe(label);
});

it.each(["Move", "Copy"])("%s sends 32 exact save IDs once, including the library original, and reports 31 existing matches", async (action) => {
  post.mockReturnValueOnce(Response.json({ changed: action === "Move" ? 32 : 1, existing: 31 }));
  render(grid());
  await selectAll();
  expect(bar().getByTestId("selection-ask")).toBeTruthy();
  expect(bar().getByRole("button", { name: "Save 32 items" })).toBeTruthy();
  clickAction(action);
  const destination = await dialog().findByRole("button", { name: other.title });
  expect(dialog().getAllByRole("button").map((b) => b.textContent)).toEqual([other.title, "Cancel"]);
  fireEvent.click(destination);
  expect((await screen.findByTestId("toast")).textContent).toContain("31 already there");
  expect(requests).toEqual([{ action: action.toLowerCase(), ...scope, destinationId: other.id }]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(selection.get().active).toBe(false);
});

it("keeps the selection after a refused Move, with no fallback writes", async () => {
  post.mockReturnValueOnce(fail("Destination is read-only", 403));
  render(grid());
  await selectAll();
  clickAction("Move");
  fireEvent.click(await dialog().findByRole("button", { name: other.title }));
  expect((await dialog().findByRole("alert")).textContent).toMatch(/read-only/);
  confirm("Cancel");
  expect(selection.get().ids).toHaveLength(32);
  expect(requests).toEqual([{ action: "move", ...scope, destinationId: other.id }]);
  expect(refresh).not.toHaveBeenCalled();
});

it("can pick another destination after a refusal without losing the selection", async () => {
  const third = board("b_third", "Layouts", 0);
  vi.spyOn(api, "boards").mockResolvedValue([source, other, third]);
  post.mockReturnValueOnce(fail("Board unavailable", 403)).mockReturnValueOnce(Response.json({ changed: 32, existing: 0 }));
  render(grid());
  await selectAll();
  clickAction("Move");
  fireEvent.click(await dialog().findByRole("button", { name: other.title }));
  await dialog().findByRole("alert");
  expect(dialog().getByRole("button", { name: third.title })).toHaveProperty("disabled", false);
  confirm(third.title);
  await screen.findByTestId("toast");
  expect(requests).toEqual([other, third].map((b) => ({ action: "move", ...scope, destinationId: b.id })));
});

it("retries loading the destinations without starting over", async () => {
  vi.spyOn(api, "boards").mockRejectedValueOnce(new Error("offline")).mockResolvedValue([source, other]);
  render(grid());
  await selectAll();
  clickAction("Copy");
  await dialog().findByRole("alert");
  confirm("Try again");
  await dialog().findByRole("button", { name: other.title });
  expect(selection.get().ids).toHaveLength(32);
  expect(requests).toEqual([]);
});

it("removes all 32 from the source only after confirmation and blocks repeated writes and Escape in flight", async () => {
  let finish!: (result: Response) => void;
  post.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
  render(grid());
  await selectAll();
  clickAction("Remove");
  expect(dialog().getByText(/every other board/)).toBeTruthy();
  expect(requests).toEqual([]);
  confirm("Remove");
  confirm("Remove");
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(dialog().getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
  confirm("Remove");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  await act(async () => finish(Response.json({ changed: 32, existing: 0 })));
  await screen.findByTestId("toast");
  expect(requests).toEqual([{ action: "remove", ...scope }]);
});

it("offers each entry separately in the tile Save dialog and removes just the chosen part", async () => {
  saves = [entry(1), entry(9, "item-1", "palette")];
  post.mockReturnValueOnce(Response.json({ changed: 1, existing: 0 }));
  render(grid());
  fireEvent.click(screen.getByTestId("save-button"));
  const part = await dialog().findByRole("button", { name: "Remove palette from Studio picks" });
  expect(dialog().getByRole("button", { name: "Remove whole item from Studio picks" })).toBeTruthy();
  fireEvent.click(part);
  expect(dialog().getByText(/Only the saved part/)).toBeTruthy();
  confirm("Remove");
  await screen.findByTestId("toast");
  expect(requests).toEqual([{ action: "remove", boardId: source.id, saveIds: ["save-9"] }]);
});

it("Space opens the shared tile chooser. A part alone cannot authorize whole-item deletion", async () => {
  saves = [entry(1), entry(9, "item-1", "palette")];
  post.mockReturnValueOnce(Response.json({ eligible: 0, skipped: 1, boards: [], confirmation: "skip" }));
  render(grid());
  fireEvent.keyDown(document, { key: "m" });
  await screen.findByRole("button", { name: "Select all 2" });
  const tile = screen.getByTestId("grid-tile-link");
  tile.focus();
  fireEvent.keyDown(tile, { key: " " });
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  fireEvent.keyDown(document, { key: "m" });
  fireEvent.click(dialog().getByLabelText("palette"));
  confirm("Apply selection");
  expect(document.activeElement).toBe(tile);
  expect(selection.get().ids).toEqual(["item-1"]);
  expect(tile.getAttribute("aria-pressed")).toBe("mixed");
  expect(tile.getAttribute("aria-label")).toContain("1 of 2 saves selected");
  expect(bar().getByRole("button", { name: "Save whole item" })).toBeTruthy();
  clickAction("Delete everywhere");
  await dialog().findByText(/1 skipped/);
  expect(dialog().getByRole("button", { name: "Delete everywhere" })).toHaveProperty("disabled", true);
  expect(requests).toEqual([{ action: "previewDelete", boardId: source.id, saveIds: ["save-9"] }]);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(bar().getByText("1 selected")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByTestId("selection-bar")).toBeNull();
});

it("shows every board and skipped originals, discards stale impact, and requires confirmation again", async () => {
  post.mockReturnValueOnce(Response.json(impact)).mockReturnValueOnce(fail("Impact changed"))
    .mockReturnValueOnce(Response.json({ ...impact, boards: [...impact.boards, { id: "third", title: "Archive", count: 2 }], confirmation: "updated" }))
    .mockReturnValueOnce(Response.json({ deleted: 31, removedSaves: 63 }));
  render(grid());
  await selectAll();
  clickAction("Delete everywhere");
  await dialog().findByText("Delete 31 items everywhere?");
  expect(dialog().getByText("Studio picks").parentElement?.textContent).toContain("31 saves");
  expect(dialog().getByText("Art direction").parentElement?.textContent).toContain("30 saves");
  expect(dialog().getByText(/1 skipped. Library originals/)).toBeTruthy();
  expect(requests).toEqual([{ action: "previewDelete", ...scope }]);
  confirm("Delete everywhere");
  await dialog().findByText("Impact changed");
  expect(dialog().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
  confirm("Refresh preview");
  await dialog().findByText("Archive");
  expect(requests).toHaveLength(3);
  confirm("Delete everywhere");
  expect((await screen.findByTestId("toast")).textContent).toMatch(/Deleted 31 items and removed 63 saves/);
  expect(requests).toEqual([
    { action: "previewDelete", ...scope }, { action: "delete", ...scope, confirmation: "first" },
    { action: "previewDelete", ...scope }, { action: "delete", ...scope, confirmation: "updated" },
  ]);
});

it("never offers a write when the preview response is malformed", async () => {
  post.mockReturnValueOnce(Response.json({ ...impact, confirmation: "" }));
  render(grid());
  await selectAll();
  clickAction("Delete everywhere");
  await dialog().findByRole("alert");
  expect(dialog().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
  confirm("Refresh board");
  await waitFor(() => expect(selection.get().ids).toEqual([]));
  expect(requests).toHaveLength(1);
});

it("labels incomplete results as loaded, clears selection on a board switch and leaves library grids alone", async () => {
  const view = render(grid(source, rows.slice(0, 3)));
  fireEvent.click(button("Select"));
  fireEvent.click(await screen.findByRole("button", { name: "Select loaded 3" }));
  expect(selection.get().ids).toHaveLength(3);
  view.rerender(grid(other));
  expect(selection.get()).toEqual({ active: false, ids: [] });
  expect(screen.queryByTestId("selection-bar")).toBeNull();
  view.rerender(grid(board("made", "Made", 2, "library")));
  expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  fireEvent.keyDown(document, { key: "m" });
  fireEvent.click(screen.getAllByTestId("grid-tile-link")[0]!);
  expect(bar().queryByRole("button", { name: "Remove" })).toBeNull();
  expect(bar().getByTestId("save-button")).toBeTruthy();
});

it("never silently truncates more than 500 entries", async () => {
  saves = Array.from({ length: 501 }, (_, i) => entry(i, "shared", `assets[${i}]`));
  render(grid());
  await selectAll(501);
  expect(bar().getByRole("alert").textContent).toMatch(/500/);
  for (const name of ["Move", "Copy", "Remove", "Delete everywhere"]) {
    expect(bar().getByRole("button", { name })).toHaveProperty("disabled", true);
  }
  expect(requests).toEqual([]);
});

it("sends one preview even when React replays mount effects, and never deletes without a second click", async () => {
  post.mockImplementation(() => Response.json(impact));
  render(<StrictMode>{grid()}</StrictMode>);
  await selectAll();
  clickAction("Delete everywhere");
  await dialog().findByText("Delete 31 items everywhere?");
  confirm("Cancel");
  expect(requests).toEqual([{ action: "previewDelete", ...scope }]);
});

it("rejects an inconsistent preview that would delete an item selected only by part", async () => {
  saves = [entry(1, "shared", "palette")];
  post.mockReturnValueOnce(Response.json({
    eligible: 1, skipped: 0, confirmation: "wrong", boards: [{ id: source.id, title: source.title, count: 1 }],
  }));
  render(grid());
  await selectAll(1);
  clickAction("Delete everywhere");
  await dialog().findByRole("alert");
  expect(dialog().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
});

it("recovers a stale save without silently switching the selected ID to a replacement", async () => {
  saves = [entry(1)];
  post.mockReturnValueOnce(fail("Save no longer on this board", 404));
  render(grid());
  await selectAll(1);
  clickAction("Remove");
  saves = [entry(2, "item-1")];
  confirm("Remove");
  await dialog().findByText("Save no longer on this board");
  confirm("Refresh board");
  await screen.findByRole("button", { name: "Select all 1" });
  expect(selection.get().ids).toEqual([]);
  expect(requests).toEqual([{ action: "remove", boardId: source.id, saveIds: ["save-1"] }]);
  fireEvent.click(screen.getByTestId("grid-tile-link"));
  expect(selection.get().saves?.map((s) => s.id)).toEqual(["save-2"]);
});

it("lets Escape cancel a pending preview and ignores its response after reopening", async () => {
  let finish!: (result: Response) => void;
  post.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }))
    .mockReturnValueOnce(Response.json({ ...impact, confirmation: "new" }))
    .mockReturnValueOnce(Response.json({ deleted: 31, removedSaves: 61 }));
  render(grid());
  await selectAll();
  clickAction("Delete everywhere");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  clickAction("Delete everywhere");
  await dialog().findByText("Delete 31 items everywhere?");
  await act(async () => finish(Response.json(impact)));
  confirm("Delete everywhere");
  await screen.findByTestId("toast");
  expect(requests.at(-1)).toEqual({ action: "delete", ...scope, confirmation: "new" });
});

it("keeps a late preview on the old board and never enables its confirmation on the next board", async () => {
  let finish!: (result: Response) => void;
  post.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
  const view = render(grid());
  await selectAll();
  clickAction("Delete everywhere");
  expect(dialog().getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", false);
  expect(dialog().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
  view.rerender(grid(other));
  await act(async () => finish(Response.json(impact)));
  expect(selection.get().active).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests).toEqual([{ action: "previewDelete", ...scope }]);
});

it("refuses mixed-board save IDs and can reload the source after a bad response", async () => {
  saves = [entry(1), { ...entry(2), boardId: other.id }];
  render(grid());
  fireEvent.click(button("Select"));
  await bar().findByText("Could not load saves.");
  expect(screen.queryByRole("button", { name: "Select all 2" })).toBeNull();
  saves = [entry(1), entry(2)];
  clickAction("Refresh board");
  fireEvent.click(await screen.findByRole("button", { name: "Select all 2" }));
  expect(bar().getByText("2 selected")).toBeTruthy();
  expect(requests).toEqual([]);
});
