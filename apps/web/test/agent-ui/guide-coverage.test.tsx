// @vitest-environment jsdom
/** Every button in the chat header and in the two selection bars must be named in the agent's guide. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ItemsPage, Save } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APP_GUIDE } from "../../../../packages/agent/src/app-guide";
import { ThreadHeader, type ChatController } from "@/agent-ui/ChatPanel";
import { summaryFromItem } from "@/canvas/summary";
import { LibraryGrid } from "@/library/LibraryGrid";
import { clearSelection, toggleSelected } from "@/library/stores";
import { makeBoard, qc, wrap } from "../library/_ui";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, ...p }: Record<string, unknown>) => <a {...p} /> }));
vi.mock("@/kinds/registry", () => ({ KIND_RENDERERS: { image: { Card: () => null } } }));
vi.mock("@/favorites/FavoriteButton", () => ({ FavoriteButton: () => null }));
vi.mock("@/library/PlaceOnCanvas", () => ({ PlaceOnCanvasButton: () => null }));

const guide = (topic: "chat-controls" | "selecting") => APP_GUIDE[topic].lines.map((l) => l.text).join("\n");
/** The word a user sees: the button's text, else its tooltip, else its label; without its state or count. */
const nameOf = (el: Element, tooltip = false) =>
  ((tooltip && el.getAttribute("title")) || el.textContent?.trim() || el.getAttribute("title") || el.getAttribute("aria-label") || "(unnamed button)")
    .replace(/: (on|off)$/, "").replace(/ \d+( items?)?$/, "").replace(/…$/, "").trim();
const controls = (root: ParentNode) => [...root.querySelectorAll('button, a, [role="button"]')];
const unnamed = (names: Iterable<string>, text: string) => [...names].filter((n) => !new RegExp(`(^|[^\\w])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w]|$)`).test(text));

