// Undo right after a delete, and the Recently deleted list on the canvas page, driven from the keyboard only.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => router }));

import { CanvasList } from "@/canvas/CanvasList";
import { hideToast, Toaster } from "@/library/Toast";

type Canvas = { id: string; title: string; createdAt: string; makes: number; deletedAt?: string };
const night: Canvas = { id: "night", title: "Night Drive", createdAt: "2026-12-18T01:00:00Z", makes: 2 };
const field: Canvas = { id: "field", title: "Field Notes", createdAt: "2026-11-15T12:00:00Z", makes: 0 };
const poster: Canvas = { id: "poster", title: "Poster ideas", createdAt: "2026-10-02T12:00:00Z", makes: 1 };

/** The canvases as the server holds them: a page load reads `live()`, the routes change them. */
let rows: Canvas[] = [], fail: ((method: string) => Response | null) | null = null, hold: Record<string, Promise<void>> = {};
const live = () => rows.filter((c) => !c.deletedAt);
const calls = vi.fn();
beforeEach(() => {
  rows = [night, field, poster].map((c) => ({ ...c })); fail = null; hold = {};
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET", path = url.replace("/api/w/test/", "/api/"), [, id, verb] = /^\/api\/canvases\/([^/]+)(\/restore)?$/.exec(path) ?? [], row = rows.find((c) => c.id === id);
    calls(`${method} ${url}`);
    await hold[method];
    init?.signal?.throwIfAborted();
    const failed = fail?.(method);
    if (failed) return failed;
    if (method === "GET" && path === "/api/deleted-canvases") return Response.json({ canvases: rows.filter((c) => c.deletedAt).sort((a, b) => b.deletedAt!.localeCompare(a.deletedAt!)) });
    if (!row) return new Response(null, { status: 404 });
    if (method === "DELETE") { row.deletedAt = `2026-12-2${rows.length - live().length}T12:00:00Z`; return Response.json({ deleted: id }); }
    if (method === "POST" && verb) { delete row.deletedAt; return Response.json({ canvas: row }); }
    return new Response(null, { status: 405 });
  }));
});
afterEach(() => { act(() => hideToast()); cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); window.history.replaceState(null, "", "/"); });

const page = (canRestore = true, mode: "open" | "google" = "open") => (
  <QueryClientProvider client={new QueryClient()}>
    <CanvasList initial={live().map((c) => ({ ...c, covers: [`/media/store/${c.id}.jpg`] }))} authority={{ mode, workspaceId: "test", userId: "test" }} canRestore={canRestore} /><Toaster />
  </QueryClientProvider>
);
const titles = () => screen.queryAllByRole("link").map((a) => a.getAttribute("aria-label"));
const focused = () => document.activeElement as HTMLElement;
const nameOf = (el: Element) => el.getAttribute("aria-label") ?? el.textContent ?? "";

/** Tab as a browser does it: the page may take the key (a focus trap), else focus moves to the next control. */
function tab() {
  const from = focused();
  if (!fireEvent.keyDown(from, { key: "Tab" })) return;
  const all = [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled])")];
  (all.find((el) => from === document.body || from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) ?? all[0])!.focus();
}
function tabTo(name: string) {
  for (let i = 0; i < 30 && nameOf(focused()) !== name; i++) act(tab);
  expect(nameOf(focused())).toBe(name);
}
/** Enter on the focused native button clicks it, unless something took the key. */
function enter() {
  expect(focused().tagName).toBe("BUTTON");
  if (fireEvent.keyDown(focused(), { key: "Enter" })) fireEvent.click(focused());
}
async function remove(title: string) {
  tabTo(`Delete ${title}`); enter();
  tabTo("Delete canvas"); enter();
  await waitFor(() => expect(screen.getByTestId("toast").textContent).toBe(`Deleted ${title}Undo`));
}

