import type { InspirationCollection } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { HTMLMotionProps } from "motion/react";
import { afterEach, expect, it, vi } from "vitest";
import { Collection } from "@/inspiration/Collection";
import { Inspiration } from "@/inspiration/Inspiration";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { Collage } from "@/library/Collage";
import { selection } from "@/library/stores";
import { makeBoard, qc, wrap } from "../library/_ui";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const canvas = vi.hoisted(() => ({ startCanvasWithPicks: vi.fn(), addPicksToCanvas: vi.fn(), StartCanvasError: class extends Error {} }));
const motionPref = vi.hoisted(() => ({ reduce: false, layout: vi.fn() }));
vi.mock("motion/react", async (orig) => {
  const actual = await orig<typeof import("motion/react")>();
  function Card(props: HTMLMotionProps<"li">) {
    motionPref.layout(props.layout);
    return <actual.motion.li {...props} />;
  }
  return {
    ...actual, useReducedMotion: () => motionPref.reduce,
    motion: new Proxy(actual.motion, { get: (target, key) => key === "li" ? Card : Reflect.get(target, key) }),
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/inspiration", useSearchParams: () => new URLSearchParams() }));
vi.mock("@/canvas", () => canvas);
afterEach(() => { cleanup(); motionPref.reduce = false; vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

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
const more = (name: string) => { click("More"); click(name); };
const actions = () => screen.getByRole("group", { name: "Collection actions" });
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
  const client = qc();
  const { unmount } = render(wrap(<Collection id={id} />, client));
  await screen.findByRole("heading", { name: collection.brief });
  return { client, unmount, saves, boards, created, peak: () => peak };
}

it("saves one find and links to the returned library item", async () => {
  const { saves } = await open();
  const button = screen.getByRole("button", { name: "Save Find 2 to library" });
  const slot = button.parentElement;
  button.focus();
  click("Save Find 2 to library");
  expect(document.activeElement).toBe(slot);
  expect((await screen.findByRole("link", { name: /Saved · Open Find 2/ })).getAttribute("href")).toBe("/i/item-2");
  const saved = screen.getByRole("link", { name: /Saved · Open Find 2/ });
  expect(document.activeElement).toBe(saved);
  expect(saved.parentElement?.classList).toContain("opacity-0");
  expect(saved.parentElement?.classList).not.toContain("pointer-coarse:opacity-100");
  expect(saved.parentElement).toBe(slot);
  expect(slot?.classList).toContain("group-has-focus-visible:opacity-100");
  expect(slot?.className).not.toContain("group-focus-within:");
  expect(saves).toEqual([2]);
});

it("limits parallel saves, continues after failure and retries only the missing find", async () => {
  const { saves, peak } = await open(fixture(), 1);
  click("Select"); click("Select all shown"); more("Save to library");
  expect(screen.getByRole("status", { name: "" }).textContent).toContain("of 6");
  expect(document.activeElement).toBe(screen.getByRole("group", { name: "Collection actions" }));
  expect(screen.getByRole("status", { name: "" }).textContent).toContain("Keep this page open");
  await screen.findByText("5 saved · 1 failed · Unavailable");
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
  await screen.findByText("2 saved to board · 1 failed · Unavailable");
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
  expect(actions().textContent).toContain("3 selected");
  fireEvent.keyDown(document, { key: "Escape" });
  click("Select"); click("Select all shown"); more("Save to library");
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
  expect(link.firstElementChild?.textContent).toContain("Preview unavailable");
  expect(link.firstElementChild?.textContent).toContain("Find 0");
  expect(link.getAttribute("aria-label")).toContain("Find 0 on Sites");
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

it("revalidates only unplaced canvas picks and reuses the receipt only on retry", async () => {
  const { saves } = await open(fixture(2));
  const picks = [{ itemId: "item-0", state: "placed" }, { itemId: "item-1", state: "failed", reason: "Item missing" }];
  const receipt = { canvasId: "canvas1", registered: true, picks };
  canvas.startCanvasWithPicks.mockResolvedValue({ receipt });
  canvas.addPicksToCanvas.mockResolvedValue({ receipt: { ...receipt, picks: picks.map((p) => ({ ...p, state: "placed" })) } });
  click("Select"); click("Select all shown"); more("Add to canvas");
  await screen.findByText("2 saved to library · 1 placed · 1 failed · Item missing");
  click("Retry failed");
  await screen.findByText("1 placed");
  expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("canvas1", [{ itemId: "item-1" }], receipt);
  expect(saves).toEqual([0, 1, 1]);
  click("Select"); click("Select Find 0"); more("Add to canvas");
  await screen.findByText("1 placed");
  expect(canvas.addPicksToCanvas).toHaveBeenLastCalledWith("canvas1", [{ itemId: "item-0" }], undefined);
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

it("reports a failed deletion and returns focus on Cancel", async () => {
  await open();
  const trigger = screen.getByRole("button", { name: "Delete collection" }), real = fetch;
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => init?.method === "DELETE" ? Promise.resolve(Response.json({ error: "busy" }, { status: 500 })) : real(url, init)));
  trigger.focus(); fireEvent.click(trigger);
  const dialog = within(screen.getByRole("dialog", { name: "Delete collection?" }));
  const confirm = dialog.getByRole("button", { name: "Delete collection" });
  expect(confirm.classList.contains("ui-danger")).toBe(true);
  fireEvent.click(confirm);
  expect((await dialog.findByRole("alert")).textContent).toBe("Could not delete the collection. Try again.");
  expect(router.replace).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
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
  click("Select all shown"); more("Add to canvas");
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
    data.results[0]!.foundBy = "agent";
    data.results[0]!.savedItemId = "saved";
    await open(data);
    const list = screen.getByRole("list", { name: "Finds" });
    const card = list.querySelector("li")!;
    expect(parseFloat(card.style.width)).toBe(181);
    expect(parseFloat(card.style.height)).toBeCloseTo(181 / 0.8);
    expect(card.querySelector("img")?.getAttribute("loading")).toBe("lazy");
    width.mockReturnValue(1220);
    vi.stubGlobal("innerWidth", 1288);
    fireEvent.resize(window);
    expect(parseFloat(list.style.height)).toBeGreaterThan(0);
    const height = card.style.height;
    expect(parseFloat(height)).toBeCloseTo(parseFloat(card.style.width) / 0.8);
    click("Select");
    expect(card.style.height).toBe(height);
    fireEvent.error(card.querySelector("img")!);
    expect(card.style.height).toBe(height);
  } finally { width.mockRestore(); }
});

it.each([1168, 1440, 390])("makes the chat pill inert while the action bar owns the bottom at %ipx", async (width) => {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", 868);
  const { GlobalAgentDock } = await import("@/agent-ui/GlobalAgentDock");
  const { AgentCapabilityProvider } = await import("@/agent-ui/capabilities");
  const { unmount } = await open();
  render(wrap(<AgentCapabilityProvider initial={{ agent: true, generation: false, authorityKey: null }}><GlobalAgentDock /></AgentCapabilityProvider>));
  const pill = await screen.findByRole("searchbox");
  expect(pill.closest("[inert]")).toBeNull();
  const status = screen.getByRole("status", { name: "" });
  expect(selection.get().active).toBe(false);
  click("Select");
  expect(selection.get()).toEqual({ active: true, ids: [] });
  expect(pill.closest("[inert]")).toBeTruthy();
  click("Cancel");
  expect(selection.get().active).toBe(false);
  click("Select"); click("Select all shown"); more("Save to library");
  expect(selection.get().active).toBe(true);
  await screen.findByText("6 saved");
  expect(selection.get().active).toBe(true);
  expect(pill.closest("[inert]")).toBeTruthy();
  click("Dismiss");
  expect(pill.closest("[inert]")).toBeNull();
  expect(screen.getByRole("status", { name: "" })).toBe(status);
  expect(selection.get().active).toBe(false);
  click("Select"); unmount();
  expect(pill.closest("[inert]")).toBeNull();
  expect(selection.get().active).toBe(false);
});

it("keeps same-tick picks through a background error, but honors a 404", async () => {
  const { client } = await open();
  click("Select");
  const buttons = screen.getAllByRole("button", { name: /^Select Find/ });
  act(() => { for (const button of buttons.slice(0, 4)) button.click(); });
  expect(actions().textContent).toContain("4 selected");
  const refetch = async (status: number) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status }));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["inspiration", id] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  await refetch(502);
  expect(client.getQueryState(["inspiration", id])?.status).toBe("error");
  expect(actions().textContent).toContain("4 selected");
  await refetch(404);
  await screen.findByText("Collection not found");
  expect(selection.get().active).toBe(false);
});

it("reports a failed destination separately and resolves deleted IDs again for the same board", async () => {
  const collection = fixture(3);
  collection.results[0]!.savedItemId = "deleted";
  const { saves, boards } = await open(collection);
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === "/api/saves" && String(init?.body).includes("deleted")) {
      return Response.json({ error: "Item not found" }, { status: 404 });
    }
    return original(url, init);
  });
  click("Save all to a board");
  fireEvent.click(await screen.findByRole("button", { name: "Save to Design" }));
  await screen.findByText("2 saved to library · 1 previously saved · 0 saved to board · 3 failed · Item not found");
  expect(saves).toEqual([1, 2]);
  await screen.findByRole("button", { name: "Save Find 0 to library" });
  click("Retry failed");
  await screen.findByText("3 saved to board");
  expect(saves).toEqual([1, 2, 0, 1, 2]);
  expect(boards).toEqual([["item-0", "item-1", "item-2"]]);
});

