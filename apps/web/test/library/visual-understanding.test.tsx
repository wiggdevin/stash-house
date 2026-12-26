import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeBoard, makeSummary, wrap } from "./_ui";

const router = vi.hoisted(() => ({ path: "/", push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => router.path, useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { searchPath } = await import("@/library/SearchBar");
const { ExactColour } = await import("@/library/ExactColour");
const { LibraryGrid } = await import("@/library/LibraryGrid");
const { Picture, usePictures } = await import("@/agent-ui/dock/Pictures");
const { Inbox, InboxCount } = await import("@/library/Inbox");
const { SmartRule, searchRule, SmartPicks, PickButtons } = await import("@/library/boards/Smart");
const { BoardManager } = await import("@/library/boards/Deletions");
const { Activity } = await import("@/app/(library)/(browse)/connect-assistant/Activity");
const { InfoPanel } = await import("@/library/InfoPanel");
const { Gallery } = await import("@/agent-ui/thread/Gallery");
const { hideToast } = await import("@/library/Toast");

const pageInfo = { total: 1, nextCursor: null };
const file = new File(["fixture"], "study.png", { type: "image/png" });
const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}));
beforeEach(() => {
  router.path = "/";
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:fixture"; static revokeObjectURL = vi.fn(); });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => { cleanup(); hideToast(); fetcher.mockReset(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const button = (name: string) => screen.getByRole("button", { name });
const boardsMenu = () => fireEvent.click(button("More"));

it("refines an existing search after composition without a model request", async () => {
  router.path = "/search";
  render(wrap(<GlobalAgentDock />));
  const input = screen.getByRole("searchbox");
  fireEvent.focus(input);
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "mist" } });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  expect(router.push).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/search?q=mist", { scroll: false }));
  fireEvent.keyDown(input, { key: "Enter" });
  expect(router.replace).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls.filter(([url]) => url.includes("/api/agent/"))).toEqual([]);
});

it("clears typed search, cancels the debounce and refocuses the field", () => {
  router.path = "/search";
  render(wrap(<GlobalAgentDock />));
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "ink" } });
  fireEvent.click(button("Clear search"));
  expect(document.activeElement).toBe(input);
  expect(input).toMatchObject({ value: "" });
  expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  expect(router.replace).toHaveBeenCalledWith("/search", { scroll: false });
});

it.each([0, 3])("only shows a nonzero Inbox count (%i)", async total => {
  fetcher.mockResolvedValue(Response.json({ entries: [], pageInfo: { ...pageInfo, total }, dismissed: 0 }));
  const { container } = render(wrap(<InboxCount />));
  await waitFor(() => expect(container.textContent).toBe(total ? String(total) : ""));
});

it("keeps only the latest pasted picture and never sends two ranking requests together", async () => {
  let first!: (r: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { first = resolve; })).mockResolvedValueOnce(Response.json({ imageQueryId: "latest_id" }));
  render(wrap(<GlobalAgentDock />));
  for (let i=0;i<2;i++) fireEvent.paste(document.body, { clipboardData: { files: [file] } });
  await waitFor(() => expect(router.push).toHaveBeenCalledWith("/search?imageQueryId=latest_id", { scroll: false }));
  await act(async () => first(Response.json({ imageQueryId: "older_id" })));
  expect(router.push).toHaveBeenCalledTimes(1);
  expect(searchPath("nearColor=abcdef&kind=image", "", "latest_id")).toBe("/search?kind=image&imageQueryId=latest_id");
});

it.each(["study.heic", "study.tif"])("shows progress, never a broken picture, while a picked %s is turned into a JPEG", async name => {
  const drawn: string[] = [], broken = () => screen.queryAllByLabelText("Picture unavailable").length + document.querySelectorAll(".lucide-image-off").length;
  vi.stubGlobal("URL", class extends URL { static createObjectURL = (f: File) => (drawn.push(f.name), `blob:${f.name}`); static revokeObjectURL = vi.fn(); });
  let converted!: (r: Response) => void, flashed = 0;
  fetcher.mockImplementation(async url => url.includes("/uploads/convert") ? new Promise<Response>(resolve => { converted = resolve; }) : Response.json({ imageQueryId: "q_1" }));
  render(wrap(<GlobalAgentDock />));
  const watch = new MutationObserver(() => { flashed += broken(); });
  watch.observe(document.body, { childList: true, subtree: true });
  fireEvent.change(screen.getByTestId("search-file"), { target: { files: [new File(["x"], name)] } });
  const slot = await screen.findByRole("button", { name: "Remove search picture" });
  await waitFor(() => expect(converted).toBeDefined());
  expect([slot.querySelectorAll("img").length, slot.querySelectorAll(".lucide-loader-circle").length, broken()]).toEqual([0, 1, 0]);
  await act(async () => converted(new Response("jpeg", { headers: { "content-type": "image/jpeg" } })));
  await waitFor(() => expect(router.push).toHaveBeenCalledWith("/search?imageQueryId=q_1", { scroll: false }));
  watch.disconnect();
  // A browser cannot draw the HEIC itself: a tag for it would fail and show the broken picture.
  expect([drawn, flashed]).toEqual([["study.jpg"], 0]);
});

it("shows an expired image instead of an empty results message", async () => {
  fetcher.mockResolvedValue(Response.json({ error: "expired" }, { status: 410 }));
  render(wrap(<LibraryGrid query={{ imageQueryId: "expired_id" }} toolbar={false} />));
  expect(await screen.findByText(/picture expired/)).toBeTruthy();
});

it("accepts only exact colours and normalizes them for ranking", () => {
  const apply = vi.fn();
  render(<ExactColour apply={apply} />);
  fireEvent.change(screen.getByLabelText(/Colour code/), { target: { value: "#ABC" } });
  expect((button("Find") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/Colour code/), { target: { value: "#ABCDEF" } });
  fireEvent.click(button("Find")); expect(apply).toHaveBeenCalledWith("abcdef");
});

it("leaves word matches in place beside a separately counted visual group", async () => {
  fetcher.mockImplementation(async url => url.includes("semantic") ? Response.json({ group: "semantic", items: [makeSummary("similar")], pageInfo: { ...pageInfo, total: 8 }, coverage: { analysed: 12, total: 12 } }) : Response.json({}));
  render(wrap(<LibraryGrid query={{ q: "mist" }} initial={{ items: [makeSummary("word")], pageInfo }} />));
  expect((await screen.findByText(/Looks or feels like it/)).textContent).toContain("8");
  expect(screen.getByTestId("grid-count").textContent).toBe("1 save");
});

it("limits pictures, isolates failures and obtains fresh handles for a reused file", async () => {
  let n = 0;
  fetcher.mockImplementation(async () => ++n === 2 ? Response.json({}, { status: 415 }) : Response.json({ attachmentId: "ia_" + n }));
  const { result } = renderHook(() => usePictures());
  act(() => result.current.add([file, ...[1,2,3,4].map(i => new File(["x"], i+".png"))]));
  await waitFor(() => expect(result.current.ready).toHaveLength(3));
  expect(result.current.entries[1]?.error).toContain("Can’t read");
  expect(result.current.blocked).toBe(true);
  act(() => result.current.remove(result.current.entries[1]!));
  act(() => result.current.sent()); act(() => result.current.add([file]));
  await waitFor(() => expect(result.current.ready[0]?.id).toBe("ia_5"));
});

