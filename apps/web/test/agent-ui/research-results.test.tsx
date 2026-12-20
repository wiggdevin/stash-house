// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ResearchWebOutput } from "@/agent-server/research";
import { Part } from "@/agent-ui/ChatPanel";
import { resetSaved } from "@/agent-ui/thread/saved";
import { StartCanvasError, type StartCanvasReceipt } from "@/canvas";
import { deferred, json, mockFetch } from "../agent/ui/helpers";

const canvas = vi.hoisted(() => ({ startCanvasWithPicks: vi.fn(), addPicksToCanvas: vi.fn() }));
vi.mock("@/canvas", () => ({
  ...canvas,
  StartCanvasError: class extends Error { constructor(message: string, readonly receipt: StartCanvasReceipt) { super(message); } },
}));

afterEach(() => {
  cleanup();
  resetSaved();
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const tool = { kind: "tool", name: "research_web", status: "ok", callId: "find", error: null, summary: "20 web results" } as const;
const provenance = { source: "web" as const, query: "posters", pageUrl: null, retrievedAt: "2026-11-12T12:00:00Z" };
const result = (i: number) => ({
  id: "rr_" + i.toString(16).padStart(16, "0"), savable: true, provenance,
  title: "Poster " + i, url: "https://example.org/posters/" + i, imageUrl: "https://example.org/images/" + i + ".png",
  source: provenance.source, snippet: "Study " + i, tags: ["poster"],
});
const output = (count: number): ResearchWebOutput => ({ results: Array.from({ length: count }, (_, i) => result(i + 1)), warnings: [] });
function show(research: ResearchWebOutput, canvasId?: string) {
  const part = { ...tool, research };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><Part part={part} live={false} canvasId={canvasId} /></QueryClientProvider>);
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const click = (name: string) => fireEvent.click(button(name));
const pick = (i: number) => click(`Select ${i}. Poster ${i}`);
const saved = (id: string) => json({ item: { id } }, 201);
function receipt(ids: string[], failed: string[] = []): StartCanvasReceipt {
  return {
    version: 2, canvasId: "posters", operationId: "test-operation", title: "Web references", mode: "open", workspaceId: "personal", registered: true, grid: null,
    picks: ids.map((itemId, slot) => ({ itemId, part: null, slot, nodeId: "node" + slot, state: failed.includes(itemId) ? "unconfirmed" : "placed" })),
  };
}

it("keeps summary-only, failed and unrelated tools inert", () => {
  const requests = mockFetch({});
  const failed = { ...tool, research: output(2), status: "error" as const };
  const other = { ...tool, research: output(2), name: "get_item" as const };
  render(<><Part part={tool} live={false} /><Part part={failed} live={false} /><Part part={other} live={false} /></>);
  expect(screen.getAllByTestId("agent-tool-line")).toHaveLength(3);
  expect(screen.queryByRole("region")).toBeNull();
  expect(requests.calls).toEqual([]);
});

it("allows explicit selection only, keeps the source separate from its preview and retries just failed saves", async () => {
  window.history.replaceState({}, "", "/w/test/");
  const wait = deferred<Response>();
  let count = 0;
  const requests = mockFetch({ "POST /api/w/test/agent/research": () => [wait.promise, json({}, 503), saved("three")][count++]! });
  show(output(3));
  expect(button("Save").disabled).toBe(true);
  expect(button("Place selected").disabled).toBe(true);
  expect(button("Save to board").disabled).toBe(true);
  expect(screen.getByRole("link", { name: "Open source for Poster 1" }).getAttribute("href")).toBe(result(1).url);
  pick(3); pick(2); pick(2); pick(1);
  expect(button("Select 1. Poster 1").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("2 selected")).toBeTruthy();
  click("Save"); click("Save");
  expect(requests.calls).toHaveLength(1);
  expect(button("Clear").disabled).toBe(true);
  wait.resolve(saved("one"));
  await screen.findByText("1 of 2 saved · 1 failed");
  click("Retry failed");
  await screen.findByText("1 of 1 saved");
  expect(requests.calls.map((c) => c.body)).toEqual([1, 3, 3].map((n) => expect.objectContaining({ action: "save", url: result(n).url })));
  expect(button("Save").disabled).toBe(true);
});

it("places eight of twenty on one new canvas, retrying an import and an unconfirmed pick with the same receipt", async () => {
  const numbers = [1, 3, 5, 7, 11, 14, 15, 20], ids = numbers.map(String);
  let first = true;
  const requests = mockFetch({ "POST /api/agent/research": ({ body }) => {
    const n = (body as { url: string }).url.split("/").at(-1)!;
    if (n === "5" && first) { first = false; return json({ item: {} }); }
    return saved(n);
  } });
  const imported = ids.filter((n) => n !== "5"), partial = receipt(imported, ["11"]);
  canvas.startCanvasWithPicks.mockRejectedValueOnce(new StartCanvasError("Disconnected", partial));
  canvas.addPicksToCanvas.mockResolvedValueOnce({ receipt: receipt(ids) });
  show(output(20));
  for (const n of numbers) pick(n);
  click("Place selected");
  await screen.findByText("6 of 8 placed · 2 failed");
  expect(screen.getByText("Placement unconfirmed")).toBeTruthy();
  expect(screen.getByText("Save failed")).toBeTruthy();
  expect(canvas.startCanvasWithPicks).toHaveBeenCalledWith(expect.objectContaining({ picks: imported.map((itemId) => ({ itemId })) }));
  click("Retry failed");
  await screen.findByText("2 of 2 placed");
  expect(canvas.startCanvasWithPicks).toHaveBeenCalledTimes(1);
  expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("posters", [{ itemId: "5" }, { itemId: "11" }], partial);
  expect(requests.calls.map((c) => (c.body as { url: string }).url)).toEqual([...numbers, 5].map((n) => result(n).url));
  expect(button("Place selected").disabled).toBe(true);
  expect(screen.getByRole("link", { name: "Open canvas" }).getAttribute("href")).toBe("/canvas/posters");
});

it("uses an existing canvas and places duplicate library IDs only once", async () => {
  mockFetch({ "POST /api/agent/research": () => saved("same") });
  canvas.addPicksToCanvas.mockResolvedValueOnce({ receipt: receipt(["same"]) });
  show(output(2), "posters");
  click("Select all"); click("Place selected");
  await screen.findByText("1 of 1 placed");
  expect(canvas.startCanvasWithPicks).not.toHaveBeenCalled();
  expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("posters", [{ itemId: "same" }], undefined);
});

it("offers only writable user boards and retries missing board memberships without importing again", async () => {
  const board = { id: "b", slug: "posters", title: "Posters", description: null, cover: null, origin: "user", parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null };
  const membership = (itemId: string) => ({ id: "s" + itemId, itemId, boardId: board.id, order: "a", part: null, note: null, savedAt: "now" });
  let imports = 0, saves = 0;
  const requests = mockFetch({
    "GET /api/boards": () => json({ boards: [board, { ...board, id: "made", title: "Made" }, { ...board, id: "l", title: "Read only", origin: "library" }] }),
    "POST /api/agent/research": () => saved(String(++imports)),
    "POST /api/saves": () => json({ saves: [membership(String(++saves))] }),
  });
  show(output(2));
  click("Select all"); click("Save to board");
  await screen.findByRole("button", { name: "Posters" });
  expect(screen.queryByText("Made")).toBeNull();
  expect(screen.queryByText("Read only")).toBeNull();
  fireEvent.keyDown(button("Posters"), { key: "Escape" });
  expect(document.activeElement).toBe(button("Save to board"));
  expect(imports).toBe(0);
  click("Save to board"); click("Posters");
  await screen.findByText("1 of 2 saved to Posters · 1 failed");
  click("Retry failed");
  await screen.findByText("1 of 1 saved to Posters");
  expect(imports).toBe(2);
  expect(requests.find("POST", "/api/saves").map((c) => c.body)).toEqual([["1", "2"], ["2"]].map((itemIds) => ({ boardId: "b", itemIds, part: null })));
});

it("filters unsafe, repeated and malformed results without loading remote previews", () => {
  const requests = mockFetch({});
  const { container } = show({ results: [
    { ...result(1), imageUrl: "https://images.example.org/pixel.png" }, result(1), { ...result(2), url: "javascript:void(0)" }, { ...result(3), imageUrl: "data:image/svg+xml,..." },
    { ...result(4), imageUrl: "https://example.org/asset.svg" }, { ...result(5), url: "invalid" },
  ], warnings: ["One source unavailable"] });
  expect(screen.getByText("One source unavailable")).toBeTruthy();
  expect(screen.getAllByRole("link")).toHaveLength(3);
  expect(container.querySelector("img, [src], [srcset]")).toBeNull();
  expect(container.innerHTML).not.toContain("images.example.org");
  const link = screen.getByRole("link", { name: "Open source for Poster 1" });
  expect(link.getAttribute("href")).toBe(result(1).url);
  expect(link.getAttribute("rel")).toContain("noreferrer");
  expect(screen.getByText("Study 1")).toBeTruthy();
  pick(1);
  expect(button("Select 1. Poster 1").getAttribute("aria-pressed")).toBe("true");
  expect(requests.calls).toHaveLength(0);
});

it("releases a stale operation and discards its selection, imports and receipt on a workspace change", async () => {
  const pending = deferred<Response>();
  const requests = mockFetch({
    "POST /api/agent/research": ({ body }) => (body as { url: string }).url === result(1).url ? saved("old") : pending.promise,
    "POST /api/w/next/agent/research": () => saved("new"),
  });
  canvas.startCanvasWithPicks.mockResolvedValueOnce({ receipt: receipt(["old"]) })
    .mockResolvedValueOnce({ receipt: { ...receipt(["new"]), canvasId: "new-canvas" } });
  show(output(3));
  pick(1); click("Place selected");
  await screen.findByText("1 of 1 placed");
  pick(2); pick(3); click("Place selected");
  expect(screen.getByText("Working…")).toBeTruthy();
  // No navigation event or parent render accompanies this URL change.
  window.history.replaceState({}, "", "/w/next/");
  await act(async () => pending.resolve(saved("late")));
  expect(screen.queryByText("Working…")).toBeNull();
  expect(screen.getByText("0 selected")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Open canvas" })).toBeNull();
  expect(screen.queryByText("Placed")).toBeNull();
  expect(requests.calls).toHaveLength(2);
  pick(1); click("Place selected");
  await screen.findByText("1 of 1 placed");
  expect(requests.find("POST", "/api/w/next/agent/research")).toHaveLength(1);
  expect(canvas.startCanvasWithPicks).toHaveBeenLastCalledWith({ title: "Web references", picks: [{ itemId: "new" }], receipt: undefined });
  expect(canvas.addPicksToCanvas).not.toHaveBeenCalled();
});

it("aborts the previous workspace without letting a late completion unlock a newer save", async () => {
  const first = deferred<Response>(), second = deferred<Response>();
  const requests = mockFetch({
    "POST /api/agent/research": () => first.promise,
    "POST /api/w/next/agent/research": () => second.promise,
  });
  show(output(2));
  pick(1); click("Place selected");
  window.history.replaceState({}, "", "/w/next/");
  fireEvent(window, new PopStateEvent("popstate"));
  expect(requests.calls[0]!.signal?.aborted).toBe(true);
  pick(2); click("Save");
  await act(async () => first.resolve(saved("late")));
  expect(screen.getByText("Working…")).toBeTruthy();
  expect(button("Save").disabled).toBe(true);
  expect(canvas.startCanvasWithPicks).not.toHaveBeenCalled();
  await act(async () => second.resolve(saved("new")));
  expect(screen.getByText("1 of 1 saved")).toBeTruthy();
  expect(requests.calls).toHaveLength(2);
});

it("rejects a stale board click and rechecks membership even when workspace IDs overlap", async () => {
  const board = { id: "b", slug: "posters", title: "Original", description: null, cover: null, origin: "user", parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null };
  const membership = { id: "s", itemId: "one", boardId: "b", order: "a", part: null, note: null, savedAt: "now" };
  const requests = mockFetch({
    "GET /api/boards": () => json({ boards: [board] }),
    "GET /api/w/next/boards": () => json({ boards: [{ ...board, title: "Next" }] }),
    "POST /api/agent/research": () => saved("one"),
    "POST /api/w/next/agent/research": () => saved("one"),
    "POST /api/saves": () => json({ saves: [membership] }),
    "POST /api/w/next/saves": () => json({ saves: [membership] }),
  });
  show(output(1));
  pick(1); click("Save to board");
  fireEvent.click(await screen.findByRole("button", { name: "Original" }));
  await screen.findByText("1 of 1 saved to Original");
  click("Save to board");
  window.history.replaceState({}, "", "/w/next/");
  click("Original");
  expect(screen.getByText("0 selected")).toBeTruthy();
  expect(requests.find("POST", "/api/w/next/saves")).toHaveLength(0);
  pick(1); click("Save to board");
  expect(screen.queryByRole("button", { name: "Original" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Next" }));
  await screen.findByText("1 of 1 saved to Next");
  expect(requests.find("POST", "/api/w/next/agent/research")).toHaveLength(1);
  expect(requests.find("POST", "/api/w/next/saves")).toHaveLength(1);
});

it("keeps view-only results out of Select all and saves the full provenance on replay", async () => {
  const entry = { ...result(1), provenance: { ...provenance, alsoFoundIn: ["inspo" as const, "21st" as const] } };
  const unavailable = { ...result(2), savable: false };
  const requests = mockFetch({ "POST /api/agent/research": () => saved("one") });
  show({ results: [entry, unavailable], warnings: [] });
  expect(button("Select 2. Poster 2").disabled).toBe(true);
  click("Select all"); click("Save");
  await screen.findByText("1 of 1 saved");
  expect(requests.calls).toHaveLength(1);
  expect(requests.calls[0]!.body).toEqual({
    action: "save", url: entry.url, title: entry.title, tags: entry.tags, notes: "web\nStudy 1",
    resultId: entry.id, provenance: entry.provenance,
  });
});

it("rejects malformed secondary sources without dropping valid results that omit them", async () => {
  const malformed = [["inspo", "unknown"], ["21st.dev"], ["web", 1], "web", Array(6).fill("url")];
  const invalid = malformed.map((alsoFoundIn, i) => ({ ...result(i + 2), provenance: { ...provenance, alsoFoundIn } }));
  const requests = mockFetch({ "POST /api/agent/research": () => saved("one") });
  show({ results: [...invalid, result(1)], warnings: [] } as ResearchWebOutput);
  expect(screen.getAllByRole("link")).toHaveLength(1);
  click("Select all"); click("Save");
  await screen.findByText("1 of 1 saved");
  expect(requests.calls).toHaveLength(1);
  expect(requests.calls[0]!.body).toMatchObject({ url: result(1).url, provenance });
  expect(requests.calls[0]!.body).not.toHaveProperty("provenance.alsoFoundIn");
});