const board = makeBoard("b_source", "Studio picks", { itemCount: 2 });
const saves: Save[] = [0, 1].map((n) => ({ id: `save-${n}`, itemId: `item-${n}`, part: null, boardId: board.id, order: `a${n}`, note: null, savedAt: "2026-12-10" }));
const items = saves.map((s) => ({ ...summaryFromItem(FIXTURES.image), id: s.itemId, title: s.itemId, origin: "user" as const }));
const page: ItemsPage = { items, pageInfo: { nextCursor: null, total: items.length } };

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/saves?boardId=")) return Response.json({ saves });
    if (url.startsWith("/api/items?")) return Response.json(page);
    if (url.startsWith("/api/boards")) return Response.json({ boards: [board] });
    return Response.json({});
  }));
});
afterEach(() => { cleanup(); clearSelection(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function headerNames(): Set<string> {
  const names = new Set<string>();
  for (const on of [true, false]) for (const view of ["thread", "history"] as const) {
    const ctl = { threadTitle: "Moodboard help", view } as ChatController, toggle = { on, toggle: vi.fn() };
    const { container, unmount } = render(<ThreadHeader scope={{ type: "canvas", canvasId: "c1" }} title="Canvas" ctl={ctl} onNew={vi.fn()} onCollapse={vi.fn()} follow={toggle} autonomy={toggle} pin={{ pinned: on, toggle: vi.fn(), switchEdge: vi.fn() }} />);
    const found = controls(container);
    expect(found).toHaveLength(5);
    const action = view === "history" ? "Back to chat" : "Switch chat";
    const title = screen.getByRole("button", { name: `Moodboard help, Canvas: ${action.toLowerCase()}` });
    expect(title).toBe(screen.getByTestId("agent-thread-title"));
    for (const el of found) names.add(el === title ? action : nameOf(el));
    const more = screen.getByTestId("agent-more");
    expect(more.getAttribute("aria-description")).toBe(on ? "Autonomous mode on" : null);
    fireEvent.click(more);
    const rows = controls(screen.getByTestId("agent-more-options"));
    expect(rows).toHaveLength(4);
    for (const row of rows.slice(0, 2)) {
      expect(row.getAttribute("aria-pressed")).toBe(String(on));
      expect(row.lastElementChild?.textContent).toBe(on ? "On" : "Off");
    }
    expect(rows[2]?.previousElementSibling).toBe(screen.getByRole("separator"));
    for (const el of rows) names.add(nameOf(el).replace(/ (On|Off)$/, ""));
    fireEvent.keyDown(more, { key: "Escape" });
    expect(screen.queryByTestId("agent-more-options")).toBeNull();
    unmount();
  }
  return names;
}

it("the guide names every button in the chat header", () => {
  const names = headerNames();
  expect([...names].sort()).toEqual(expect.arrayContaining(["Autonomous mode", "Switch chat", "Back to chat", "Follow agent", "New chat"]));
  expect(unnamed(names, guide("chat-controls"))).toEqual([]);
});

it("a button without a guide line is caught", () => {
  const { container } = render(<div><button title="Share chat: on" /><button>Archive 3 items</button><button /></div>);
  expect(unnamed(controls(container).map((el) => nameOf(el, true)), guide("chat-controls"))).toEqual(["Share chat", "Archive", "(unnamed button)"]);
});

const barNames = () => within(screen.getByTestId("selection-bar")).getAllByRole("button").map(el => nameOf(el));
function moreNames() {
  fireEvent.click(within(screen.getByTestId("selection-bar")).getByRole("button", { name: "More" }));
  return controls(screen.getByRole("dialog", { name: "Selection actions" })).map(el => nameOf(el));
}

it("the guide names every button in the library's selection bar", async () => {
  render(wrap(<LibraryGrid query={{}} initial={page} />, qc(60_000)));
  fireEvent.click(screen.getByTestId("grid-settings"));
  const multi = screen.getByTestId("grid-select");
  expect(guide("selecting")).toContain(multi.querySelector("span")!.textContent!);
  fireEvent.click(multi);
  const names = new Set(barNames());
  act(() => toggleSelected(items[0]!.id));
  await waitFor(() => expect(screen.getByTestId("selection-bar").textContent).toContain("1 selected"));
  expect(barNames()).toEqual(["Ask", "Canvas", "Save", "More", "Cancel"]);
  for (const n of [...barNames(), ...moreNames()]) names.add(n);
  expect([...names].sort()).toEqual(["Ask", "Cancel", "Canvas", "More", "Remix", "Save", "Setup"]);
  expect(unnamed(names, guide("selecting"))).toEqual([]);
});

it("the guide names every button of a board's selection", async () => {
  render(wrap(<LibraryGrid query={{ board: board.id }} writableBoard={board} initial={page} />, qc(60_000)));
  const select = screen.getByRole("button", { name: "Select" });
  const names = new Set([nameOf(select)]);
  fireEvent.click(select);
  expect(select.getAttribute("aria-pressed")).toBe("true");
  const bar = within(screen.getByRole("group", { name: "Board selection" }));
  const all = await bar.findByRole("button", { name: "Select all 2" });
  for (const n of barNames()) names.add(n);
  fireEvent.click(all);
  await bar.findByRole("button", { name: "Clear all" });
  expect(barNames()).toEqual(["Clear all", "Ask", "Canvas", "More", "Cancel"]);
  for (const n of [...barNames(), ...moreNames()]) names.add(n);
  expect([...names].sort()).toEqual(["Ask", "Cancel", "Canvas", "Clear all", "Copy", "Delete everywhere", "More", "Move", "Remix", "Remove", "Save to", "Select", "Select all", "Setup"]);
  expect(unnamed(names, guide("selecting"))).toEqual([]);
});

it("the guide names the button a board's selection shows when its saves cannot be loaded", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.startsWith("/api/saves?boardId=") ? Response.json({ error: "down" }, { status: 500 }) : Response.json(url.startsWith("/api/items?") ? page : { boards: [board] }))));
  render(wrap(<LibraryGrid query={{ board: board.id }} writableBoard={board} initial={page} />, qc(60_000)));
  fireEvent.click(screen.getByRole("button", { name: "Select" }));
  await screen.findByRole("button", { name: "Refresh board" });
  expect(barNames()).toContain("Refresh board");
  expect(unnamed(barNames(), guide("selecting"))).toEqual([]);
});