it("lets go of the held copies of a refused send, and only those", async () => {
  let n = 0;
  fetcher.mockImplementation(async (_url, init) => init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ attachmentId: "ia_" + ++n }));
  const { result } = renderHook(() => usePictures());
  act(() => result.current.add([file]));
  await waitFor(() => expect(result.current.ready).toHaveLength(1));
  const sent = result.current.ready;
  act(() => result.current.sent());
  const deleted = () => fetcher.mock.calls.filter(c => c[1]?.method === "DELETE").map(c => c[0]);
  expect(deleted()).toEqual([]);
  act(() => { result.current.refused(sent); result.current.add([file]); });
  await waitFor(() => expect(result.current.ready[0]?.id).toBe("ia_2"));
  expect(deleted()).toHaveLength(1);
  expect(deleted()[0]).toContain("ia_1");
});

it("tells which pictures of a waiting send are still attached", async () => {
  let n = 0;
  fetcher.mockImplementation(async (_url, init) => init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ attachmentId: "ia_" + ++n }));
  const { result } = renderHook(() => usePictures());
  act(() => result.current.add([file, new File(["b"], "b.png")]));
  await waitFor(() => expect(result.current.ready).toHaveLength(2));
  const atSend = result.current, sent = atSend.ready;
  act(() => result.current.remove(result.current.entries[0]!));
  expect(atSend.held(sent).map(p => p.id)).toEqual([sent[1]!.id]);
});

it("stops only the conversion of the picture that is removed, and drops one that was uploaded meanwhile", async () => {
  const signals = new Map<string, AbortSignal>(), dropped: string[] = [], converted = new Map<string, () => void>(), uploaded = new Map<string, () => void>();
  fetcher.mockImplementation(async (url, init) => {
    if (init?.method === "DELETE") { dropped.push(url.split("/").at(-1)!); return Response.json({}); }
    const { name } = (init!.body as FormData).get("file") as File;
    if (init?.signal) signals.set(name, init.signal);
    if (!url.includes("/uploads/convert")) return new Promise<Response>(resolve => uploaded.set(name, () => resolve(Response.json({ attachmentId: "ia_" + name }))));
    return new Promise<Response>(resolve => converted.set(name, () => resolve(new Response("jpeg", { headers: { "content-type": "image/jpeg" } }))));
  });
  const { result } = renderHook(() => usePictures());
  act(() => result.current.add([new File(["a"], "a.heic"), new File(["b"], "b.heic")]));
  await waitFor(() => expect(converted.has("a.heic")).toBe(true));
  await act(async () => converted.get("a.heic")!());
  await waitFor(() => expect([converted.has("b.heic"), uploaded.has("a.jpg")]).toEqual([true, true]));
  act(() => result.current.remove(result.current.entries[0]!)); // a.jpg is on its way to the server
  expect([signals.get("b.heic")!.aborted, signals.get("a.jpg")?.aborted ?? false]).toEqual([false, false]);
  await act(async () => uploaded.get("a.jpg")!());
  await waitFor(() => expect(dropped).toEqual(["ia_a.jpg"]));
  await act(async () => converted.get("b.heic")!());
  await waitFor(() => expect(uploaded.has("b.jpg")).toBe(true));
  await act(async () => uploaded.get("b.jpg")!());
  await waitFor(() => expect(result.current.ready.map(p => p.id)).toEqual(["ia_b.jpg"]));
});

it("draws nothing, not a broken picture, before a picked picture has its address", () => {
  expect(renderToString(<Picture file={file} className="size-8" />)).toBe('<span class="size-8"></span>');
});

it.each(["removed", "left with the page"])("stops converting a picture that was %s, so the next one does not wait for it", async how => {
  const signals = new Map<string, AbortSignal>(), attached: string[] = [];
  // The first conversion never ends by itself. Conversions run one at a time.
  fetcher.mockImplementation(async (url, init) => {
    const { name } = (init!.body as FormData).get("file") as File;
    if (!url.includes("/uploads/convert")) { attached.push(name); return Response.json({ attachmentId: "ia_" + name }); }
    signals.set(name, init!.signal!);
    if (name === "slow.heic") return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
    return new Response("jpeg", { headers: { "content-type": "image/jpeg" } });
  });
  const first = renderHook(() => usePictures()), second = renderHook(() => usePictures());
  act(() => first.result.current.add([new File(["a"], "slow.heic")]));
  await waitFor(() => expect(signals.has("slow.heic")).toBe(true));
  act(() => second.result.current.add([new File(["b"], "next.heic")]));
  expect([signals.get("slow.heic")!.aborted, signals.has("next.heic")]).toEqual([false, false]);
  if (how === "removed") act(() => first.result.current.remove(first.result.current.entries[0]!)); else first.unmount();
  expect(signals.get("slow.heic")!.aborted).toBe(true);
  await waitFor(() => expect(second.result.current.ready).toHaveLength(1));
  expect([attached, signals.get("next.heic")!.aborted]).toEqual([["next.jpg"], false]);
});

it("omits a zero count from the Inbox heading", async () => {
  fetcher.mockResolvedValue(Response.json({ entries: [], pageInfo: { ...pageInfo, total: 0 }, dismissed: 0 }));
  render(wrap(<Inbox />));
  await screen.findByText(/No saves to sort/);
  expect(screen.getByRole("heading").textContent).toBe("Inbox");
});

it("moves focus to the next Inbox card, supports selection and undoes dismissal", async () => {
  const hidden = new Set<string>();
  fetcher.mockImplementation(async (url, init) => {
    if (init?.body) {
      const ids = JSON.parse(String(init.body)).itemIds as string[];
      ids.forEach(id => url.endsWith("undismiss") ? hidden.delete(id) : hidden.add(id));
      return Response.json({ dismissed: ids });
    }
    return Response.json({ entries: ["a","b","c"].filter(id => !hidden.has(id)).map(id => ({ item: makeSummary(id), suggestions: [] })), pageInfo, dismissed: hidden.size });
  });
  render(wrap(<Inbox />));
  const row = await screen.findByRole("article", { name: "Tile a" });
  fireEvent.keyDown(row, { key: "x" }); fireEvent.keyDown(row, { key: "ArrowDown" });
  fireEvent.keyDown(document.activeElement!, { key: "x" }); fireEvent.keyDown(document.activeElement!, { key: "d" });
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Tile c");
  await screen.findByText("Dismissed");
  expect(hidden.size).toBe(2);
  fireEvent.keyDown(document.activeElement!, { key: "u" }); await screen.findByText("Tile a");
  expect(hidden.size).toBe(0);
});