it("Undo right after a delete brings the same canvas back to its place, from its button or with Ctrl+Z", async () => {
  render(page());
  for (const way of ["button", "key"] as const) {
    await remove("Night Drive");
    expect([titles(), nameOf(focused())]).toEqual([["Field Notes", "Poster ideas"], "Field Notes"]);
    if (way === "button") { tabTo("Undo"); enter(); } else fireEvent.keyDown(focused(), { key: "z", ctrlKey: true });
    await waitFor(() => expect(screen.getByTestId("toast").textContent).toBe("Restored Night Drive"));
    expect(titles()).toEqual(["Night Drive", "Field Notes", "Poster ideas"]);
    expect([focused(), focused().getAttribute("href")]).toEqual([screen.getByRole("link", { name: "Night Drive" }), "/canvas/night"]);
    expect(focused().querySelector("img")?.dataset.original).toBe("/media/store/night.jpg");
  }
  expect(calls.mock.calls.flat()).toEqual(["DELETE /api/canvases/night", "POST /api/canvases/night/restore", "DELETE /api/canvases/night", "POST /api/canvases/night/restore"]);
  expect(router.refresh).toHaveBeenCalledTimes(4);
  // Nothing is left to undo.
  fireEvent.keyDown(focused(), { key: "z", ctrlKey: true });
  expect(calls).toHaveBeenCalledTimes(4);
});

it("Ctrl+Z also works from the empty title field, where focus goes after the last canvas of the list", async () => {
  render(page());
  await remove("Poster ideas");
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Canvas title" });
  expect(focused()).toBe(title);
  calls.mockClear();
  title.value = "Dra"; // the field's own undo
  expect(fireEvent.keyDown(title, { key: "z", ctrlKey: true })).toBe(true);
  expect(calls).not.toHaveBeenCalled();
  title.value = "";
  fireEvent.keyDown(title, { key: "z", ctrlKey: true });
  await waitFor(() => expect(focused()).toBe(screen.getByRole("link", { name: "Poster ideas" })));

  for (const name of ["Night Drive", "Field Notes", "Poster ideas"]) await remove(name);
  expect([titles(), focused()]).toEqual([[], title]);
  fireEvent.keyDown(title, { key: "z", metaKey: true });
  await waitFor(() => expect(focused()).toBe(screen.getByRole("link", { name: "Poster ideas" })));
  expect(titles()).toEqual(["Poster ideas"]);
});

it("offers Undo again after a failure, but not after a refusal", async () => {
  render(page());
  await remove("Field Notes");
  fail = () => new Response(null, { status: 500 });
  tabTo("Undo"); enter();
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Could not restore canvas. Try again.Undo"));
  expect(titles()).toEqual(["Night Drive", "Poster ideas"]);
  fail = null;
  tabTo("Undo"); enter();
  await waitFor(() => expect(titles()).toEqual(["Night Drive", "Field Notes", "Poster ideas"]));

  await remove("Field Notes");
  fail = () => new Response(null, { status: 403 });
  tabTo("Undo"); enter();
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Only the workspace owner can restore this canvas."));
  calls.mockClear();
  fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
  expect(calls).not.toHaveBeenCalled();
});

it("lists deleted canvases after a reload, restores each with Enter, and says when none are left", async () => {
  render(page());
  await remove("Night Drive"); await remove("Poster ideas");
  act(() => hideToast()); cleanup();

  render(page()); // the reload: only what the server holds
  expect(titles()).toEqual(["Field Notes"]);
  tabTo("Recently deleted"); enter();
  const panel = screen.getByRole("dialog", { name: "Recently deleted" });
  const list = await within(panel).findByRole("list", { name: "Recently deleted" });
  expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    expect.stringMatching(/^Poster ideasDeleted Dec 2\d, 2026, .* · 1 makeRestore$/), expect.stringMatching(/^Night DriveDeleted Dec 2\d, 2026, .* · 2 makesRestore$/),
  ]);
  tabTo("Restore Poster ideas"); enter();
  await waitFor(() => expect(nameOf(focused())).toBe("Restore Night Drive")); // the restored row is gone
  expect(screen.getByTestId("toast").textContent).toBe("Restored Poster ideas");
  enter();
  await within(panel).findByText("No deleted canvases.");
  expect(panel.contains(focused())).toBe(true);
  fireEvent.keyDown(focused(), { key: "Escape" });
  expect([screen.queryByRole("dialog"), nameOf(focused())]).toEqual([null, "Recently deleted"]);
  expect(titles()).toEqual(["Night Drive", "Field Notes", "Poster ideas"]);
  expect(live()).toHaveLength(3);
});

