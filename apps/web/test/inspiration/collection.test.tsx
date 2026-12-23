import type { InspirationCollection } from "@stash/schema";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Collection } from "@/inspiration/Collection";
import { Inspiration } from "@/inspiration/Inspiration";
import { makeBoard, wrap } from "../library/_ui";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const canvas = vi.hoisted(() => ({ startCanvasWithPicks: vi.fn(), addPicksToCanvas: vi.fn(), StartCanvasError: class extends Error {} }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/canvas", () => canvas);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const id = "ic_0123456789abcdef", brief = "Wine management", root = `/api/inspiration/${id}`;
function fixture(count = 6): InspirationCollection {
  return {
    id, brief, createdAt: "2026-10-10", updatedAt: "2026-10-10",
    sources: [{ source: "Blocked", status: "skipped", detail: "Needs a browser", count: 0 }],
    results: Array.from({ length: count }, (_, index) => ({
      index, title: `Find ${index}`, source: index % 2 ? "Posters" : "Sites", tags: [], note: null,
      pageUrl: `https://example.org/${index}`, imageUrl: `https://example.org/${index}.jpg`,
      savedItemId: null, foundBy: "app",
    })),
  };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
async function open(collection = fixture(), failOnce = -1) {
  const saves: number[] = [], boards: string[][] = [], created: string[] = [];
  const board = makeBoard("b_board", "Design");
  let active = 0, peak = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === root && init.method === "DELETE") return Response.json({ deleted: true });
    if (path === root) return Response.json(collection);
    if (path === "/api/boards") {
      if (init.method === "POST") { created.push(JSON.parse(String(init.body)).title); return Response.json({ board }); }
      return Response.json({ boards: [board, makeBoard("lib", "Read only", { origin: "library" })] });
    }
    if (path === "/api/saves") {
      const { boardId, itemIds } = JSON.parse(String(init.body));
      boards.push(itemIds);
      return Response.json({ saves: itemIds.map((itemId: string) => ({ id: "s_" + itemId, itemId, boardId, part: null, note: null, order: "a0", savedAt: "now" })) });
    }
    if (!path.startsWith(root + "/") || !path.endsWith("/save") || init.method !== "POST") throw new Error("Unexpected request");
    const index = Number(path.split("/").at(-2));
    saves.push(index);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 4));
    active--;
    if (index === failOnce) { failOnce = -1; return Response.json({ error: "Unavailable" }, { status: 502 }); }
    return Response.json({ itemId: `item-${index}`, already: false }, { status: 201 });
  }));
  render(wrap(<Collection id={id} />));
  await screen.findByRole("heading", { name: brief });
  return { saves, boards, created, peak: () => peak };
}

it("saves one find and links to the returned library item", async () => {
  const { saves } = await open();
  click("Save Find 2 to library");
  expect((await screen.findByRole("link", { name: /Saved · Open Find 2/ })).getAttribute("href")).toBe("/i/item-2");
  expect(saves).toEqual([2]);
});

it("limits parallel saves, continues after failure and retries only the missing find", async () => {
  const { saves, peak } = await open(fixture(), 1);
  click("Select"); click("Select all shown"); click("Save to library");
  expect(screen.getByRole("status").textContent).toContain("of 6");
  await screen.findByText("5 saved · 1 failed");
  expect(peak()).toBeLessThanOrEqual(4);
  expect(saves).toEqual([0, 1, 2, 3, 4, 5]);
  click("Retry failed");
  await screen.findByText("1 saved");
  expect(saves).toEqual([0, 1, 2, 3, 4, 5, 1]);
});

it("uses saved IDs on an existing board and retries against that same board", async () => {
  const collection = fixture(3);
  collection.results[1]!.savedItemId = "existing";
  const { saves, boards } = await open(collection, 0);
  click("Select"); click("Select all shown"); click("Save to board");
  fireEvent.click(await screen.findByRole("button", { name: "Save to Design" }));
  await screen.findByText("2 saved to board · 1 failed");
  click("Retry failed");
  await screen.findByText("1 saved to board");
  expect(boards).toEqual([["existing", "item-2"], ["item-0"]]);
  expect(saves).toEqual([0, 2, 0]);
});

it("selects only shown finds, uses filtered shift ranges and clears on Escape", async () => {
  const { saves } = await open();
  click("Sites 3"); fireEvent.keyDown(document, { key: "m" });
  click("Select Find 0");
  fireEvent.click(screen.getByRole("button", { name: "Select Find 4" }), { shiftKey: true });
  expect(screen.getByText("3 selected")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  click("Select"); click("Select all shown"); click("Save to library");
  await screen.findByText("3 saved");
  expect(saves).toEqual([0, 2, 4]);
});

it("keeps the source link, title and source after a thumbnail error", async () => {
  await open();
  const link = screen.getByRole("link", { name: /Open Find 0 on Sites/ });
  const img = link.querySelector("img")!;
  expect(img.getAttribute("src")).toBe(`${root}/0/thumb`);
  const ratio = img.parentElement!.style.aspectRatio;
  expect(ratio).toBeTruthy();
  fireEvent.error(img);
  expect((link.firstElementChild as HTMLElement).style.aspectRatio).toBe(ratio);
  expect(link.querySelector("img")).toBeNull();
  expect(link.firstElementChild?.textContent).toContain("Find 0Sites");
  expect(link.getAttribute("href")).toBe("https://example.org/0");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.getAttribute("target")).toBe("_blank");
});