it("marks an Inbox picture that is not in the library yet, saves it and keeps the keyboard on its row", async () => {
  let saved = false;
  fetcher.mockImplementation(async (url) => {
    if (url.endsWith("/a/keep")) { saved = true; return Response.json({ item: FIXTURES.image }); }
    return Response.json({ entries: ["a", "b"].map(id => ({ item: makeSummary(id), suggestions: [], ...(id === "a" && !saved ? { unsaved: true } : {}) })), pageInfo, dismissed: 0 });
  });
  render(wrap(<Inbox />));
  expect(await screen.findAllByText("Not in your library yet")).toHaveLength(1);
  const save = button("Save to library"); save.focus(); fireEvent.click(save);
  await waitFor(() => expect(screen.queryByText("Not in your library yet")).toBeNull());
  expect(screen.queryByRole("button", { name: "Save to library" })).toBeNull();
  await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Tile a"));
});

it("loads an Inbox picture only when its row comes near the screen", async () => {
  // Covers are the saved originals, often over 10 MB each, and an Inbox page lists 100 of them.
  const cover = { media: { root: "store" as const, path: "a.png" }, width: 3504, height: 2336 };
  fetcher.mockImplementation(async () => Response.json({ entries: [{ item: makeSummary("a", { cover }), suggestions: [] }], pageInfo, dismissed: 0 }));
  render(wrap(<Inbox />));
  const row = await screen.findByRole("article", { name: "Tile a" });
  expect(row.querySelector("img")?.getAttribute("loading")).toBe("lazy");
});

it("can dismiss fifty cards by keyboard without waiting for a single response", async () => {
  const entries = Array.from({ length: 50 }, (_, i) => ({ item: makeSummary(String(i)), suggestions: [] }));
  const sent: string[] = [];
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  fetcher.mockImplementation(async (_, init) => {
    if (init?.body) {
      const ids: string[] = JSON.parse(String(init.body)).itemIds;
      sent.push(...ids);
      await slow;
      return Response.json({ dismissed: ids });
    }
    const remaining = entries.filter(e => !sent.includes(e.item.id));
    return Response.json({ entries: remaining, pageInfo: { total: remaining.length, nextCursor: null }, dismissed: sent.length });
  });
  render(wrap(<Inbox />));
  (await screen.findByText("Tile 0")).closest("article")!.focus();
  for (let i = 0; i < entries.length; i++) {
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Tile " + i);
    fireEvent.keyDown(document.activeElement!, { key: "d" });
  }
  expect(sent).toEqual(entries.map(e => e.item.id));
  expect(screen.getByText("Updating Inbox…")).toBeTruthy();
  await act(async () => release());
  expect(await screen.findByText(/No saves to sort/)).toBeTruthy();
});

it("distinguishes denied Inbox access from an empty or offline Inbox", async () => {
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 })).mockRejectedValueOnce(new TypeError("offline"));
  render(wrap(<Inbox />));
  expect(await screen.findByText(/don’t have access to Inbox/)).toBeTruthy();
  expect(screen.queryByText("Retry")).toBeNull();
  expect(screen.getByText("Back to library")).toBeTruthy();
  cleanup(); render(wrap(<Inbox />));
  expect(await screen.findByText(/Can’t reach Inbox/)).toBeTruthy();
  expect(screen.queryByText(/No saves to sort/)).toBeNull();
});

it("previews valid rules and exposes pin and exclude only on smart boards", async () => {
  const board = makeBoard("smart", "Study", { kind: "smart" });
  fetcher.mockImplementation(async url => Response.json(url.includes("/items") ? { items: [makeSummary("a")], pageInfo } : { board, rule: { q: "mist" }, pins: [], excludes: [], semantic: "none" }));
  render(wrap(<><BoardManager boards={[]} label="Your boards" /><SmartPicks id="smart"><PickButtons id="a" /></SmartPicks></>));
  fireEvent.click(await screen.findByRole("button", { name: "Pin" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.body === '{"itemId":"a","mode":"pin"}')).toBe(true));
  boardsMenu(); fireEvent.click(button("Smart board")); fireEvent.change(screen.getByLabelText("Contains words"), { target: { value: "mist" } });
  expect(await screen.findByText("1 match")).toBeTruthy();
  expect(searchRule({ q: "mist", favorite: "1" })).toBeNull();
  expect(searchRule({ q: "mist", kind: "image" })).toMatchObject({ q: "mist", kinds: ["image"] });
});

it("confirms the exact preview and can restore from history without a toast", async () => {
  const id = "bd_" + "a".repeat(32), impact = { boardIds: ["a"], subBoards: 0, removedSaves: 4, keptItems: 4, digest: "b".repeat(64) };
  fetcher.mockImplementation(async (url, init) => Response.json(url.endsWith("/undo") ? { restored: ["a"] } : String(init?.body).includes("preview") ? { impact } : { impact: { ...impact, digest: undefined }, undoId: id }));
  render(wrap(<BoardManager boards={[{ ...makeBoard("a","One"), coverUrl: null }]} label="Your boards" />));
  fireEvent.click(button("Options for One")); fireEvent.click(button("Delete board"));
  await screen.findByText(/4 items stay/); fireEvent.click(button("Delete"));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete board?" })).toBeNull());
  expect(document.activeElement).toBe(button("More"));
  boardsMenu(); fireEvent.click(button("Deleted boards")); fireEvent.click(button("Undo"));
  await screen.findByText("No deleted boards left.");
  expect(fetcher.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ boardIds: ["a"], digest: impact.digest }));
  expect(fetcher.mock.calls[2]?.[0]).toContain(id + "/undo");
});

it("expands several chat results and opens the selected picture", () => {
  const open = vi.fn(), items = ["a","b"].map(itemId => ({ itemId, title: itemId, cover: null }));
  render(wrap(<Gallery items={items} open={open} />));
  fireEvent.click(button("Expand gallery · 2"));
  fireEvent.click(button("Save to board"));
  expect(screen.getByRole("dialog", { name: "Save a to a board" })).toBeTruthy();
  fireEvent.click(button("b"));
  expect(screen.queryByRole("dialog", { name: "Save a to a board" })).toBeNull();
  fireEvent.click(button("Open"));
  expect(open).toHaveBeenCalledWith(items[1]); expect(screen.queryByRole("dialog")).toBeNull();
});

it("restores the selected assistant deletion", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ receipts: [{ id: "one", summary: "Deleted study", createdAt: new Date().toISOString(), undoneAt: null }] })).mockResolvedValueOnce(Response.json({ undone: true }));
  render(<Activity />); fireEvent.click(await screen.findByText("Undo")); await screen.findByText("Restored");
  expect(fetcher.mock.calls[1]?.[1]?.body).toBe('{"receiptId":"one"}');
});

it("marks automatic tags and requires a click to accept the suggested title", async () => {
  const item = { ...FIXTURES.image, provenance: { ...FIXTURES.image.provenance, origin: "user" as const } };
  fetcher.mockImplementation(async () => Response.json({ item, insight: { status: "pending", automatic: ["tags"], suggestedTitle: "Morning", title: item.title, tags: ["mist"], colors: [], summary: null, width: null, height: null, caption: null } }));
  render(wrap(<InfoPanel item={item} boards={[]} />)); await screen.findByText("Automatic tags");
  expect(screen.getByText("Still looking at this picture")).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1); fireEvent.click(button("Use title"));
  await waitFor(() => expect(fetcher.mock.calls[1]?.[1]?.body).toBe('{"title":"Morning"}'));
});

