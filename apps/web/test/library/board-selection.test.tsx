import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Board, ItemsPage, Save } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { summaryFromItem } from "@/canvas/summary";
import { LibraryGrid } from "@/library/LibraryGrid";
import { BoardTile } from "@/library/BoardTile";
import { api } from "@/library/api-client";
import { selection } from "@/library/stores";
import { hideToast, Toaster } from "@/library/Toast";
import { makeBoard, qc, wrap } from "./_ui";

const send = vi.hoisted(() => vi.fn());
vi.mock("@/canvas", () => ({ batchCanvasPicks: send }));
const { refresh, push } = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push }), useSearchParams: () => new URLSearchParams(location.search) }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, ...p }: Record<string, unknown>) => <a {...p} /> }));
vi.mock("@/kinds/registry", () => ({ KIND_RENDERERS: { image: { Card: () => null } } }));
vi.mock("@/favorites/FavoriteButton", () => ({ FavoriteButton: () => null }));
vi.mock("@/library/PlaceOnCanvas", () => ({ PlaceOnCanvasButton: () => null }));

const source = makeBoard("b_source", "Studio picks", { itemCount: 32 });
const other = makeBoard("b_other", "Art direction", { itemCount: 31 });
const entry = (n: number, itemId = `item-${n}`, part: string | null = null): Save => ({ id: `save-${n}`, itemId, part, boardId: source.id, order: `a${n}`, note: null, savedAt: "2026-12-10" });
const rows = Array.from({ length: 32 }, (_, i) => entry(i));
const scope = { boardId: source.id, saveIds: rows.map((s) => s.id) };
const impact = { eligible: 31, skipped: 1, boards: [{ id: source.id, title: source.title, count: 31 }, { id: other.id, title: other.title, count: 30 }], confirmation: "first" };
const fail = (error: string, status = 409) => Response.json({ error }, { status });
const post = vi.fn<() => Response | Promise<Response>>();
const requests: unknown[] = [];
let saves: Save[], client: ReturnType<typeof qc>, page: ItemsPage;