it("updates saved links in both directions after a refetch", async () => {
  const data = fixture(2);
  data.results[0]!.savedItemId = "old";
  const { client } = await open(data);
  data.results[0]!.savedItemId = null;
  data.results[1]!.savedItemId = "new";
  await client.refetchQueries({ queryKey: ["inspiration", id] });
  expect((await screen.findByRole("link", { name: /Saved · Open Find 1/ })).getAttribute("href")).toBe("/i/new");
  expect(screen.getByRole("button", { name: "Save Find 0 to library" })).toBeTruthy();
});

it("allows concurrent card saves, prevents duplicate writes and leaves unrelated focus alone", async () => {
  const { saves, peak } = await open();
  const [first, second, third] = screen.getAllByRole<HTMLButtonElement>("button", { name: /^Save Find/ });
  first!.focus();
  act(() => { first!.click(); first!.click(); });
  expect(first!.disabled).toBe(true);
  expect(second!.disabled).toBe(false);
  fireEvent.click(second!);
  third!.focus();
  await screen.findByRole("link", { name: /Saved · Open Find 0/ });
  await screen.findByRole("link", { name: /Saved · Open Find 1/ });
  expect(document.activeElement).toBe(third);
  expect(saves).toEqual([0, 1]);
  expect(peak()).toBe(2);
});