it("opens the small tile action menu with nonshrinking touch targets", async () => {
  vi.stubGlobal("innerWidth", 390);
  render(wrap(<LibraryGrid query={{}} initial={{ items: [makeSummary("a")], pageInfo }} toolbar={false} />));
  fireEvent.click(await screen.findByRole("button", { name: "Actions for Tile a" }));
  const dialog = screen.getByRole("dialog");
  for (const id of ["save-button","place-on-canvas"]) {
    const b = screen.getByTestId(id);
    expect(dialog.contains(b)).toBe(true);
    expect(b.parentElement!.className).toContain("min-w-11");
  }
});

it("sends an image-only turn using the handle and retains only the local file for reuse", async () => {
  const { startChat, sendTarget, getSession, __resetAgentStores } = await import("@/agent-ui/store");
  const scope = { type: "library" } as const;
  const target = sendTarget(scope);
  const id = "ia_" + "a".repeat(48);
  target.pictures = [{ id, file }];
  fetcher.mockResolvedValueOnce(new Response("", { headers: { "content-type": "application/x-ndjson" } }));
  try {
    const result = startChat(scope, "", { surface: "library", selectedNodeIds: [], itemIds: [] }, target);
    expect(result).not.toBeNull();
    await result;
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ message: "", attachments: [id] });
    expect(getSession(scope).turns[0]).toMatchObject({ role: "user", text: "", files: [file] });
  } finally { __resetAgentStores(); }
});

it("polls pending picture results instead of rendering an empty grid", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ status: "pending", code: "pending" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ items: [makeSummary("picture")], pageInfo }));
  render(wrap(<LibraryGrid query={{ imageQueryId: "pending_id" }} toolbar={false} />));
  expect(screen.getByText("Looking at this picture…")).toBeTruthy();
  expect(await screen.findByLabelText("Tile picture", {}, { timeout: 3500 })).toBeTruthy();
});

it("asks again after a conflicting deletion and only sends the replacement digest on a new click", async () => {
  const impact = { boardIds: ["a"], subBoards: 0, removedSaves: 1, keptItems: 1, digest: "c".repeat(64) };
  fetcher.mockResolvedValueOnce(Response.json({ impact }))
    .mockResolvedValueOnce(Response.json({ code: "changed" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ impact: { ...impact, removedSaves: 3, digest: "d".repeat(64) } }));
  render(wrap(<BoardManager boards={[{ ...makeBoard("a","One"), coverUrl: null }]} label="Your boards" />));
  fireEvent.click(button("Options for One")); fireEvent.click(button("Delete board"));
  await screen.findByText(/1 save on these boards/); fireEvent.click(button("Delete"));
  await screen.findByText(/3 saves on these boards/);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(screen.getByText(/boards changed/)).toBeTruthy();
});

it.each([
  { status: 200, answer: { undone: true }, text: /Restored/ },
  { status: 200, answer: { undone: false, alreadyUndone: true, outcome: "already-undone" }, text: /Restored/ },
  { status: 503, answer: { undone: false, pending: true, outcome: "pending" }, text: /Press Undo again/ },
])("handles full assistant receipts and $answer", async ({ status, answer, text }) => {
  const { AgentReceiptSchema } = await import("@stash/schema");
  const row = AgentReceiptSchema.parse({ id: "delete", runId: "run", scope: "assistant", summary: "Removed Mood", createdAt: new Date().toISOString(), changes: [{ action: "delete_board" }], undoneAt: null });
  fetcher.mockResolvedValueOnce(Response.json({ receipts: [row] })).mockResolvedValueOnce(Response.json(answer, { status }));
  render(<Activity />);
  fireEvent.click(await screen.findByText("Undo"));
  await screen.findByText(text);
  expect(!!screen.queryByText("Undo")).toBe(status === 503);
});

it("shows the reason for a refused picture", async () => {
  const { startChat, sendTarget, __resetAgentStores } = await import("@/agent-ui/store");
  const scope = { type: "library" } as const, target = sendTarget(scope);
  target.pictures = [{ id: "ia_" + "a".repeat(48), file }];
  const error = "The same image is attached twice.";
  fetcher.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
  try {
    const result = await startChat(scope, "", { surface: "library", selectedNodeIds: [], itemIds: [] }, target);
    expect(result?.notice).toBe(error);
  } finally { __resetAgentStores(); }
});