it("creates a board named after the brief for the whole collection even when filtered", async () => {
  const { boards, created } = await open(fixture(2));
  click("Sites 1"); click("Save all to a board");
  expect((screen.getByLabelText("New board name") as HTMLInputElement).value).toBe(brief);
  click("Create");
  await screen.findByText("2 saved to board");
  expect(created).toEqual([brief]);
  expect(boards).toEqual([["item-0", "item-1"]]);
});

it("retries unplaced canvas picks with the receipt, without resaving", async () => {
  const { saves } = await open(fixture(2));
  const picks = [{ itemId: "item-0", state: "placed" }, { itemId: "item-1", state: "failed" }];
  const receipt = { canvasId: "canvas1", registered: true, picks };
  canvas.startCanvasWithPicks.mockResolvedValue({ receipt });
  canvas.addPicksToCanvas.mockResolvedValue({ receipt: { ...receipt, picks: picks.map((p) => ({ ...p, state: "placed" })) } });
  click("Select"); click("Select all shown"); click("Add to canvas");
  await screen.findByText("1 placed · 1 failed");
  click("Retry failed");
  await screen.findByText("1 placed");
  expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("canvas1", [{ itemId: "item-1" }], receipt);
  expect(saves).toEqual([0, 1]);
});

it("confirms deletion and returns to the index", async () => {
  await open();
  click("Delete collection");
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/Saved items stay/)).toBeTruthy();
  expect(router.replace).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Delete collection" }));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/inspiration"));
});

it("shows a failed collection request, then opens a successful collection", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Response.json({ collections: [] })).mockResolvedValueOnce(Response.json({ collections: [] }))
    .mockResolvedValueOnce(Response.json({ error: "No gallery could be read" }, { status: 502 }))
    .mockResolvedValueOnce(Response.json(fixture(), { status: 201 })));
  render(wrap(<Inspiration />));
  await screen.findByText(/No collections yet/);
  fireEvent.change(screen.getByLabelText("Brief"), { target: { value: brief } });
  click("Collect");
  await screen.findByText("No gallery could be read");
  click("Collect");
  await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/inspiration/${id}`));
});

it("places all 120 saved finds in order on one canvas in bounded batches", async () => {
  const collection = fixture(120);
  for (const r of collection.results) r.savedItemId = `item-${r.index}`;
  const { saves } = await open(collection);
  const batches: string[][] = [];
  const place = (picks: { itemId: string }[]) => {
    batches.push(picks.map((p) => p.itemId));
    return { receipt: { registered: true, canvasId: "one", picks: batches.flat().map((itemId) => ({ itemId, state: "placed" })) } };
  };
  canvas.startCanvasWithPicks.mockImplementation(({ picks }) => place(picks));
  canvas.addPicksToCanvas.mockImplementation((_, picks) => place(picks));
  fireEvent.keyDown(document, { key: "m" });
  fireEvent.click(screen.getByText("Select all shown"));
  fireEvent.click(screen.getByText("Add to canvas"));
  await screen.findByText("120 placed");
  expect(saves).toEqual([]);
  expect(batches.map((batch) => batch.length)).toEqual([40, 40, 40]);
  expect(batches.flat()).toEqual(collection.results.map((r) => r.savedItemId));
  expect(canvas.startCanvasWithPicks).toHaveBeenCalledTimes(1);
  expect(canvas.addPicksToCanvas.mock.calls.map(([target]) => target)).toEqual(["one", "one"]);
});

it("reserves phone and desktop card space before loading thumbnails", async () => {
  vi.stubGlobal("innerWidth", 390);
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(366);
  try {
    const data = fixture(4);
    data.results[0]!.tags = ["landing page"];
    await open(data);
    const list = screen.getByRole("list", { name: "Finds" });
    const card = list.querySelector("li")!;
    expect(card.style.gridRow).toBe("span 74");
    expect(card.querySelector("img")?.getAttribute("loading")).toBe("lazy");
    width.mockReturnValue(1220);
    vi.stubGlobal("innerWidth", 1288);
    fireEvent.resize(window);
    expect(parseFloat(list.style.height)).toBeGreaterThan(0);
    const height = card.style.height;
    expect(parseFloat(height)).toBeGreaterThan(parseFloat(card.style.width));
    fireEvent.error(card.querySelector("img")!);
    expect(card.style.height).toBe(height);
  } finally { width.mockRestore(); }
});