it("shows the most common server error on one line", async () => {
  await open(fixture(3));
  for (const error of ["Other", "Gallery\nfailed", "Gallery failed"]) {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error }, { status: 502 }));
  }
  click("Select"); click("Select all shown"); more("Save to library");
  await screen.findByText("0 saved · 3 failed · Gallery failed");
  click("Retry failed");
  await screen.findByText("3 saved");
});

it("keeps lazy images and failed placeholders across selection, and identifies agent finds", async () => {
  const data = fixture(3);
  data.results[1]!.foundBy = "agent";
  await open(data);
  const link = screen.getByRole("link", { name: /Open Find 1 on Posters, added by an agent/ });
  const thumbnail = link.querySelector("img")!.parentElement!;
  expect(within(thumbnail).getByText("added by an agent")).toBeTruthy();
  const list = screen.getByRole("list", { name: "Finds" });
  const images = list.querySelectorAll("img");
  fireEvent.error(images[0]!);
  for (const mode of ["Select", "Done"]) {
    click(mode);
    expect(list.querySelectorAll("img")).toHaveLength(2);
    expect(list.querySelector("img")).toBe(images[1]);
    expect(within(list).getByText("Preview unavailable")).toBeTruthy();
  }
});

it("invalidates the library when leaving after a partial save and aborts pending downloads", async () => {
  const { client, unmount } = await open(fixture(2));
  const invalidate = vi.spyOn(client, "invalidateQueries");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ itemId: "first", already: false }))
    .mockImplementationOnce((_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
  click("Select"); click("Select all shown"); more("Save to library");
  await screen.findByRole("link", { name: /Saved · Open Find 0/ });
  expect(invalidate).not.toHaveBeenCalled();
  unmount();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["items"] });
  expect(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
});

it("reports every confirmed library save when an entire board batch fails", async () => {
  await open();
  click("Save all to a board");
  const choose = await screen.findByRole("button", { name: "Save to Design" });
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => url === "/api/saves"
    ? Response.json({ error: "Board unavailable" }, { status: 502 }) : original(url, init));
  fireEvent.click(choose);
  await screen.findByText("6 saved to library · 0 saved to board · 6 failed · Board unavailable");
  expect(document.activeElement).toBe(screen.getByRole("group", { name: "Collection actions" }));
});

it("keeps an in-flight bulk save mounted across a background error", async () => {
  const { client } = await open(fixture(1));
  let complete!: (res: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { complete = resolve; }))
    .mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 502 }));
  click("Select"); click("Select all shown"); more("Save to library");
  const signal = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal;
  await act(async () => {
    await client.refetchQueries({ queryKey: ["inspiration", id] });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(signal?.aborted).toBe(false);
  expect(screen.getByRole("status", { name: "" }).textContent).toContain("Keep this page open");
  complete(Response.json({ itemId: "item-0", already: false }));
  await screen.findByText("1 saved");
});

it("keeps a failed card retryable while another card succeeds", async () => {
  const { saves } = await open(fixture(2), 0);
  const button = screen.getByRole("button", { name: "Save Find 0 to library" });
  button.focus();
  fireEvent.click(button);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.parentElement?.classList).not.toContain("opacity-0");
  expect(button.querySelector(".motion-safe\\:animate-spin")).toBeTruthy();
  click("Save Find 1 to library");
  await screen.findByRole("link", { name: /Saved · Open Find 1/ });
  expect(document.activeElement).toBe(button);
  expect(button.parentElement?.classList).not.toContain("opacity-0");
  expect(button.querySelector(".lucide-circle-alert")).toBeTruthy();
  expect(screen.getByText("1 failed · Unavailable")).toBeTruthy();
  click("Retry failed");
  await screen.findByText("1 saved");
  expect(saves).toEqual([0, 1, 0]);
});

it("closes the More menu before leaving selection and hides the whole-collection save", async () => {
  await open();
  click("Select");
  expect(screen.queryByRole("button", { name: "Save all to a board" })).toBeNull();
  expect(screen.queryByRole("button", { name: "More" })).toBeNull();
  click("Select Find 0");
  const trigger = screen.getByRole("button", { name: "More" });
  click("More");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save to library" }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(actions().textContent).toContain("1 selected");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Save all to a board" })).toBeTruthy();
});

it("keeps the other bulk failures retryable after one of them is saved from its card", async () => {
  const { saves } = await open(fixture(3));
  for (let i = 0; i < 2; i++) vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 502 }));
  click("Select"); click("Select all shown"); more("Save to library");
  await screen.findByText("1 saved · 2 failed · Unavailable");
  click("Save Find 0 to library");
  await screen.findByText("1 failed · Unavailable");
  click("Retry failed");
  await screen.findByText("1 saved");
  expect(saves).toEqual([2, 0, 1]);
});

it("returns to the failed board report after single card saves", async () => {
  const { boards } = await open(fixture(3), 0);
  click("Select"); click("Select Find 0"); click("Select Find 1"); click("Save to board");
  fireEvent.click(await screen.findByRole("button", { name: "Save to Design" }));
  const message = "1 saved to board · 1 failed · Unavailable";
  await screen.findByText(message);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Offline" }, { status: 502 }));
  click("Save Find 2 to library");
  await screen.findByText("1 failed · Offline");
  click("Save Find 2 to library");
  await screen.findByRole("link", { name: /Saved · Open Find 2/ });
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open board" })).toBeTruthy();
  click("Retry failed");
  await screen.findByText("1 saved to board");
  expect(boards).toEqual([["item-1"], ["item-0"]]);
});