beforeEach(() => {
  send.mockReset(); saves = rows; requests.length = 0; client = qc(60_000);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/saves/batch" && init?.method === "POST") { requests.push(JSON.parse(String(init.body))); return post(); }
    if (url === `/api/saves?boardId=${source.id}`) return Response.json({ saves });
    if (url.startsWith("/api/items?")) return Response.json(page);
    if (url.startsWith("/api/saves?itemIds=")) return Response.json({ saved: [] });
    if (url === "/api/canvases") return Response.json({ canvases: [{ id: "existing", title: "Layouts" }] });
    if (url === "/api/boards") return Response.json({ boards: [source, other, makeBoard("lib", "Library", { itemCount: 2, origin: "library" }), makeBoard("made", "Made")] });
    throw new Error(`Unexpected request ${url}`);
  }));
});
afterEach(() => { cleanup(); client.clear(); hideToast(); post.mockReset(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

function grid(board: Board = source, loaded = saves) {
  const items = [...new Set(loaded.map((s) => s.itemId))].map((id) => ({ ...summaryFromItem(FIXTURES.image), id, title: `Image ${id}`, origin: id === "item-31" ? "library" as const : "user" as const }));
  page = { items, pageInfo: { nextCursor: null, total: items.length } };
  return wrap(<><LibraryGrid query={{ board: board.id }} writableBoard={board.origin === "user" ? board : undefined} initial={page} /><Toaster /></>, client);
}
const reset = () => { cleanup(); client.clear(); hideToast(); requests.length = 0; };
const btn = (name: string) => screen.getByRole("button", { name });
const dlg = () => within(screen.getByRole("dialog"));
const bar = () => within(screen.getByTestId("selection-bar"));
function openMore() {
  fireEvent.click(bar().getByRole("button", { name: "More" }));
  return within(screen.getByRole("dialog", { name: "Selection actions" }));
}
function clickAction(name: string) {
  fireEvent.click(bar().queryByRole("button", { name }) ?? openMore().getByRole("button", { name }));
}
const confirm = (name: string) => fireEvent.click(dlg().getByRole("button", { name }));
async function selectAll(count = 32) {
  fireEvent.click(btn("Select"));
  fireEvent.click(await screen.findByRole("button", { name: `Select all ${count}` }));
  expect(screen.getByTestId("selection-bar").textContent).toContain(`${count} selected`);
}

it.each([{ metaKey: true }, { ctrlKey: true }])("selects only loaded saves with %j+A and never toggles them off", async modifier => {
  saves = [entry(1), entry(2, "item-1", "palette"), entry(3), entry(4)];
  render(grid(source, saves.slice(0, 3)));
  const select = () => fireEvent.keyDown(document, { key: "a", ...modifier });
  expect(select()).toBe(true);
  fireEvent.click(btn("Select"));
  await screen.findByRole("button", { name: "Select loaded 3" });
  expect(select()).toBe(false);
  expect(selection.get().saves).toEqual(saves.slice(0, 3));
  expect(select()).toBe(false);
  expect(selection.get().ids).toEqual(["item-1", "item-3"]);
  openMore();
  expect(select()).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  fireEvent.click(btn("Clear all"));
  expect(select()).toBe(false);
  expect(selection.get().saves).toEqual(saves.slice(0, 3));
});

it("keeps native selection in text fields and dialogs and selects loaded library items only in select mode", () => {
  render(<>{grid(makeBoard("lib", "Library", { origin: "library" }), rows.slice(0, 2))}
    <input aria-label="Title" /><textarea aria-label="Note" /><div tabIndex={0} contentEditable data-testid="editable" />
    <dialog aria-label="Preview" /></>);
  const select = (target: HTMLElement | Document = document) => fireEvent.keyDown(target, { key: "a", ctrlKey: true });
  fireEvent.keyDown(document, { key: "m" });
  for (const field of [screen.getByLabelText("Title"), screen.getByLabelText("Note"), screen.getByTestId("editable")]) {
    field.focus();
    expect(select(field)).toBe(true);
    field.blur();
  }
  const preview = screen.getByLabelText("Preview") as HTMLDialogElement;
  preview.open = true;
  expect(select()).toBe(true);
  expect(selection.get().ids).toEqual([]);
  preview.open = false;
  expect(select()).toBe(false);
  expect(selection.get()).toEqual({ active: true, ids: ["item-0", "item-1"] });
  fireEvent.click(btn("Cancel"));
  expect(select()).toBe(true);
});

it("opens every board action from More, separates Delete everywhere last and returns focus", async () => {
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  saves = rows.slice(0, 2);
  post.mockReturnValueOnce(Response.json({ ...impact, eligible: 2, skipped: 0, boards: [{ ...impact.boards[0], count: 2 }] }));
  render(grid()); await selectAll(2);
  const more = bar().getByRole("button", { name: "More" });
  const menu = openMore(), actions = menu.getAllByRole("button");
  const panel = screen.getByRole("dialog", { name: "Selection actions" });
  expect(panel.parentElement).toBe(more.parentElement);
  expect(panel.parentElement?.classList.contains("sm:relative")).toBe(true);
  expect([...panel.classList]).toEqual(expect.arrayContaining(["right-0", "max-sm:left-1/2", "max-sm:-translate-x-1/2"]));
  expect(menu.getByRole("button", { name: "Save to… · 2 items" })).toBe(actions[0]);
  expect(actions.map(b => b.textContent)).toEqual(["Save to…", "Move", "Copy", "Remove", "Remix", "Setup", "Delete everywhere"]);
  expect(actions.at(-1)?.previousElementSibling).toBe(menu.getByRole("separator"));
  expect(actions.at(-1)?.classList.contains("text-destructive")).toBe(true);
  expect(document.activeElement).toBe(actions[0]);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(more);
  for (const [label, title, cancel] of [
    ["Save to…", /Save 2 items/, "Close"],
    ["Move", /Move 2 saves/, "Cancel"],
    ["Copy", /Copy 2 saves/, "Cancel"],
    ["Remove", /Remove 2 saves/, "Cancel"],
    ["Remix", /Remix prompt/, "Cancel"],
    ["Setup", /New board and canvas/, "Cancel"],
    ["Delete everywhere", /Delete/, "Cancel"],
  ] as const) {
    fireEvent.click(openMore().getByText(label));
    const dialog = await screen.findByRole("dialog", { name: title });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByRole("dialog")).toEqual([dialog]);
    expect(screen.getByTestId("selection-bar").contains(dialog)).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: cancel }));
    expect(document.activeElement, label).toBe(more);
  }
});