function inboxFixture(createdIds = ["fresh"]) {
  const entries = ["a","b"].map(id => ({ item: makeSummary(id), suggestions: [{ boardId: "m", title: "Mood", score: 1, reasons: [] }] }));
  const saves = ["old","fresh"].map((id,i) => ({ id, boardId: "m", itemId: entries[i]!.item.id, part: null, order: "a", note: null, savedAt: "" }));
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/api/boards") return Response.json({ boards: [makeBoard("m","Mood")] });
    if (url === "/api/saves") return Response.json(init?.method === "DELETE" ? { removed: createdIds.length } : { saves, createdIds, created: !!createdIds.length });
    if (init?.method === "POST") return Response.json({ dismissed: ["a"] });
    return Response.json({ entries, pageInfo, dismissed: 0 });
  });
  render(wrap(<Inbox />));
}
it("does not file from an empty or composing board search", async () => {
  inboxFixture();
  fireEvent.click((await screen.findAllByText("Choose board"))[0]!);
  const input = await screen.findByLabelText("Find a board");
  await screen.findByText("Mood", { selector: "button" });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.change(input, { target: { value: "Mood" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(fetcher.mock.calls.some(([u]) => u === "/api/saves")).toBe(false);
  expect(input.getAttribute("placeholder")).toMatch(/search/i);
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("Saved to Mood");
});
it("ignores Inbox shortcuts on unrelated buttons", async () => {
  inboxFixture();
  const target = await screen.findByText("Select all shown");
  target.focus();
  for (const key of ["d","1","x","b"]) fireEvent.keyDown(target, { key });
  expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("keeps filing Undo through a view change and removes only fresh saves", async () => {
  inboxFixture();
  fireEvent.click(await screen.findByText("Select all shown"));
  fireEvent.keyDown(screen.getByText(/Deselect|Clear ·/), { key: "b" });
  fireEvent.click(await screen.findByText("Mood", { selector: "button" }));
  await screen.findByText("Saved to Mood");
  fireEvent.click(screen.getByText(/Dismissed ·/));
  fireEvent.click(button("Undo Saved to Mood"));
  expect(fetcher.mock.calls.find(([,init]) => init?.method === "DELETE")?.[1]?.body).toBe('{"saveIds":["fresh"]}');
});
it("keeps the rest of an Inbox selection after acting on one save", async () => {
  inboxFixture();
  fireEvent.click(await screen.findByText("Select all shown"));
  expect(screen.getByText("Deselect 2")).toBeTruthy();
  fireEvent.click(button("Dismiss Tile a"));
  expect(screen.getByText("Deselect 1")).toBeTruthy();
  const label = await screen.findByText("Dismissed");
  expect([label.getAttribute("role"), label.closest("button")]).toEqual(["status", null]);
  expect(button("Undo Dismissed")).toBeTruthy();
});
it("keeps focus on the Inbox controls that change under it, so its shortcuts still work", async () => {
  inboxFixture();
  const all = await screen.findByRole("button", { name: "Select all shown" });
  all.focus(); fireEvent.click(all);
  expect([document.activeElement, all.textContent, all.getAttribute("aria-keyshortcuts")]).toEqual([all, "Deselect 2", "Escape"]);
  const bulk = screen.getAllByRole("button", { name: "Choose board" })[0]!;
  bulk.focus(); fireEvent.keyDown(bulk, { key: "Escape" });
  expect([document.activeElement, all.textContent]).toEqual([all, "Select all shown"]);
  fireEvent.click(all); fireEvent.keyDown(all, { key: "b" });
  expect(screen.getByRole("dialog", { name: "Choose board" })).toBeTruthy();
  fireEvent.click(await screen.findByText("Mood", { selector: "[role=dialog] button" }));
  const undo = await screen.findByRole("button", { name: "Undo Saved to Mood" });
  let removed!: (r: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { removed = resolve; }));
  undo.focus(); fireEvent.click(undo);
  expect([undo.isConnected, !!document.activeElement?.closest("[data-hotkey-boundary]")]).toEqual([false, true]);
  await act(async () => removed(Response.json({ removed: 1 })));
  const view = button("Dismissed · 0");
  view.focus(); fireEvent.click(view);
  expect(document.activeElement).toBe(button("Back to Inbox"));
});
it("keeps focus in Inbox while Retry loads", async () => {
  fetcher.mockRejectedValueOnce(new TypeError("offline")).mockImplementation(() => new Promise(() => {}));
  render(wrap(<Inbox />));
  const retry = await screen.findByRole("button", { name: "Retry" });
  retry.focus(); fireEvent.click(retry);
  await waitFor(() => expect(retry.isConnected).toBe(false));
  expect(document.activeElement?.hasAttribute("data-hotkey-boundary")).toBe(true);
});
it("renders only the Inbox row that changed", async () => {
  const seen = new Set<string>();
  const watch = (id: string) => ({ ...makeSummary(id), get title() { seen.add(id); return "Tile " + id; } });
  const client = (await import("./_ui")).qc();
  fetcher.mockImplementation(() => new Promise(() => {}));
  client.setQueryDefaults(["inbox"], { structuralSharing: false });
  client.setQueryData(["inbox", false], { entries: ["a","b","c"].map(id => ({ item: watch(id), suggestions: [] })), pageInfo, dismissed: 0 });
  render(wrap(<Inbox />, client));
  const row = screen.getByRole("article", { name: "Tile b" });
  seen.clear(); fireEvent.keyDown(row, { key: "x" });
  expect([...seen]).toEqual(["b"]);
});
it("leaves room for an Inbox title beside three suggestions and keeps their digits legible", async () => {
  const suggestions = ["One","Two","Three"].map(title => ({ boardId: title, title, score: 1, reasons: [] }));
  fetcher.mockImplementation(async () => Response.json({ entries: [{ item: makeSummary("a"), suggestions }], pageInfo, dismissed: 0 }));
  render(wrap(<Inbox />));
  const shown = (await screen.findAllByText(/^(One|Two|Three)$/)).map(el => el.closest("button")!);
  expect(shown.map(b => b.classList.contains("max-lg:hidden"))).toEqual([false, true, true]);
  expect(screen.getByRole("article").className).toContain("sm:grid-cols-[auto_auto_minmax(10rem,1fr)_auto_auto]");
  for (const b of shown) expect([...b.querySelector("kbd")!.classList].filter(c => /^(opacity|text-muted)/.test(c))).toEqual(["text-muted-foreground"]);
});
it("lists suggested boards first and files to the first match on Enter", async () => {
  const entry = { item: makeSummary("a"), suggestions: [{ boardId: "z", title: "Study zinc", score: 1, reasons: [] }] };
  fetcher.mockImplementation(async (url, init) => url === "/api/boards" ? Response.json({ boards: [makeBoard("m","Study mood"), makeBoard("z","Study zinc")] })
    : init?.method === "POST" ? Response.json({ saves: [], createdIds: [], created: false }) : Response.json({ entries: [entry], pageInfo, dismissed: 0 }));
  render(wrap(<Inbox />));
  fireEvent.click(await screen.findByRole("button", { name: "Choose board" }));
  const input = await screen.findByLabelText("Find a board");
  await waitFor(() => expect([...screen.getByRole("dialog").querySelectorAll("button")].map(b => b.textContent).filter(t => t?.startsWith("Study"))).toEqual(["Study zinc", "Study mood"]));
  fireEvent.change(input, { target: { value: "study" } }); fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByText("Already on Study zinc")).toBeTruthy();
  expect(JSON.parse(String(fetcher.mock.calls.find(([u]) => u === "/api/saves")?.[1]?.body))).toMatchObject({ boardId: "z", itemIds: ["a"] });
});
it("drops an Inbox selection that leaves the list", async () => {
  let ids = ["a","b"];
  fetcher.mockImplementation(async () => Response.json({ entries: ids.map(id => ({ item: makeSummary(id), suggestions: [] })), pageInfo, dismissed: 0 }));
  const client = (await import("./_ui")).qc();
  render(wrap(<Inbox />, client));
  fireEvent.click(await screen.findByText("Select all shown"));
  ids = ["b"];
  await act(async () => { await client.invalidateQueries({ queryKey: ["inbox"] }); });
  expect(await screen.findByText("Deselect 1")).toBeTruthy();
});
it("offers no undo for saves already on the board", async () => {
  inboxFixture([]);
  fireEvent.click((await screen.findAllByText("Mood"))[0]!);
  expect(await screen.findByText("Already on Mood")).toBeTruthy();
  expect(screen.queryByText("Undo")).toBeNull();
});

it("keeps the history entry while refining an existing search", async () => {
  router.path = "/search";
  render(wrap(<GlobalAgentDock />));
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "cloud" } });
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/search?q=cloud", { scroll: false }));
  fireEvent.submit(input.closest("form")!);
  expect(router.push).not.toHaveBeenCalled();
});