it("brings back the board report after Retry failed saves the failed cards", async () => {
  const { boards } = await open(fixture(3), 0);
  click("Select"); click("Select Find 0"); click("Select Find 1"); click("Save to board");
  fireEvent.click(await screen.findByRole("button", { name: "Save to Design" }));
  const message = "1 saved to board · 1 failed · Unavailable";
  await screen.findByText(message);
  for (const error of ["Offline", "Still offline"]) vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error }, { status: 502 }));
  click("Save Find 2 to library");
  await screen.findByText("1 failed · Offline");
  click("Retry failed");
  await screen.findByText("0 saved · 1 failed · Still offline");
  click("Retry failed");
  await screen.findByText(message);
  expect(screen.getByRole("link", { name: /Saved · Open Find 2/ })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open board" }).getAttribute("href")).toBe("/b/b_board");
  click("Retry failed");
  await screen.findByText("1 saved to board");
  expect(boards).toEqual([["item-1"], ["item-0"]]);
});

const closest = "Closest to your saves";
const learnedFrom = { items: 7, boards: 2 };
const ranked = (indices: number[], partial = false) => ({
  ready: true, partial, learnedFrom,
  order: indices.map((index) => ({ index, near: { itemId: `item-${index}`, boardId: null, title: `Poster ${index}` } })),
  unread: [0, 1, 2, 3, 4, 5].filter((index) => !indices.includes(index)),
});
const cards = () => within(screen.getByRole("list", { name: "Finds" })).getAllByRole("listitem");
const numbers = () => cards().map((card) => Number(card.dataset.index));
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("only requests taste when pressed, keeps the grid while loading and restores collected order", async () => {
  await open();
  const group = screen.getByRole("group", { name: "Sort finds and filter by source" });
  const control = within(group).getByRole("button", { name: closest });
  expect(control.getAttribute("aria-pressed")).toBe("false");
  expect(fetch).toHaveBeenCalledTimes(1);
  const original = cards();
  let resolve!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  click(closest);
  expect(control.getAttribute("aria-busy")).toBe("true");
  expect(within(control).getByText(closest).classList).not.toContain("opacity-0");
  expect(control.querySelector(".motion-safe\\:animate-spin")!.classList).not.toContain("absolute");
  expect(fetch).toHaveBeenLastCalledWith(`${root}/taste`, expect.objectContaining({ signal: expect.anything() }));
  expect(numbers()).toEqual([0, 1, 2, 3, 4, 5]);
  resolve(Response.json(ranked([4, 1, 2])));
  await waitFor(() => expect(numbers()).toEqual([4, 1, 2, 0, 3, 5]));
  expect(cards()[0]).toBe(original[4]);
  expect(cards()[0]?.querySelector("a")?.getAttribute("aria-description")).toBe("Close to Poster 4");
  expect(cards()[3]?.querySelector("a")?.hasAttribute("aria-description")).toBe(false);
  expect(control.getAttribute("aria-pressed")).toBe("true");
  click(closest);
  expect(numbers()).toEqual([0, 1, 2, 3, 4, 5]);
  expect(cards()[4]?.querySelector("a")?.hasAttribute("aria-description")).toBe(false);
});

it("keeps thumbnails, saved links, single saves and filtered shift ranges tied to the original finds", async () => {
  const data = fixture();
  const saved = data.results[3];
  if (!saved) throw new Error("Missing find");
  saved.savedItemId = "kept";
  const { saves } = await open(data);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([5, 4, 3, 0])));
  click(closest);
  await waitFor(() => expect(numbers()).toEqual([5, 4, 3, 0, 1, 2]));
  const [top, , kept] = cards();
  if (!top || !kept) throw new Error("Missing ranked cards");
  const first = within(top);
  expect(first.getByRole("link").getAttribute("href")).toBe("https://example.org/5");
  expect(top.querySelector("img")?.getAttribute("src")).toBe(`${root}/5/thumb`);
  expect(within(kept).getByRole("link", { name: /Saved/ }).getAttribute("href")).toBe("/i/kept");
  fireEvent.click(first.getByRole("button"));
  expect((await first.findByRole("link", { name: /Saved/ })).getAttribute("href")).toBe("/i/item-5");
  click("Sites 3");
  expect(numbers()).toEqual([4, 0, 2]);
  click("Select"); click("Select Find 4");
  fireEvent.click(screen.getByRole("button", { name: "Select Find 0" }), { shiftKey: true });
  click(closest);
  expect(numbers()).toEqual([0, 2, 4]);
  expect(screen.getByRole("button", { name: "Select Find 4" }).getAttribute("aria-pressed")).toBe("true");
  more("Save to library");
  await screen.findByText("2 saved");
  expect(saves).toEqual([5, 0, 4]);
});

it("appends new finds without dropping the displayed order", async () => {
  const data = fixture();
  await open(data);
  vi.useFakeTimers();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([5, 3])));
  click(closest);
  await tick(10);
  expect(numbers()).toEqual([5, 3, 0, 1, 2, 4]);
  data.results = fixture(8).results;
  await tick(30_000);
  expect(numbers()).toEqual([5, 3, 0, 1, 2, 4, 6, 7]);
  click("Posters 4");
  expect(numbers()).toEqual([5, 3, 1, 7]);
});