it("keeps Canvas enabled behind a batch dialog and only opens one dialog at a time", async () => {
  saves = rows.slice(0, 2);
  render(grid()); await selectAll(2);
  const canvas = bar().getByRole("button", { name: "Canvas" });
  expect([...canvas.classList]).toEqual(expect.arrayContaining(["max-sm:mx-1", "focus-visible:outline-black"]));
  const move = openMore().getByRole("button", { name: "Move" });
  fireEvent.click(move);
  const batch = await screen.findByRole("dialog", { name: /Move 2 saves/ });
  expect(canvas).toHaveProperty("disabled", false);
  expect(canvas.getAttribute("aria-disabled")).not.toBe("true");
  fireEvent.click(canvas);
  expect(screen.getAllByRole("dialog")).toEqual([batch]);
  confirm("Cancel");
  fireEvent.click(canvas);
  const add = await screen.findByRole("dialog", { name: "Add to canvas" });
  fireEvent.click(move);
  expect(screen.getAllByRole("dialog")).toEqual([add]);
  confirm("Cancel");
});

it("keeps the board Save dialog through refresh and returns to More after saving", async () => {
  saves = rows.slice(0, 2);
  const save = vi.spyOn(api, "save").mockResolvedValue([]);
  render(grid()); await selectAll(2);
  const more = bar().getByRole("button", { name: "More" });
  fireEvent.click(openMore().getByText("Save to…"));
  fireEvent.click(await screen.findByTestId(`save-to-${other.id}`));
  await screen.findByText("Saved.");
  expect(save).toHaveBeenCalledWith(other.id, ["item-0", "item-1"], null);
  await waitFor(() => expect(bar().getByRole("button", { name: "More" })).toBe(more));
  fireEvent.click(screen.getByTestId("save-dialog-close"));
  expect(document.activeElement).toBe(more);
});

it("keeps library Save short and omits More when both menu actions are unavailable", () => {
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "0");
  render(<AgentCapabilityProvider capabilities={{ agent: false, generation: false, authorityKey: null }}>
    {grid(makeBoard("lib", "Library", { origin: "library" }), rows.slice(0, 2))}
  </AgentCapabilityProvider>);
  fireEvent.keyDown(document, { key: "m" });
  expect(bar().getAllByRole("button")).toEqual([bar().getByRole("button", { name: "Cancel" })]);
  for (const tile of screen.getAllByTestId("grid-tile-link")) fireEvent.click(tile);
  const save = bar().getByRole("button", { name: "Save 2 items" });
  expect(save.textContent).toBe("Save");
  expect([...save.classList]).toEqual(expect.arrayContaining(["max-sm:mx-1", "focus-visible:outline-black"]));
  expect(bar().getAllByRole("button")).toEqual([bar().getByRole("button", { name: "Canvas" }), save, bar().getByTestId("selection-cancel")]);
});