it("only refreshes pending items on visible progress, at most once a minute and never reshuffles results", async () => {
  const { useItems } = await import("@/library/queries");
  const pending = makeSummary("new", { insight: { status: "pending", automatic: [], suggestedTitle: null } });
  const initial = { items: [pending,makeSummary("old")], pageInfo };
  const counts = (pending: number) => ({ total: 10, ready: 10-pending, pending, failed: 0, unsupported: 0, partial: 0 });
  let left = 8;
  fetcher.mockImplementation(async url => Response.json(url.includes("/status") ? {
    available: true, worker: { enabled: true, running: true, catchUp: true }, model: { state: "up", checkedAt: null },
    library: counts(left), items: counts(0),
  } : { ...initial, items: [initial.items[1],{ ...pending, title: "Updated" }] }));
  const { qc } = await import("./_ui");
  const client = qc(Infinity);
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  vi.useFakeTimers();
  try {
    const { result } = renderHook(() => useItems({ nearColor: "abc123" }, initial), { wrapper: ({ children }) => wrap(children,client) });
    const pages = () => fetcher.mock.calls.filter(([u]) => u.includes("/api/items")).length;
    await tick(15000);
    left = 0; await tick(30000);
    expect(pages()).toBe(0);
    expect(fetcher.mock.calls.some(([url]) => url.includes("/status"))).toBe(true);
    await tick(20000);
    expect(pages()).toBe(1);
    expect(result.current.data?.pages[0]?.items[0]?.title).toBe("Updated");
    left = 1; await tick(30000); expect(pages()).toBe(1);
    const total = fetcher.mock.calls.length;
    vi.spyOn(document,"visibilityState","get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    await tick(60000);
    expect(fetcher.mock.calls.length).toBe(total);
  } finally {
    cleanup(); client.clear(); vi.restoreAllMocks(); vi.useRealTimers();
    fireEvent(document, new Event("visibilitychange"));
  }
});

it("keeps a saved multi-kind rule and avoids double-counting overlapping results", async () => {
  const board = makeBoard("smart", "Study", { kind: "smart" });
  const page = { items: [makeSummary("same")], pageInfo };
  fetcher.mockImplementation(async url => Response.json(url.includes("/smart") ? { board, rule: { kinds: ["image","gif"], semantic: "mist" }, pins: [], excludes: [], semantic: "ready" }
    : url.includes("semantic") ? { group: "semantic", ...page, coverage: { analysed: 1, total: 1 } } : page));
  render(wrap(<SmartRule id="smart" open close={vi.fn()} />));
  const kind = await screen.findByLabelText(/^Kind/);
  fireEvent.change(kind,{ target: { value: "image,gif" } });
  expect((kind as HTMLSelectElement).value).toBe("image,gif");
  await screen.findByText(/1 match/);
  expect(screen.queryByText(/before pins/)).toBeNull();
});

it("merges deletion receipts across tabs, drops stale ones and explains dismissal", async () => {
  const { BoardHistory, useBoardRecovery } = await import("@/library/boards/Deletions");
  const { qc } = await import("./_ui");
  const client = qc(), { result } = renderHook(useBoardRecovery, { wrapper: ({ children }) => wrap(children,client) });
  const { key, record } = result.current;
  const entry = (c: string) => ({ id: "bd_" + c.repeat(32), title: "Board " + c });
  localStorage.setItem(key, JSON.stringify([entry("a")]));
  act(() => record(entry("b")));
  render(wrap(<BoardHistory />));
  fireEvent.click(button("Deleted boards"));
  expect(screen.getByText("Board a")).toBeTruthy();
  localStorage.setItem(key, JSON.stringify([entry("c"),entry("a")]));
  fireEvent(window, new StorageEvent("storage", { key }));
  expect(screen.queryByText("Board b")).toBeNull();
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 404 })).mockResolvedValueOnce(Response.json({}, { status: 409 }));
  fireEvent.click(screen.getAllByText("Undo")[0]!);
  await waitFor(() => expect(screen.queryByText("Board c")).toBeNull());
  fireEvent.click(button("Undo"));
  await screen.findByText(/changed/i);
  fireEvent.click(button("Dismiss Board a"));
  expect(screen.getByText("No deleted boards left.")).toBeTruthy();
});
it("still lists a deletion whose receipt could not be stored", async () => {
  const { BoardHistory, useBoardRecovery } = await import("@/library/boards/Deletions");
  const { qc } = await import("./_ui");
  const client = qc(), { result } = renderHook(useBoardRecovery, { wrapper: ({ children }) => wrap(children, client) });
  const { key, record, dismiss } = result.current;
  const entry = (c: string) => ({ id: "bd_" + c.repeat(32), title: "Board " + c });
  localStorage.setItem(key, JSON.stringify([entry("a")]));
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  try {
    act(() => record(entry("b")));
    render(wrap(<BoardHistory />));
    fireEvent.click(button("Deleted boards"));
    expect([screen.getByText("Board a"), screen.getByText("Board b")]).toHaveLength(2);
  } finally { full.mockRestore(); }
  act(() => dismiss(entry("a").id));
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([entry("b")]);
  act(() => dismiss(entry("b").id));
});
it("shows and keeps what another tab records while this one cannot store its own receipts", async () => {
  const { BoardHistory, useBoardRecovery } = await import("@/library/boards/Deletions");
  const { qc } = await import("./_ui");
  const client = qc(), { result } = renderHook(useBoardRecovery, { wrapper: ({ children }) => wrap(children, client) });
  const { key, record, dismiss } = result.current;
  const entry = (c: string) => ({ id: "bd_" + c.repeat(32), title: "Board " + c });
  localStorage.setItem(key, JSON.stringify([entry("a")]));
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  try { act(() => { record(entry("b")); dismiss(entry("a").id); }); } finally { full.mockRestore(); }
  localStorage.setItem(key, JSON.stringify([entry("c"), entry("a")]));
  render(wrap(<BoardHistory />));
  fireEvent.click(button("Deleted boards"));
  expect([screen.queryByText("Board a"), screen.getByText("Board b"), screen.getByText("Board c")].map(Boolean)).toEqual([false, true, true]);
  act(() => record(entry("d")));
  expect(JSON.parse(localStorage.getItem(key)!).map((e: { title: string }) => e.title).sort()).toEqual(["Board b", "Board c", "Board d"]);
  act(() => { for (const c of "bcd") dismiss(entry(c).id); });
});