it("backs off after partial results and stops after three more requests", async () => {
  await open();
  vi.useFakeTimers();
  const original = vi.mocked(fetch).getMockImplementation();
  if (!original) throw new Error("Missing collection fixture");
  const taste = vi.fn(() => Response.json(ranked([3], true)));
  vi.mocked(fetch).mockImplementation(async (path, init) => path === `${root}/taste` ? taste() : original(path, init));
  click(closest);
  await tick(10);
  expect(numbers()).toEqual([3, 0, 1, 2, 4, 5]);
  for (const [i, gap] of [2000, 5000, 10000].entries()) {
    await tick(gap - 20);
    expect(taste).toHaveBeenCalledTimes(i + 1);
    await tick(20);
    expect(taste).toHaveBeenCalledTimes(i + 2);
  }
  await tick(120_000);
  expect(taste).toHaveBeenCalledTimes(4);
});

const failedSort = () => Response.json({ error: "Unavailable" }, { status: 503 });
const orderStatus = () => screen.getByRole("status", { name: "Find order" });

it.each(["first", "fuller"].flatMap((stage) =>
  ["selection", "dialog", "scroll", "hover", "focus"].map((mode) => ({ stage, mode })),
))("holds the $stage order during $mode and applies it when safe", async ({ stage, mode }) => {
  await open();
  vi.useFakeTimers();
  const first = stage === "first";
  if (!first) vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([3], true)));
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([1, 3])));
  if (mode === "scroll") vi.stubGlobal("scrollY", 40);
  click(closest);
  if (!first) await tick(10);
  const grid = screen.getByRole("list", { name: "Finds" });
  if (mode === "selection") { click("Select"); click("Select Find 3"); }
  if (mode === "dialog") click("Delete collection");
  if (mode === "scroll") { vi.stubGlobal("scrollY", 500); fireEvent.scroll(window); }
  if (mode === "focus") within(grid).getAllByRole("link")[0]!.focus();
  // jsdom doesn't set :hover on synthetic mouse events.
  let hovered = mode === "hover";
  const matches = grid.matches.bind(grid);
  if (hovered) vi.spyOn(grid, "matches").mockImplementation((selector) =>
    selector.includes(":hover") ? hovered : matches(selector));
  await tick(first ? 10 : 2100);
  expect(fetch).toHaveBeenCalledTimes(first ? 2 : 3);
  expect(numbers()[0]).toBe(first ? 0 : 3);
  if (mode === "scroll") { vi.stubGlobal("scrollY", 40); fireEvent.scroll(window); }
  else if (mode === "hover") { hovered = false; fireEvent.mouseLeave(grid); }
  else if (mode === "focus") {
    within(grid).getAllByRole("link")[1]!.focus();
    expect(numbers()[0]).toBe(first ? 0 : 3);
    screen.getByRole("button", { name: closest }).focus();
  } else click("Cancel");
  await tick(1);
  expect(numbers()).toEqual([1, 3, 0, 2, 4, 5]);
});

it("announces the applied order only after the hold ends, including with reduced motion", async () => {
  motionPref.reduce = true;
  await open();
  vi.useFakeTimers();
  vi.stubGlobal("scrollY", 45);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4])));
  click(closest);
  click("Select");
  await tick(10);
  expect(numbers()[0]).toBe(0);
  const status = orderStatus();
  expect(status.textContent).not.toContain("applied");
  click("Cancel");
  expect(numbers()[0]).toBe(4);
  expect(orderStatus()).toBe(status);
  expect(status.textContent).toContain("Closest to your saves applied");
  expect(motionPref.layout).toHaveBeenCalledWith(false);
  expect(motionPref.layout).not.toHaveBeenCalledWith("position");
});

it("shows only the similarity reason and agent note in the hint and keeps the full link name", async () => {
  const data = fixture();
  Object.assign(data.results[4]!, { foundBy: "agent", note: "Look at the spacing" });
  await open(data);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4])));
  click(closest);
  await waitFor(() => expect(numbers()[0]).toBe(4));
  const link = within(cards()[0]!).getByRole("link");
  fireEvent.pointerMove(link);
  expect((await screen.findByRole("tooltip")).textContent).toBe("Close to Poster 4 · Look at the spacing");
  expect(link.getAttribute("aria-label")).toBe("Open Find 4 on Sites, added by an agent in a new tab");
});

it("does not repeat a visible caption or open a stale hint when ranking changes", async () => {
  await open();
  const link = screen.getByRole("link", { name: /Open Find 0 on Sites/ });
  vi.useFakeTimers();
  fireEvent.pointerMove(link, { pointerType: "mouse" });
  await tick(100);
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerLeave(link);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([0])));
  click(closest);
  await tick(10);
  expect(link.getAttribute("aria-description")).toBe("Close to Poster 0");
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerMove(link, { pointerType: "mouse" });
  await tick(100);
  expect(screen.getByRole("tooltip").textContent).toBe("Close to Poster 0");
});

it.each(["caption hover", "keyboard focus"])("makes a clipped title readable on %s without repeating the source", async (mode) => {
  const data = fixture(1);
  const title = "A long title that does not fit on a single line of this narrow card";
  const [result] = data.results;
  if (!result) throw new Error("Missing find");
  result.title = title;
  await open(data);
  const link = screen.getByRole("link", { name: `Open ${title} on Sites in a new tab` });
  const text = within(link).getByText(title);
  const caption = text.parentElement;
  if (!caption) throw new Error("Missing caption");
  Object.defineProperty(text, "offsetWidth", { value: 430 });
  Object.defineProperty(caption, "clientWidth", { value: 220 });
  if (mode === "caption hover") {
    fireEvent.pointerEnter(caption, { pointerType: "mouse" });
    fireEvent.pointerMove(caption, { pointerType: "mouse" });
  } else {
    act(() => link.focus());
  }
  expect((await screen.findByRole("tooltip")).textContent).toBe(title);
});