it("toggles library tiles with Space and marks them with a check", () => {
  render(grid(makeBoard("lib", "Library", { origin: "library" }), rows.slice(0, 2)));
  const tile = screen.getAllByTestId("grid-tile-link")[0]!;
  expect([fireEvent.keyDown(tile, { key: " " }), tile.getAttribute("role")]).toEqual([true, null]);
  fireEvent.keyDown(document, { key: "m" });
  expect(fireEvent.keyDown(tile, { key: " " })).toBe(false);
  fireEvent.keyDown(tile, { key: " ", repeat: true });
  expect([tile.getAttribute("role"), tile.getAttribute("aria-pressed"), selection.get().ids]).toEqual(["button", "true", ["item-0"]]);
  const check = tile.parentElement!.querySelector(".lucide-check")!;
  expect([...check.parentElement!.classList]).toEqual(expect.arrayContaining(["bg-brand", "text-paper"]));
  fireEvent.keyDown(tile, { key: " " });
  expect([selection.get().ids, tile.parentElement!.querySelector(".lucide-check")]).toEqual([[], null]);
});

it("names the empty-grid reset after what it clears", () => {
  const empty = { items: [], pageInfo: { nextCursor: null, total: 0 } };
  const view = (query: object) => wrap(<LibraryGrid query={query} initial={empty} />, client);
  const { rerender } = render(view({ nearColor: "ff5500" }));
  fireEvent.click(btn("Show all"));
  expect(push).toHaveBeenCalledWith("/");
  rerender(view({ q: "zzz" }));
  expect(btn("Clear search")).toBeTruthy();
});

it("preserves search on color click, handles BoardTile failed covers, and pluralizes counts", () => {
  const orig = location.href;
  try {
    history.replaceState(null, "", "/search?q=typography");
    render(grid());
    fireEvent.click(screen.getByTestId("grid-color"));
    fireEvent.click(screen.getByTestId("grid-color-orange"));
    expect(push).toHaveBeenCalledWith("/search?q=typography&colors=F76B15", { scroll: false });
  } finally { history.replaceState(null, "", orig); }

  cleanup();
  const completeSpy = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  expect(render(<BoardTile board={{ ...source, coverUrl: "/missing.png" }} />).container.querySelector("img")).toBeNull();
  completeSpy.mockRestore(); cleanup();
  const tile = render(<BoardTile board={{ ...source, coverUrl: "/missing.png" }} />);
  fireEvent.error(tile.container.querySelector("img")!);
  expect(tile.container.querySelector("img")).toBeNull();
  tile.rerender(<BoardTile board={{ ...source, coverUrl: "/new.png" }} />);
  expect(tile.container.querySelector("img")?.getAttribute("src")).toBe("/new.png");

  for (const count of [0, 1, 2]) {
    reset();
    const b = { ...source, itemCount: count, coverUrl: null }, label = count === 1 ? "1 item" : `${count} items`;
    render(<><BoardTile board={b} />{grid(b, rows.slice(0, count))}</>);
    expect([!!screen.getByRole("link", { name: `${source.title}, ${label}` }), screen.getByTestId("grid-count").textContent]).toEqual([true, label]);
  }
});

it.each(["Move", "Copy"])("%s sends 32 exact save IDs once and reports existing matches", async (action) => {
  post.mockReturnValueOnce(Response.json({ changed: action === "Move" ? 32 : 1, existing: 31 }));
  render(grid()); await selectAll();
  expect([!!bar().getByTestId("selection-ask"), !!openMore().getByRole("button", { name: "Save to… · 32 items" })]).toEqual([true, true]);
  clickAction(action);
  const dest = await dlg().findByRole("button", { name: other.title });
  expect(dlg().getAllByRole("button").map((b) => b.textContent)).toEqual([other.title, "Cancel"]);
  fireEvent.click(dest);
  expect((await screen.findByTestId("toast")).textContent).toContain("31 already there");
  expect([requests, refresh.mock.calls.length, selection.get().active]).toEqual([[{ action: action.toLowerCase(), ...scope, destinationId: other.id }], 1, false]);
});