it("checks board page impact and confirms using its digest", async () => {
  const { BoardTools } = await import("@/library/boards/BoardTools");
  const impact = { boardIds: ["one","two"], subBoards: 1, removedSaves: 5, keptItems: 3, digest: "a".repeat(64) };
  fetcher.mockImplementation(async () => Response.json({ impact, undoId: "bd_" + "a".repeat(32) }));
  render(wrap(<BoardTools board={makeBoard("one","Root")} canDelete />));
  fireEvent.click(button("More board actions"));
  fireEvent.click(button("Delete board"));
  await screen.findByText(/2 boards will be deleted/);
  expect(screen.getByText(/3 items stay/)).toBeTruthy();
  fireEvent.click(button("Delete"));
  await waitFor(() => expect(fetcher.mock.calls.filter(([url]) => url === "/api/boards/deletions")[1]?.[1]?.body).toBe(JSON.stringify({ boardIds: ["one"], digest: impact.digest })));
});
it("hides owner controls and assistant activity without permission", async () => {
  const { AgentCapabilityProvider } = await import("@/agent-ui/capabilities");
  render(wrap(<AgentCapabilityProvider capabilities={{ agent: false, generation: false, authorityKey: "member" }}>
    <BoardManager boards={[{ ...makeBoard("a","One"), coverUrl: null }]} label="Your boards" />
  </AgentCapabilityProvider>));
  boardsMenu();
  expect(button("Smart board")).toBeTruthy();
  expect(screen.queryByText("Select boards")).toBeNull();
  expect(screen.queryByLabelText("Options for One")).toBeNull();
  expect(screen.queryByText("Assistant activity")).toBeNull();
  cleanup();
  render(wrap(<BoardManager boards={[]} label="Your boards" />));
  boardsMenu();
  expect(screen.getByRole("link", { name: "Assistant activity" }).getAttribute("href")).toBe("/connect-assistant#activity");
});
it("checks only selected board thumbnails", () => {
  render(wrap(<BoardManager boards={[{ ...makeBoard("a","One"), coverUrl: null }]} label="Your boards" />));
  boardsMenu(); fireEvent.click(button("Select boards"));
  const choice = button("Select One");
  expect(document.activeElement).toBe(choice);
  expect(choice.querySelector(".lucide-check")).toBeNull();
  fireEvent.click(choice);
  expect(choice.querySelector(".lucide-check")).toBeTruthy();
  expect(choice.className).toContain("aspect-[4/3]");
  expect(button("Delete 1")).toBeTruthy();
  fireEvent.click(button("Cancel"));
  expect(document.activeElement).toBe(button("More"));
});
it("keeps focus on a board tile when its options close or start a selection", () => {
  render(wrap(<BoardManager boards={["One","Two"].map(t => ({ ...makeBoard(t,t), coverUrl: null }))} label="Sub-boards" />));
  fireEvent.click(button("Options for Two"));
  const select = button("Select");
  select.focus(); fireEvent.keyDown(select, { key: "Escape" });
  expect(document.activeElement).toBe(button("Options for Two"));
  fireEvent.click(button("Options for Two")); fireEvent.click(button("Select"));
  expect(document.activeElement).toBe(button("Select Two"));
  fireEvent.click(button("Cancel"));
  expect(document.activeElement).toBe(button("Select boards"));
});
it("names smart boards on their tiles", () => {
  render(wrap(<BoardManager boards={[{ ...makeBoard("a","One",{ kind: "smart" }), coverUrl: null }, { ...makeBoard("b","Two",{ itemCount: 1 }), coverUrl: null }]} label="Your boards" />));
  expect(screen.getAllByTestId("board-tile").map(t => t.getAttribute("aria-label"))).toEqual(["One, 0 items, smart board", "Two, 1 item"]);
});
it("ignores empty entries in comma-separated smart rules", async () => {
  fetcher.mockImplementation(async () => Response.json({ items: [], pageInfo: { ...pageInfo, total: 0 } }));
  render(wrap(<SmartRule open close={vi.fn()} />));
  fireEvent.change(screen.getByLabelText("Board name"), { target: { value: "Study" } });
  fireEvent.change(screen.getByLabelText(/^Tags/), { target: { value: "mist, ," } });
  const create = button("Create smart board") as HTMLButtonElement;
  expect(create.disabled).toBe(false);
  fireEvent.click(create);
  await waitFor(() => expect(fetcher.mock.calls.find(([, init]) => init?.method === "POST")?.[1]?.body).toBe('{"title":"Study","rule":{"tags":["mist"]}}'));
});

it("moves the dock aside for a gallery, collapses when narrow and restores the trigger", () => {
  const items = ["a","b"].map(itemId => ({ itemId, title:itemId, cover:null }));
  vi.stubGlobal("innerWidth",1440);
  render(wrap(<aside data-dock-view="thread"><Gallery items={items} open={vi.fn()} /></aside>));
  const toggle = button("Expand gallery · 2"), dock = toggle.closest("aside")!;
  toggle.focus(); fireEvent.click(toggle);
  expect(screen.getByText("1 of 2")).toBeTruthy();
  expect(dock.dataset.gallery).toBe("beside");
  vi.stubGlobal("innerWidth",390); fireEvent(window,new Event("resize"));
  expect(dock.dataset.gallery).toBe("hidden");
  fireEvent.click(button("Close"));
  expect(dock.dataset.gallery).toBeUndefined();
  expect(document.activeElement).toBe(toggle);
});
it("uses the current theme for the existing Ask icon", async () => {
  const { MatrixMark } = await import("@/agent-ui/dock/MatrixMark");
  render(<MatrixMark pattern="idle" reduced />);
  expect(screen.getByTestId("agent-mark").querySelector("circle")!.getAttribute("fill")).toBe("currentColor");
});
it("shows upload status and a removable error icon for damaged pictures", async () => {
  const { Attach, PictureStrip } = await import("@/agent-ui/dock/Pictures");
  function Draft() { const p = usePictures(); return <><Attach pictures={p} /><PictureStrip pictures={p} /></>; }
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 415 }));
  render(<Draft />);
  fireEvent.change(screen.getByTestId("agent-attachment-file"), { target: { files: [file] } });
  expect(screen.getByText(/Uploading/)).toBeTruthy();
  expect((await screen.findByRole("alert")).textContent).toContain("damaged or unsupported");
  expect(document.querySelector(".lucide-image-off")).toBeTruthy();
  fireEvent.click(button("Remove study.png"));
  expect(screen.queryByRole("alert")).toBeNull();
});
it("offers a fresh image picker for expired queries and clear search for no matches", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ error: "expired" }, { status: 410 }));
  render(wrap(<LibraryGrid query={{ imageQueryId: "expired_id" }} toolbar={false} />));
  await screen.findByText("Add picture");
  expect(screen.queryByText("Retry")).toBeNull();
  cleanup();
  render(wrap(<LibraryGrid query={{ q: "mist" }} initial={{items: [],pageInfo:{...pageInfo,total:0}}} />));
  expect(button("Clear search")).toBeTruthy();
});
it("shows a neutral picker and removable colour filter", () => {
  render(wrap(<><ExactColour apply={vi.fn()} /><LibraryGrid query={{ nearColor: "abcdef" }} initial={{items: [],pageInfo}} /></>));
  expect((screen.getByLabelText("Pick a colour") as HTMLInputElement).value).toBe("#7b7b7b");
  expect(screen.getByLabelText(/Colour code/)).toBeTruthy();
  fireEvent.click(button("Colour"));
  fireEvent.click(button("Remove colour #abcdef"));
  expect(router.push).toHaveBeenCalledWith("/", { scroll: false });
});