it.each(["Add to canvas", "Save to library", "Save to board"])("keeps ranked picks through a failed refresh for %s", async (action) => {
  const data = fixture();
  data.results[1]!.savedItemId = "existing";
  const { saves, boards } = await open(data);
  vi.useFakeTimers();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([5, 1, 4], true))).mockResolvedValueOnce(failedSort());
  click(closest);
  await tick(10);
  expect(numbers()).toEqual([5, 1, 4, 0, 2, 3]);
  click("Select"); click("Select Find 5");
  await tick(2100);
  fireEvent.click(screen.getByRole("button", { name: "Select Find 4" }), { shiftKey: true });
  const ids = ["item-5", "existing", "item-4"];
  if (action === "Add to canvas") canvas.startCanvasWithPicks.mockResolvedValueOnce({ receipt: {
    canvasId: "one", registered: true, picks: ids.map((itemId) => ({ itemId, state: "placed" })),
  } });
  vi.useRealTimers();
  if (action === "Save to board") click(action); else more(action);
  if (action === "Save to board") fireEvent.click(await screen.findByRole("button", { name: "Save to Design" }));
  await screen.findByText(/^\d+ (placed|saved( to board)?)$/);
  expect(saves).toEqual([5, 4]);
  if (action === "Add to canvas") {
    expect(canvas.startCanvasWithPicks).toHaveBeenCalledWith(expect.objectContaining({ picks: ids.map((itemId) => ({ itemId })) }));
  } else if (action === "Save to board") expect(boards).toEqual([ids]);
  else {
    const links = screen.getAllByRole("link", { name: /Saved · Open/ });
    expect(links.map((link) => link.getAttribute("href")).sort()).toEqual(["/i/existing", "/i/item-4", "/i/item-5"]);
  }
});

it.each([
  ["too_few_saves", "Needs 3 more saves from outside this collection", 10],
  ["too_few_saves", "Needs 1 more save from outside this collection", 8],
  ["too_few_read", "Your saves are still being read", 10],
] as const)("explains %s with %s and keeps collected order", async (reason, message, needed) => {
  await open();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ready: false, reason, learnedFrom, needed }));
  click(closest);
  await screen.findByText(message);
  expect(numbers()).toEqual([0, 1, 2, 3, 4, 5]);
  click(closest);
  expect(screen.queryByText(message)).toBeNull();
});

it.each(["Cancel", closest])("reports a failed refresh immediately and holds the reset until %s", async (release) => {
  await open();
  vi.useFakeTimers();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4], true))).mockResolvedValueOnce(failedSort());
  click(closest);
  await tick(10);
  click("Select");
  await tick(2100);
  expect(numbers()[0]).toBe(4);
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry.parentElement?.textContent).toContain("Couldn’t sort");
  expect(retry.parentElement?.textContent).not.toContain("Showing collected order");
  expect(orderStatus().textContent).toContain("Couldn’t sort");
  click(release);
  expect(numbers()).toEqual([0, 1, 2, 3, 4, 5]);
  if (release === closest) expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  else expect(retry.parentElement?.textContent).toContain("Showing collected order");
});

it("holds a successful Retry and its announcement until selection ends", async () => {
  await open();
  vi.useFakeTimers();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4], true)))
    .mockResolvedValueOnce(failedSort()).mockResolvedValueOnce(Response.json(ranked([2])));
  click(closest);
  await tick(10);
  click("Select");
  await tick(2100);
  click("Retry");
  await tick(10);
  expect(numbers()[0]).toBe(4);
  expect(orderStatus().textContent).not.toContain("applied");
  click("Cancel");
  expect(numbers()[0]).toBe(2);
  expect(orderStatus().textContent).toContain("Closest to your saves applied");
});

it.each(["first request", "refresh"])("announces a failed %s and returns Retry focus to the toggle", async (stage) => {
  await open();
  vi.useFakeTimers();
  if (stage === "refresh") vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4], true)));
  vi.mocked(fetch).mockResolvedValueOnce(failedSort()).mockResolvedValueOnce(Response.json(ranked([2])));
  click(closest);
  await tick(10);
  if (stage === "refresh") {
    expect(numbers()[0]).toBe(4);
    await tick(2100);
  }
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry.parentElement?.textContent).toContain("Showing collected order");
  expect(numbers()).toEqual([0, 1, 2, 3, 4, 5]);
  expect(orderStatus().textContent).toContain("Couldn’t sort");
  retry.focus();
  click("Retry");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: closest }));
  await tick(10);
  expect(numbers()[0]).toBe(2);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(orderStatus().textContent).toContain("Closest to your saves applied");
});