it("keeps selection on refused Move, allows picking another destination, and retries board load failures", async () => {
  const third = makeBoard("b_third", "Layouts");
  const boardsSpy = vi.spyOn(api, "boards").mockResolvedValue([source, other, third]);
  post.mockReturnValueOnce(fail("Destination is read-only", 403)).mockReturnValueOnce(fail("Board unavailable", 403)).mockReturnValueOnce(Response.json({ changed: 32, existing: 0 }));
  render(grid()); await selectAll();
  clickAction("Move");
  fireEvent.click(await dlg().findByRole("button", { name: other.title }));
  expect((await dlg().findByRole("alert")).textContent).toMatch(/read-only/);
  confirm("Cancel");
  expect([selection.get().ids.length, refresh.mock.calls.length]).toEqual([32, 0]);

  clickAction("Move");
  fireEvent.click(await dlg().findByRole("button", { name: other.title }));
  await dlg().findByRole("alert");
  expect(dlg().getByRole("button", { name: third.title })).toHaveProperty("disabled", false);
  confirm(third.title);
  await screen.findByTestId("toast");
  expect(requests).toEqual([other, other, third].map((b) => ({ action: "move", ...scope, destinationId: b.id })));

  reset(); boardsSpy.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([source, other]); render(grid()); await selectAll();
  clickAction("Copy"); await dlg().findByRole("alert");
  confirm("Try again"); await dlg().findByRole("button", { name: other.title });
  expect([selection.get().ids.length, requests]).toEqual([32, []]);
});

it("blocks double remove & Escape in flight, and removes single part saves from the tile Save dialog", async () => {
  let finish!: (r: Response) => void;
  post.mockReturnValueOnce(new Promise<Response>((r) => { finish = r; })).mockReturnValueOnce(Response.json({ changed: 1, existing: 0 }));
  render(grid()); await selectAll(); clickAction("Remove");
  expect(dlg().getByText(/every other board/)).toBeTruthy();
  confirm("Remove"); confirm("Remove");
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(dlg().getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
  confirm("Remove"); fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  await act(async () => finish(Response.json({ changed: 32, existing: 0 })));
  await screen.findByTestId("toast");
  expect(requests).toEqual([{ action: "remove", ...scope }]);

  reset(); saves = [entry(1), entry(9, "item-1", "palette")]; render(grid());
  fireEvent.click(screen.getByTestId("save-button"));
  const part = await dlg().findByRole("button", { name: "Remove palette from Studio picks" });
  expect(dlg().getByRole("button", { name: "Remove whole item from Studio picks" })).toBeTruthy();
  fireEvent.click(part); expect(dlg().getByText(/Only the saved part/)).toBeTruthy();
  confirm("Remove"); await screen.findByTestId("toast");
  expect(requests).toEqual([{ action: "remove", boardId: source.id, saveIds: ["save-9"] }]);
});

it("opens the remove confirmation above the tile's action panel", async () => {
  const level = (el: Element) => Number(/(?:^|\s)z-\[?(\d+)/.exec(el.className)?.[1]);
  saves = [entry(1)];
  render(grid());
  fireEvent.click(btn("Actions for Image item-1"));
  const panel = screen.getByRole("dialog", { name: "Image item-1" });
  fireEvent.click(within(panel).getByTestId("save-button"));
  fireEvent.click(await screen.findByRole("button", { name: "Remove from Studio picks" }));
  const ask = screen.getByRole("dialog", { name: /^Remove 1 save/ });
  expect(level(ask.parentElement!)).toBeGreaterThan(level(panel.parentElement!));
  expect(ask.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: /^Remove 1 save/ })).toBeNull();
  expect(screen.getByRole("dialog", { name: "Image item-1" })).toBeTruthy();
});