const initialImpact = { boardIds: ["a"], subBoards: 0, removedSaves: 1, keptItems: 1, digest: "c".repeat(64) };
function startDeletion() {
  render(wrap(<BoardManager boards={[{ ...makeBoard("a","One"), coverUrl: null }]} label="Your boards" />));
  fireEvent.click(button("Options for One"));
  fireEvent.click(button("Delete board"));
}
it.each(["preview", "delete"])("stops on a too-large %s without offering to confirm again", async stage => {
  if (stage === "delete") fetcher.mockResolvedValueOnce(Response.json({ impact: initialImpact }));
  fetcher.mockResolvedValueOnce(Response.json({ code: "too_large", impact: initialImpact }, { status: 413 }));
  startDeletion();
  if (stage === "delete") { await screen.findByText(/1 save on these boards/); fireEvent.click(button("Delete")); }
  expect(await screen.findByText(/too large to delete safely in one go. Nothing was deleted/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(stage === "delete" ? 2 : 1);
});
it("reconfirms the updated impact returned with a change", async () => {
  const impact = { ...initialImpact, removedSaves: 9, keptItems: 6, digest: "e".repeat(64) };
  fetcher.mockResolvedValueOnce(Response.json({ impact: initialImpact }))
    .mockResolvedValueOnce(Response.json({ code: "changed", impact }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ impact, undoId: "bd_" + "e".repeat(32) }));
  startDeletion();
  await screen.findByText(/1 save on these boards/); fireEvent.click(button("Delete"));
  await screen.findByText(/All 6 items stay/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  fireEvent.click(button("Delete"));
  await waitFor(() => expect(fetcher.mock.calls[2]?.[1]?.body).toBe(JSON.stringify({ boardIds: ["a"], digest: impact.digest })));
});
it("explains a re-created item in board history", async () => {
  const { BoardHistory, useBoardRecovery } = await import("@/library/boards/Deletions");
  const { result } = renderHook(useBoardRecovery, { wrapper: ({ children }) => wrap(children) });
  localStorage.setItem(result.current.key, JSON.stringify([{ id: "bd_" + "c".repeat(32), title: "Drafts" }]));
  fetcher.mockResolvedValueOnce(Response.json({ code: "conflict", conflicts: [{ code: "dependency_missing", message: "item x of save s was deleted and made again after this change" }] }, { status: 409 }));
  const { Toaster } = await import("@/library/Toast");
  render(wrap(<><BoardHistory /><Toaster /></>));
  fireEvent.click(button("Deleted boards")); fireEvent.click(button("Undo"));
  await screen.findByText(/item was re-created/);
  expect(screen.queryByTestId("toast")).toBeNull();
  fireEvent.click(button("Dismiss Drafts"));
});

const ranked = (id: string, nextCursor: string | null) => Response.json({
  group: "semantic", items: [makeSummary(id)], pageInfo: { total: 2, nextCursor }, coverage: { analysed: 2, total: 2 },
});
const expireRanking = () => fetcher.mockResolvedValueOnce(ranked("first", "r1.old"))
  .mockResolvedValueOnce(Response.json({ code: "cursor_expired" }, { status: 410 }))
  .mockResolvedValueOnce(ranked("first", "r1.new")).mockResolvedValueOnce(ranked("next", null));
it.each([{ nearColor: "abc123" }, { imageQueryId: "picture_id" }])("resumes an expired ranking under existing results %o", async query => {
  const { useItems } = await import("@/library/queries");
  const client = (await import("./_ui")).qc();
  expireRanking();
  const { result } = renderHook(() => useItems(query), { wrapper: ({ children }) => wrap(children, client) });
  await waitFor(() => expect(result.current.hasNextPage).toBe(true));
  const first = result.current.data?.pages[0];
  await act(async () => { await result.current.fetchNextPage(); });
  await waitFor(() => expect(result.current.data?.pages[1]?.items[0]?.id).toBe("next"));
  expect(result.current.data?.pages[0]).toBe(first);
  expect(fetcher.mock.calls[2]?.[0]).not.toContain("cursor");
  expect(fetcher.mock.calls[3]?.[0]).toContain("cursor=r1.new");
});
it("recovers a related ranking without replacing the first tile", async () => {
  const { RelatedMatches } = await import("@/library/RelatedMatches");
  expireRanking();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.includes("/api/search/semantic") ? fetcher(url, init) : Response.json({ favorites: [] }));
  render(wrap(<RelatedMatches query={{ q: "warm" }} />));
  const first = await screen.findByLabelText("Tile first");
  fireEvent.click(button("More like this"));
  await screen.findByLabelText("Tile next");
  expect(screen.getByLabelText("Tile first")).toBe(first);
});
it("renders nothing when no picture is related", async () => {
  const { RelatedMatches } = await import("@/library/RelatedMatches");
  fetcher.mockImplementation(async () => Response.json({ group: "semantic", items: [], pageInfo: { ...pageInfo, total: 0 }, coverage: { analysed: 12, total: 12 } }));
  const { container } = render(wrap(<RelatedMatches query={{ q: "warm" }} />));
  expect(screen.getByText("Looking for similar pictures…")).toBeTruthy();
  await waitFor(() => expect(container.childElementCount).toBe(0));
});
it("retries pending facets using just one ranking", async () => {
  const { useFacets } = await import("@/library/pills/use-pills");
  const client = (await import("./_ui")).qc();
  fetcher.mockResolvedValueOnce(Response.json({ code: "pending" }, { status: 202, headers: { "Retry-After": "0.25" } }))
    .mockResolvedValueOnce(Response.json({ total: 8, kinds: [], sources: [], colors: [], boards: [], made: 0, favorites: 0 }));
  const { result } = renderHook(() => useFacets({ imageQueryId: "picture_id", nearColor: "abcdef" }), { wrapper: ({ children }) => wrap(children, client) });
  await waitFor(() => expect(result.current.data?.total).toBe(8));
  expect(fetcher.mock.calls[0]?.[0]).toContain("imageQueryId=picture_id");
  expect(fetcher.mock.calls[0]?.[0]).not.toContain("nearColor");
});
it("lets a missing search picture be replaced", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ code: "not_found" }, { status: 404 }));
  render(wrap(<LibraryGrid query={{ imageQueryId: "missing_id" }} toolbar={false} />));
  await screen.findByRole("button", { name: "Add picture" });
});
it("honours the writable flag and smart kind independently", async () => {
  const { useUserBoards } = await import("@/library/queries");
  const client = (await import("./_ui")).qc();
  fetcher.mockResolvedValueOnce(Response.json({ boards: [
    { ...makeBoard("locked","Locked"), writable: false }, makeBoard("smart","Smart",{ kind: "smart" }), makeBoard("writable","Writable"),
  ] }));
  const { result } = renderHook(useUserBoards, { wrapper: ({ children }) => wrap(children, client) });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.map(b => b.id)).toEqual(["writable"]);
});

it("leaves tiles in place and offers Retry when renewing a ranking fails", async () => {
  const { RelatedMatches } = await import("@/library/RelatedMatches");
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.includes("/api/search/semantic") ? fetcher(url, init) : Response.json({ favorites: [] }));
  fetcher.mockResolvedValueOnce(ranked("older", "r1.old"))
    .mockResolvedValueOnce(Response.json({ code: "cursor_expired" }, { status: 410 }))
    .mockResolvedValueOnce(Response.json({}, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ code: "cursor_expired" }, { status: 410 }))
    .mockResolvedValueOnce(ranked("newer", null));
  render(wrap(<RelatedMatches query={{ q: "warm" }} />));
  const first = await screen.findByLabelText("Tile older");
  fireEvent.click(button("More like this"));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByLabelText("Tile newer");
  expect(screen.getByLabelText("Tile older")).toBe(first);
});