it("cancels a pending refresh when switched off and ignores its late answer", async () => {
  await open();
  vi.useFakeTimers();
  let resolve!: (response: Response) => void;
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4], true)))
    .mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  click(closest);
  await tick(2100);
  expect(numbers()[0]).toBe(4);
  const signal = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.signal;
  click(closest);
  expect(signal?.aborted).toBe(true);
  resolve(Response.json(ranked([2], true)));
  await tick(60_000);
  expect(numbers()).toEqual([0, 1, 2, 3, 4, 5]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each([[390, 366, 2, 4], [768, 724, 2, 6], [1074, 1006, 3, 6], [1440, 1372, 4, 6]] as const)("lays out a reordered grid at %ipx", async (width, container, columns, gap) => {
  vi.stubGlobal("innerWidth", width);
  const measure = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(container);
  try {
    const data = fixture();
    for (const row of data.results) if (row.index === 5) row.tags = ["landing page"];
    await open(data);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([5, 1])));
    click(closest);
    await waitFor(() => expect(numbers()[0]).toBe(5));
    const ordered = cards();
    const size = (container - gap * (columns - 1)) / columns;
    expect(ordered.filter((card) => parseFloat(card.style.top) === 0)).toHaveLength(columns);
    for (const [index, card] of ordered.entries()) {
      expect(parseFloat(card.style.width)).toBeCloseTo(size);
      expect(parseFloat(card.style.height)).toBeCloseTo(size / (index === 0 ? 0.8 : 4 / 3));
      expect(parseFloat(card.style.left) + size).toBeLessThanOrEqual(container + 0.01);
      if (index < columns) expect(parseFloat(card.style.left)).toBeCloseTo(index * (size + gap));
    }
    expect(parseFloat(ordered[columns]!.style.top)).toBeCloseTo(size * 0.75 + gap);
  } finally { measure.mockRestore(); }
});

it("keeps a confirmed save when a slower collection refresh has the old links", async () => {
  const { client } = await open();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(ranked([4])));
  click(closest);
  await waitFor(() => expect(numbers()[0]).toBe(4));
  let resolve!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const refresh = client.refetchQueries({ queryKey: ["inspiration", id], exact: true });
  click("Save Find 4 to library");
  const saved = await screen.findByRole("link", { name: /Saved · Open Find 4/ });
  await act(async () => {
    resolve(Response.json(fixture()));
    await refresh;
  });
  expect(client.getQueryData<InspirationCollection>(["inspiration", id])?.results[4]?.savedItemId).toBe("item-4");
  expect(cards()[0]?.contains(saved)).toBe(true);
});

it("keeps the header stable and gives each single-line brief only a date and positive saves", async () => {
  const long = "A detailed visual brief ".repeat(10).trim();
  const summary = { id, createdAt: "2026-10-10", updatedAt: "2026-10-10", count: 120, brief: long, saved: 0 };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ collections: [
    summary, { ...summary, id: "ic_123456789abcdef0", brief, saved: 3, count: 3 },
  ] })));
  render(wrap(<Inspiration />));
  const heading = screen.getByRole("heading", { name: "Inspiration" });
  const input = screen.getByLabelText("Brief");
  expect(screen.getByText("Loading collections…")).toBeTruthy();
  const list = within(await screen.findByRole("list", { name: "Past collections" }));
  expect(screen.getByRole("heading")).toBe(heading);
  expect(input.closest("form")?.classList).toContain("glass-pill");
  expect(screen.queryByRole("status")).toBeNull();
  for (const [name, suffix] of [[long, ""], [brief, " · 3 saved"]] as const) {
    const tile = list.getByRole("link", { name });
    expect(within(tile).getByTitle(name).classList).toContain("truncate");
    const time = tile.querySelector("time")!;
    expect(time.dateTime).toBe(summary.createdAt);
    expect(time.parentElement?.textContent).toBe(time.textContent + suffix);
    expect(tile.textContent).toBe(name + time.textContent + suffix);
  }
});

it("mounts three lazy thumbnails, replacing one per error until the three spares run out", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ collections: [{ ...fixture(), count: 120, saved: 0 }] })));
  render(wrap(<Inspiration />));
  const tile = await screen.findByRole("link", { name: brief });
  const pictures = () => Array.from(tile.querySelectorAll("img"));
  const expectIndexes = (...indexes: number[]) => {
    expect(pictures().map((img) => img.getAttribute("src"))).toEqual(indexes.map((i) => `${root}/${i}/thumb`));
    for (const img of pictures()) {
      expect(img.getAttribute("alt")).toBe("");
      expect(img.getAttribute("loading")).toBe("lazy");
    }
  };
  expectIndexes(0, 1, 2);
  const first = pictures()[0];
  for (const spare of [3, 4, 5]) {
    fireEvent.error(pictures()[1]!);
    expectIndexes(0, spare - 1, spare);
    expect(pictures()[0]).toBe(first);
  }
  fireEvent.error(pictures()[1]!);
  expectIndexes(0, 5);
  fireEvent.error(pictures()[1]!);
  expectIndexes(0);
  fireEvent.error(first!);
  expectIndexes();
  expect(tile.firstElementChild?.classList).toContain("aspect-[4/3]");
});

it("reflows six pictures into a large left picture and stack, halves, one, then a placeholder", () => {
  const { container } = render(<Collage pictures={[0, 1, 2, 3, 4, 5, 6]} max={6}
    renderPicture={(key, fail) => <ScopedImg alt={String(key)} onError={fail} />} />);
  const grid = container.firstElementChild!;
  for (const [remaining, visible, columns, rows] of [
    [7, 6, 3, 3], [6, 6, 3, 3], [5, 3, 3, 2], [4, 3, 3, 2], [3, 3, 3, 2], [2, 2, 2, 1], [1, 1, 1, 1], [0, 0, 1, 1],
  ] as const) {
    expect(grid.children).toHaveLength(visible);
    expect(grid.classList).toContain(`grid-cols-${columns}`);
    expect(grid.classList).toContain(`grid-rows-${rows}`);
    if (!remaining) break;
    const lead = grid.firstElementChild!;
    expect(lead.classList.contains("col-span-2")).toBe(visible >= 3);
    expect(lead.classList.contains("row-span-2")).toBe(visible >= 3);
    fireEvent.error(lead.querySelector("img")!);
  }
});