it("shows a failed load or restore in the list with a way to try again", async () => {
  rows[0]!.deletedAt = "2026-12-20T12:00:00Z";
  fail = () => new Response(null, { status: 500 });
  render(page());
  tabTo("Recently deleted"); enter();
  const panel = within(screen.getByRole("dialog"));
  expect(panel.getByRole("status").textContent).toBe("Loading deleted canvases…");
  expect((await panel.findByRole("alert")).textContent).toContain("Could not load deleted canvases.");
  fail = (method) => (method === "POST" ? new Response(null, { status: 403 }) : null);
  tabTo("Try again"); enter();
  await panel.findByRole("button", { name: "Restore Night Drive" });
  expect(screen.getByRole("dialog").contains(focused())).toBe(true); // so Escape still closes it
  tabTo("Restore Night Drive"); enter();
  expect((await panel.findByRole("alert")).textContent).toBe("Only the workspace owner can restore this canvas.");
  expect([nameOf(focused()), titles()]).toEqual(["Restore Night Drive", ["Field Notes", "Poster ideas"]]);
  fail = null; enter();
  await panel.findByText("No deleted canvases.");
});

it("Undo from the message while the list is open takes the canvas off the list and keeps focus in it", async () => {
  render(page());
  await remove("Night Drive");
  tabTo("Recently deleted"); enter();
  const panel = screen.getByRole("dialog");
  await within(panel).findByRole("button", { name: "Restore Night Drive" });
  tabTo("Restore Night Drive");
  fireEvent.click(screen.getByRole("button", { name: "Undo" })); // the message keeps focus where it is
  await within(panel).findByText("No deleted canvases.");
  expect([titles(), panel.contains(focused())]).toEqual([["Night Drive", "Field Notes", "Poster ideas"], true]);
  fireEvent.keyDown(focused(), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("loads the list when it is closed and opened again during a restore", async () => {
  rows[0]!.deletedAt = "2026-12-21T12:00:00Z"; rows[2]!.deletedAt = "2026-12-20T12:00:00Z";
  render(page());
  tabTo("Recently deleted"); enter();
  await screen.findByRole("button", { name: "Restore Night Drive" });
  let restored = () => {}, listed = () => {};
  hold = { POST: new Promise((done) => { restored = done; }), GET: new Promise((done) => { listed = done; }) };
  tabTo("Restore Night Drive"); enter();
  fireEvent.keyDown(focused(), { key: "Escape" });
  await act(() => new Promise((done) => setTimeout(done))); // the closed list is forgotten
  enter();
  expect(within(screen.getByRole("dialog")).getByRole("status").textContent).toBe("Loading deleted canvases…");
  await act(async () => restored());
  await waitFor(() => expect(titles()).toEqual(["Night Drive", "Field Notes"]));
  await act(async () => listed());
  const list = await screen.findByRole("list", { name: "Recently deleted" });
  expect(within(list).getAllByRole("button").map(nameOf)).toEqual(["Restore Poster ideas"]);
});

it("asks the workspace in the address with Google sign-in", async () => {
  window.history.replaceState(null, "", "/w/test/canvas");
  rows[0]!.deletedAt = "2026-12-20T12:00:00Z";
  render(page(true, "google"));
  tabTo("Recently deleted"); enter();
  await screen.findByRole("button", { name: "Restore Night Drive" });
  tabTo("Restore Night Drive"); enter();
  await screen.findByText("No deleted canvases.");
  expect(calls.mock.calls.flat().slice(0, 2)).toEqual(["GET /api/w/test/deleted-canvases", "POST /api/w/test/canvases/night/restore"]);
});

it("hides the list from people who may not delete, and a new list from the server replaces the local one", async () => {
  const view = render(page(false));
  expect(screen.queryByRole("button", { name: "Recently deleted" })).toBeNull();
  view.rerender(page());
  await remove("Field Notes");
  expect(titles()).toEqual(["Night Drive", "Poster ideas"]);
  delete rows[1]!.deletedAt; // put back elsewhere (another tab, an undone agent run), then the page refreshes
  view.rerender(page());
  expect(titles()).toEqual(["Night Drive", "Field Notes", "Poster ideas"]);
});