it("uses Space chooser for part saves and refuses whole-item delete on part-only or inconsistent previews", async () => {
  saves = [entry(1), entry(9, "item-1", "palette")];
  post.mockReturnValueOnce(Response.json({ eligible: 0, skipped: 1, boards: [], confirmation: "skip" }))
    .mockReturnValueOnce(Response.json({ eligible: 1, skipped: 0, confirmation: "wrong", boards: [{ id: source.id, title: source.title, count: 1 }] }));
  render(grid());
  fireEvent.keyDown(document, { key: "m" });
  await screen.findByRole("button", { name: "Select all 2" });
  const tile = screen.getByTestId("grid-tile-link"); tile.focus();
  fireEvent.keyDown(tile, { key: " " });
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  fireEvent.keyDown(document, { key: "m" });
  fireEvent.click(dlg().getByLabelText("palette"));
  confirm("Apply selection");
  expect([document.activeElement, selection.get().ids, tile.getAttribute("aria-pressed")]).toEqual([tile, ["item-1"], "mixed"]);
  expect(tile.getAttribute("aria-label")).toContain("1 of 2 saves selected");
  expect(openMore().getByRole("button", { name: "Save to… · 1 whole item" })).toBeTruthy();
  clickAction("Delete everywhere");
  await dlg().findByText(/1 skipped/);
  expect(dlg().getByRole("button", { name: "Delete everywhere" })).toHaveProperty("disabled", true);
  expect(requests).toEqual([{ action: "previewDelete", boardId: source.id, saveIds: ["save-9"] }]);
  fireEvent.keyDown(document, { key: "Escape" }); expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" }); expect(screen.queryByTestId("selection-bar")).toBeNull();

  reset(); saves = [entry(1, "shared", "palette")]; render(grid()); await selectAll(1);
  clickAction("Delete everywhere"); await dlg().findByRole("alert");
  expect(dlg().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
});

it("handles delete impact preview, stale confirmation refresh, malformed preview, and StrictMode single preview", async () => {
  post.mockReturnValueOnce(Response.json(impact)).mockReturnValueOnce(fail("Impact changed"))
    .mockReturnValueOnce(Response.json({ ...impact, boards: [...impact.boards, { id: "third", title: "Archive", count: 2 }], confirmation: "updated" }))
    .mockReturnValueOnce(Response.json({ deleted: 31, removedSaves: 63 }))
    .mockReturnValueOnce(Response.json({ ...impact, confirmation: "" }))
    .mockImplementation(() => Response.json(impact));
  render(grid()); await selectAll(); clickAction("Delete everywhere");
  await dlg().findByText("Delete 31 items everywhere?");
  expect([dlg().getByText("Studio picks").parentElement?.textContent, dlg().getByText("Art direction").parentElement?.textContent]).toEqual([expect.stringContaining("31 saves"), expect.stringContaining("30 saves")]);
  expect(dlg().getByText(/1 skipped. Library originals/)).toBeTruthy();
  confirm("Delete everywhere"); await dlg().findByText("Impact changed");
  expect(dlg().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
  confirm("Refresh preview"); await dlg().findByText("Archive");
  confirm("Delete everywhere");
  expect((await screen.findByTestId("toast")).textContent).toMatch(/Deleted 31 items and removed 63 saves/);
  expect(requests).toEqual([
    { action: "previewDelete", ...scope }, { action: "delete", ...scope, confirmation: "first" },
    { action: "previewDelete", ...scope }, { action: "delete", ...scope, confirmation: "updated" },
  ]);

  reset(); render(grid()); await selectAll(); clickAction("Delete everywhere");
  await dlg().findByRole("alert"); expect(dlg().queryByRole("button", { name: "Delete everywhere" })).toBeNull();
  confirm("Refresh board"); await waitFor(() => expect(selection.get().ids).toEqual([]));
  expect(requests).toHaveLength(1);

  reset(); render(<StrictMode>{grid()}</StrictMode>); await selectAll();
  clickAction("Delete everywhere"); await dlg().findByText("Delete 31 items everywhere?"); confirm("Cancel");
  expect(requests).toEqual([{ action: "previewDelete", ...scope }]);
});

it("enforces 500-entry cap, clears on board switch, recovers stale saves, cancels late previews, and rejects mixed boards", async () => {
  const view = render(grid(source, rows.slice(0, 3)));
  fireEvent.click(btn("Select"));
  fireEvent.click(await screen.findByRole("button", { name: "Select loaded 3" }));
  expect(selection.get().ids).toHaveLength(3);
  view.rerender(grid(other));
  expect([selection.get(), screen.queryByTestId("selection-bar")]).toEqual([{ active: false, ids: [] }, null]);
  view.rerender(grid(makeBoard("made", "Made", { itemCount: 2, origin: "library" })));
  expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  fireEvent.keyDown(document, { key: "m" }); fireEvent.click(screen.getAllByTestId("grid-tile-link")[0]!);
  expect([bar().queryByRole("button", { name: "Remove" }), !!bar().getByTestId("save-button")]).toEqual([null, true]);

  reset(); saves = Array.from({ length: 501 }, (_, i) => entry(i, "shared", `assets[${i}]`)); render(grid());
  await selectAll(501); expect(bar().getByRole("alert").textContent).toMatch(/500/);
  expect(bar().queryByRole("button", { name: "Canvas" })).toBeNull();
  openMore();
  for (const name of ["Move", "Copy", "Remove", "Delete everywhere"]) expect(bar().getByRole("button", { name })).toHaveProperty("disabled", true);
  expect(requests).toEqual([]);

  reset(); saves = [entry(1)]; post.mockReturnValueOnce(fail("Save no longer on this board", 404)); render(grid());
  await selectAll(1); clickAction("Remove"); saves = [entry(2, "item-1")]; confirm("Remove");
  await dlg().findByText("Save no longer on this board"); confirm("Refresh board");
  await screen.findByRole("button", { name: "Select all 1" });
  expect([selection.get().ids, requests]).toEqual([[], [{ action: "remove", boardId: source.id, saveIds: ["save-1"] }]]);
  fireEvent.click(screen.getByTestId("grid-tile-link"));
  expect(selection.get().saves?.map((s) => s.id)).toEqual(["save-2"]);

  reset(); saves = rows;
  let finishA!: (r: Response) => void, finishB!: (r: Response) => void;
  post.mockReturnValueOnce(new Promise<Response>((r) => { finishA = r; })).mockReturnValueOnce(Response.json({ ...impact, confirmation: "new" }))
    .mockReturnValueOnce(Response.json({ deleted: 31, removedSaves: 61 })).mockReturnValueOnce(new Promise<Response>((r) => { finishB = r; }));
  const v2 = render(grid()); await selectAll(); clickAction("Delete everywhere");
  fireEvent.keyDown(document, { key: "Escape" }); expect(screen.queryByRole("dialog")).toBeNull();
  clickAction("Delete everywhere"); await dlg().findByText("Delete 31 items everywhere?");
  await act(async () => finishA(Response.json(impact)));
  confirm("Delete everywhere"); await screen.findByTestId("toast");
  expect(requests.at(-1)).toEqual({ action: "delete", ...scope, confirmation: "new" });

  await selectAll(); clickAction("Delete everywhere");
  expect([dlg().getByRole("button", { name: "Cancel" }).hasAttribute("disabled"), dlg().queryByRole("button", { name: "Delete everywhere" })]).toEqual([false, null]);
  v2.rerender(grid(other)); await act(async () => finishB(Response.json(impact)));
  expect([selection.get().active, screen.queryByRole("dialog")]).toEqual([false, null]);

  reset(); saves = [entry(1), { ...entry(2), boardId: other.id }]; render(grid());
  fireEvent.click(btn("Select")); await bar().findByText("Could not load saves.");
  saves = [entry(1), entry(2)]; clickAction("Refresh board");
  fireEvent.click(await screen.findByRole("button", { name: "Select all 2" }));
  expect([bar().getByText("2").textContent, requests]).toEqual(["2 selected", []]);
});

it("sends interleaved saves in board order, keeps only failures and retries with the same receipt", async () => {
  saves = [entry(1), entry(2), entry(3, "item-1", "palette"), entry(4, "item-1", "prompt")];
  const receipt = { registered: true, canvasId: "created" };
  let finish!: () => void;
  send.mockImplementationOnce((picks: Save[], _target, progress) => {
    progress(2, picks.length);
    return new Promise((resolve) => { finish = () => resolve({
      receipt, placed: [picks[0]], failed: picks.slice(1).map((pick, n) => ({ pick, reason: n ? "Missing part" : "Unavailable" })),
    }); });
  }).mockResolvedValueOnce({ receipt, placed: saves.slice(1), failed: [] });
  render(grid()); await selectAll(4); clickAction("Canvas");
  fireEvent.click(dlg().getByRole("button", { name: /New canvas/ }));
  await screen.findByText("Adding to canvas · 2 of 4");
  expect(send.mock.calls[0]?.slice(0, 2)).toEqual([saves, { title: source.title }]);
  await act(async () => finish());
  expect(screen.getByTestId("toast").textContent).toContain("1 added · 3 failed · Missing part");
  expect(screen.getByTestId("toast-link").getAttribute("href")).toBe("/canvas/created");
  expect(screen.getByTestId("toast-layer").style.bottom).toBe("");
  expect(selection.get().saves).toEqual(saves.slice(1));
  clickAction("Retry canvas"); confirm(`Retry · ${source.title}`);
  await waitFor(() => expect(selection.get().active).toBe(false));
  expect(send.mock.calls[1]?.slice(0, 2)).toEqual([saves.slice(1), { receipt }]);
  expect(screen.getByTestId("toast").textContent).toContain("3 added to canvas");
});

it("offers existing canvases in the library and cancels the active request", async () => {
  const board = makeBoard("lib", "Library", { origin: "library" });
  render(grid(board, rows.slice(0, 1)));
  fireEvent.keyDown(document, { key: "m" });
  fireEvent.click(screen.getByTestId("grid-tile-link"));
  const pick = { itemId: "item-0" };
  send.mockImplementationOnce((_picks, _target, _progress, signal: AbortSignal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ placed: [], failed: [{ pick, reason: "Canceled" }] }));
  }));
  clickAction("Canvas");
  fireEvent.click(await dlg().findByRole("button", { name: "Layouts" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]?.slice(0, 2)).toEqual([[pick], { canvasId: "existing" }]);
  confirm("Cancel");
  await screen.findByTestId("toast");
  expect(selection.get().ids).toEqual([pick.itemId]);
  expect(screen.queryByTestId("toast-link")).toBeNull();
  send.mockResolvedValueOnce({ receipt: { registered: true, canvasId: "fresh" }, placed: [pick], failed: [] });
  clickAction("Canvas"); fireEvent.click(dlg().getByRole("button", { name: /New canvas/ }));
  await screen.findByTestId("toast-link");
  expect(send.mock.calls[1]?.[1]).toEqual({ title: "Library selection" });
});

it("blocks a stale save before canvas placement", async () => {
  saves = [entry(1)];
  render(grid()); await selectAll(1);
  act(() => selection.set({ active: true, ids: ["item-1"], saves: [entry(1, "item-1", "palette")] }));
  expect(bar().getByText("The board changed.")).toBeTruthy();
  expect(bar().getByRole("button", { name: "Canvas" })).toHaveProperty("disabled", true);
  expect(send).not.toHaveBeenCalled();
});