it.each([320, 390])("keeps the header actions paired at %ipx, including selection and empty results", async (width) => {
  vi.stubGlobal("innerWidth", width);
  const checkRow = (left: string[]) => {
    const info = screen.getByRole("button", { name: "Collection info" });
    const row = info.parentElement;
    if (!row) throw new Error("Missing header actions");
    expect(row.classList).toContain("gap-1");
    expect(row.classList).toContain("sm:gap-2");
    expect(row.className).not.toContain("justify-between");
    const controls = within(row).getAllByRole("button");
    expect(controls.map((button) => button.getAttribute("aria-label") ?? button.textContent))
      .toEqual([...left, "Collection info", "Delete collection"]);
    expect(controls.filter((button) => button.classList.contains("max-sm:ml-auto"))).toEqual([info]);
    for (const button of controls.slice(0, left.length)) {
      expect(button.classList).toContain(width < 380 ? "max-[23.75rem]:px-1.5" : "max-sm:px-2");
    }
    if (left.length && width < 380) expect(controls[0]?.classList).toContain("max-[23.75rem]:[&>svg]:hidden");
  };
  const { unmount } = await open();
  checkRow(["Select", "Save all to a board"]);
  click("Select");
  checkRow(["Done"]);
  unmount();
  await open(fixture(0));
  checkRow([]);
});

it("opens the full brief and scrollable source reports by keyboard and restores focus", async () => {
  const data = fixture();
  data.brief = "A long visual brief with many details ".repeat(7).trim();
  data.sources.push({ source: "Sites", count: 3, status: "ok", detail: "Read successfully" },
    { source: "Slow", count: 0, status: "failed", detail: "Timed out" },
    { source: "Other", count: 0, status: "empty", detail: "Nothing matched" });
  await open(data);
  expect(screen.getByRole("heading", { name: data.brief }).classList).toContain("truncate");
  expect(screen.getByRole("link", { name: "Inspiration" }).getAttribute("href")).toBe("/inspiration");
  expect(screen.queryByText("Timed out")).toBeNull();
  const button = screen.getByRole("button", { name: "Collection info" });
  button.focus();
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Collection info" });
  expect(within(dialog).getByText(data.brief)).toBeTruthy();
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.classList).toContain("overflow-y-auto");
  const reports = within(dialog).getAllByRole("listitem");
  for (const [i, status] of ["Skipped", "3", "Failed", "No finds"].entries()) {
    const report = within(reports[i]!);
    expect(report.getByText(data.sources[i]!.source)).toBeTruthy();
    expect(report.getByText(status)).toBeTruthy();
    expect(report.getByText(data.sources[i]!.detail)).toBeTruthy();
  }
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("keeps the arrow in the bottom caption and reveals the overlay and Save on hover or visible focus only", async () => {
  await open(fixture(1));
  const card = within(cards()[0]!);
  const link = card.getByRole("link");
  const save = card.getByRole("button", { name: "Save Find 0 to library" });
  expect(link.children).toHaveLength(1);
  const picture = link.querySelector("img")!.parentElement!;
  expect(link.firstElementChild).toBe(picture);
  const caption = within(picture).getByText("Find 0").parentElement;
  if (!caption) throw new Error("Missing caption");
  expect(caption.textContent).toBe("Find 0 · Sites");
  expect(caption.classList).toContain("truncate");
  expect(caption.classList).toContain("min-w-0");
  expect(caption.parentElement?.classList).toContain("items-center");
  const arrow = caption.nextElementSibling;
  expect(arrow).toBe(picture.querySelector(".lucide-arrow-up-right"));
  expect(arrow?.classList).toContain("shrink-0");
  expect(arrow?.closest(".bottom-0.bg-linear-to-t")).toBeTruthy();
  expect(arrow?.getAttribute("aria-hidden")).toBe("true");
  const overlay = caption.closest(".absolute.inset-0")!;
  expect(overlay.classList).toContain("pointer-coarse:hidden");
  const slot = save.parentElement!;
  expect(slot.parentElement).toBe(link.parentElement);
  expect(slot.classList).toContain("absolute");
  for (const layer of [overlay, slot]) {
    expect(layer.className).not.toContain("group-focus-within:");
    for (const token of ["opacity-0", "pointer-events-none", "transition-opacity", "duration-over", "ease-out", "group-hover:opacity-100", "group-has-focus-visible:opacity-100"]) {
      expect(layer.classList).toContain(token);
    }
  }
  expect(slot.classList).toContain("group-hover:pointer-events-auto");
  expect(slot.classList).toContain("group-has-focus-visible:pointer-events-auto");
  expect(slot.classList).toContain("pointer-coarse:opacity-100");
  expect(slot.classList).toContain("pointer-coarse:pointer-events-auto");
  expect(save.classList).toContain("pointer-coarse:size-11");
  expect(save.tabIndex).toBe(0);
  save.focus();
  expect(document.activeElement).toBe(save);
  click("Select");
  expect(picture.contains(overlay)).toBe(false);
  expect(card.getByRole("button", { name: "Select Find 0" }).querySelector("span")).toBeTruthy();
});
