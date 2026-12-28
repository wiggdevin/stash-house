import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { __resetAgentStores, closeLibraryDock, openLibraryDock } from "@/agent-ui/store";
import { searchColour } from "@/library/SearchBar";
import { SelectionBar } from "@/library/SelectionBar";
import { clearSelection, toggleSelectMode } from "@/library/stores";
import { fixture, json, mockFetch, ndjson } from "../agent/ui/helpers";
import { wrap } from "./_ui";

const nav = vi.hoisted(() => ({ path: "/", params: "", push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => nav, usePathname: () => nav.path, useSearchParams: () => new URLSearchParams(nav.params),
}));

const input = () => screen.getByRole<HTMLTextAreaElement>("searchbox");
const enter = (options = {}) => fireEvent.keyDown(input(), { key: "Enter", ...options });
function type(value: string) {
  act(() => input().focus());
  fireEvent.change(input(), { target: { value } });
}
const tree = (agent = true) => wrap(
  <AgentCapabilityProvider initial={{ agent, generation: false, authorityKey: null }}><GlobalAgentDock /></AgentCapabilityProvider>
);
const mount = (agent = true) => render(tree(agent));
let requests: ReturnType<typeof mockFetch>;
const chats = () => requests.find("POST", "/api/agent/chat");
beforeEach(() => {
  vi.clearAllMocks();
  nav.path = "/"; nav.params = "";
  localStorage.clear(); __resetAgentStores();
  requests = mockFetch({
    "GET /api/boards/board_1": () => json({ board: { title: "Study" } }),
    "GET /api/searches/recent": () => json({ searches: [] }),
    "POST /api/searches/recent": () => json({ searches: [] }),
    "POST /api/agent/attachments": () => json({ attachmentId: "attachment_1" }),
    "POST /api/image-queries": () => json({ imageQueryId: "picture_1" }),
    "GET /api/agent/models": () => json({ models: [] }),
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")),
  });
});
afterEach(() => {
  cleanup(); clearSelection(); __resetAgentStores(); localStorage.clear();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it.each([
  ["#f0A", "ff00aa"], [" #ABC ", "aabbcc"], ["#fACade", "facade"], ["#A1B2C3", "a1b2c3"],
  ["a1b2c3", "a1b2c3"], ["123456", "123456"], ["decade", undefined], ["facade", undefined],
  ["abc", undefined], ["a1b", undefined], ["#abcd", undefined], ["#ff0022ff", undefined], ["#ffg", undefined],
])("interprets %s", (value, expected) => expect(searchColour(value)).toBe(expected));

it("uses the same swatch for hex recents and the field, leaving text searches with a magnifier", async () => {
  mockFetch({ "GET /api/searches/recent": () => json({ searches: [{ q: "#FA3", at: "now" }, { q: "facade", at: "then" }] }) });
  mount();
  const leading = () => input().parentElement!.firstElementChild!;
  const fill = (slot: Element) => slot.querySelector<HTMLElement>("span[style]")?.style.backgroundColor;
  act(() => input().focus());
  const recent = await screen.findByTestId("recent-search-#FA3");
  expect(fill(recent)).toBe("rgb(255, 170, 51)");
  expect(screen.getByTestId("recent-search-facade").querySelector(".lucide-search")).toBeTruthy();
  type("#FA3");
  expect(fill(leading())).toBe(fill(recent));
  expect(leading().querySelector(".lucide-search")).toBeNull();
  type("facade");
  expect(leading().querySelector(".lucide-search")).toBeTruthy();
  expect(fill(leading())).toBeUndefined();
});

it.each(["bottom", "side"])("replaces hidden search and clears floating chat and a %s pin", async edge => {
  vi.stubGlobal("innerWidth", 1440);
  mount();
  const stack = screen.getByTestId("agent-dock-stack");
  expect(stack.style.bottom).toContain("var(--library-bottom)");
  act(() => toggleSelectMode());
  render(wrap(<SelectionBar label="Library selection" selectAll={vi.fn()}>{null}</SelectionBar>));
  const bar = screen.getByTestId("selection-bar");
  expect(stack.closest("[inert]")).toBeTruthy();
  expect(bar.parentElement!.classList.contains("bottom-[var(--library-bottom)]")).toBe(true);
  vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 56));
  act(() => openLibraryDock(null));
  expect(stack.closest("[inert]")).toBeNull();
  expect(stack.style.bottom).toBe("calc(var(--library-bottom) + 64px)");
  if (edge === "bottom") fireEvent.click(await screen.findByTestId("agent-more"));
  fireEvent.click(await screen.findByTestId(edge === "side" ? "agent-pin" : "agent-pin-other"));
  expect(screen.getByTestId("agent-dock").dataset.dockReserve).toBe(edge);
  const root = document.documentElement.style;
  expect(root.getPropertyValue("--dock-bottom")).toBe(edge === "bottom" ? "min(52dvh, 480px)" : "");
  expect(root.getPropertyValue("--dock-side")).toBe(edge === "side" ? "400px" : "");
  fireEvent.click(screen.getByTestId("agent-pin"));
  expect(root.getPropertyValue("--dock-bottom")).toBe("");
  expect(root.getPropertyValue("--dock-side")).toBe("");
  expect(stack.style.bottom).toBe("calc(var(--library-bottom) + 64px)");
});

it("hydrates a deep link, replaces text and image ranking with colour, and clears without dropping filters", () => {
  nav.path = "/search"; nav.params = "kind=image&q=summer&cursor=next&imageQueryId=previous";
  mount();
  expect(input().value).toBe("summer");
  type("#FA3");
  expect(screen.getByRole("button", { name: "Colour #ffaa33" }).getAttribute("aria-current")).toBe("true");
  enter();
  expect(nav.replace).toHaveBeenCalledWith("/search?kind=image&nearColor=ffaa33", { scroll: false });
  expect(input().value).toBe("#ffaa33");
  expect(chats()).toHaveLength(0);
  cleanup();
  nav.params = "kind=image&nearColor=ffaa33";
  mount();
  expect(input().value).toBe("#ffaa33");
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(nav.replace).toHaveBeenLastCalledWith("/search?kind=image", { scroll: false });
  expect(input().value).toBe("");
});

it("keeps Escape and IME safe, gives Search priority and sends only a chosen Ask row", async () => {
  mount();
  expect(screen.getByPlaceholderText("Search or ask")).toBe(input());
  fireEvent.keyDown(document, { key: "/" });
  expect(document.activeElement).toBe(input());
  type("facade");
  enter({ metaKey: true, isComposing: true });
  enter({ ctrlKey: true, keyCode: 229 });
  fireEvent.keyDown(input(), { key: "Escape" });
  expect(input().value).toBe("facade");
  expect(nav.push).not.toHaveBeenCalled();
  act(() => input().focus());
  enter();
  expect(nav.push).toHaveBeenCalledWith("/search?q=facade");
  expect(chats()).toHaveLength(0);
  const field = input();
  type("identify the font");
  fireEvent.keyDown(field, { key: "ArrowDown" });
  const ask = screen.getByRole("button", { name: /^Ask / });
  expect(ask.getAttribute("aria-current")).toBe("true");
  expect(ask.getAttribute("aria-keyshortcuts")).toMatch(/^(Meta|Control)\+Enter$/);
  expect(ask.querySelector("kbd")?.classList.contains("font-sans")).toBe(true);
  enter();
  expect(await screen.findByTestId("agent-composer")).toBe(field);
  expect(screen.getByTestId("agent-slot").querySelector("header")).toBeTruthy();
  await waitFor(() => expect(chats()).toHaveLength(1));
  expect(chats()[0]!.body).toMatchObject({ message: "identify the font" });
  await waitFor(() => expect(screen.queryByTestId("agent-stop")).toBeNull());
  fireEvent.change(field, { target: { value: "next" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(chats()).toHaveLength(2));
});

it.each([{ metaKey: true }, { ctrlKey: true }])("asks once via Mod+Enter %j", async keys => {
  mount(); type("describe this"); enter(keys);
  await waitFor(() => expect(chats()).toHaveLength(1));
  expect(nav.push).not.toHaveBeenCalled();
});

it("stays on the board through typing and clearing, then asks with board context", async () => {
  nav.path = "/b/board_1";
  mount();
  type("blue");
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  type("Which are blue?");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  expect(nav.push).not.toHaveBeenCalled();
  expect(nav.replace).not.toHaveBeenCalled();
  enter({ metaKey: true });
  await waitFor(() => expect(chats()).toHaveLength(1));
  expect(chats()[0]!.body).toMatchObject({ message: "Which are blue?", context: { boardId: "board_1" } });
});

const composer = () => screen.getByTestId<HTMLTextAreaElement>("agent-composer");
const backToSearch = () => fireEvent.keyDown(composer(), { key: "k", ctrlKey: true });

it.each(["a", "dock", "pin"])("keeps URL text in search when opening chat via %s", via => {
  nav.path = "/search"; nav.params = "q=blue";
  if (via === "pin") localStorage.setItem("stash.library.pin.v1", "side");
  mount();
  if (via === "a") fireEvent.keyDown(document, { key: "a" });
  if (via === "dock") act(() => { openLibraryDock(null); });
  expect(composer().value).toBe("");
  backToSearch();
  expect(input().value).toBe("blue");
  expect(chats()).toHaveLength(0);
});

it("leaves a live refinement in search once the URL catches up", () => {
  nav.path = "/search"; nav.params = "q=blue";
  const view = mount();
  type("green");
  nav.params = "q=green"; view.rerender(tree());
  act(() => { openLibraryDock(null); });
  expect(composer().value).toBe("");
  backToSearch();
  expect(input().value).toBe("green");
});

it("keeps a real chat draft even when its text matches the URL", () => {
  nav.path = "/search"; nav.params = "q=blue";
  mount();
  fireEvent.keyDown(document, { key: "a" });
  fireEvent.change(composer(), { target: { value: "blue" } });
  backToSearch();
  act(() => { openLibraryDock(null); });
  expect(composer().value).toBe("blue");
});

it("keeps submitted text out of chat even before navigation finishes", () => {
  mount(); type("blue"); enter();
  fireEvent.keyDown(document, { key: "a" });
  expect(composer().value).toBe("");
});

it("carries unsent edits both ways and preserves a chat draft across a search and canvas visit", () => {
  nav.path = "/search"; nav.params = "q=blue";
  const view = mount();
  type("what pairs with blue?");
  act(() => { openLibraryDock(null); });
  expect(composer().value).toBe("what pairs with blue?");
  fireEvent.change(composer(), { target: { value: "my draft" } });
  backToSearch();
  expect(input().value).toBe("my draft");
  type("my draft continued");
  act(() => { openLibraryDock(null); });
  expect(composer().value).toBe("my draft continued");
  backToSearch();
  type("green"); enter();
  nav.params = "q=green"; view.rerender(tree());
  expect(input().value).toBe("green");
  act(() => { openLibraryDock(null); });
  expect(composer().value).toBe("my draft continued");
  nav.path = "/canvas/main"; nav.params = ""; view.rerender(tree());
  expect(screen.queryByTestId("agent-composer")).toBeNull();
  nav.path = "/search"; nav.params = "q=blue"; view.rerender(tree());
  expect(composer().value).toBe("my draft continued");
  expect(chats()).toHaveLength(0);
});

it.each(["row", "shortcut"])("explicit Ask via %s sends even the URL search", async via => {
  nav.path = "/search"; nav.params = "q=blue";
  mount();
  act(() => input().focus());
  if (via === "row") fireEvent.click(screen.getByRole("button", { name: /^Ask / }));
  else enter({ ctrlKey: true });
  await waitFor(() => expect(chats()).toHaveLength(1));
  expect(chats()[0]!.body).toMatchObject({ message: "blue" });
  expect(composer().value).toBe("");
});

it("still searches with the agent disabled and ignores the Ask shortcut", () => {
  mount(false);
  expect(input().placeholder).toBe("Search");
  type("decade");
  expect(screen.queryByRole("button", { name: /^Ask / })).toBeNull();
  enter({ ctrlKey: true }); enter();
  expect(nav.push).toHaveBeenCalledWith("/search?q=decade");
  expect(requests.calls.filter(c => c.url.startsWith("/api/agent/"))).toEqual([]);
});

it("drops onto the shared field as image search, without a chat upload", async () => {
  vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:fixture"; static revokeObjectURL = vi.fn(); });
  mount(); type("blue");
  fireEvent.drop(input(), { dataTransfer: { files: [new File(["x"], "blue.png", { type: "image/png" })] } });
  await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/search?imageQueryId=picture_1&q=blue", { scroll: false }));
  expect(requests.calls.filter(c => c.url.startsWith("/api/agent/"))).toEqual([]);
});

it.each([true, false])("offers no picture search after a failed upload, with the agent %s", async agent => {
  vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:fixture"; static revokeObjectURL = vi.fn(); });
  requests = mockFetch({ "POST /api/image-queries": () => json({ error: "bad" }, 415), "GET /api/searches/recent": () => json({ searches: [] }), "GET /api/agent/models": () => json({ models: [] }), "GET /api/agent/conversations": () => json({ conversations: [] }) });
  mount(agent);
  fireEvent.change(screen.getByTestId("search-file"), { target: { files: [new File(["x"], "blue.png", { type: "image/png" })] } });
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Search by picture" })).toBeNull();
  enter();
  expect(nav.push).not.toHaveBeenCalled();
  expect(chats()).toHaveLength(0);
  expect(!!screen.queryByRole("button", { name: /^Ask about this picture/ })).toBe(agent);
});

it.each(["side", "bottom"])("remembers a desktop %s pin, ignores it on phones and forgets it on unpin", async edge => {
  vi.stubGlobal("innerWidth", 1440);
  mount();
  fireEvent.keyDown(document, { key: "a" });
  if (edge === "bottom") fireEvent.click(await screen.findByTestId("agent-more"));
  fireEvent.click(await screen.findByTestId(edge === "side" ? "agent-pin" : "agent-pin-other"));
  expect(screen.getByTestId("agent-dock").dataset.dockEdge).toBe(edge);
  cleanup(); __resetAgentStores();
  vi.stubGlobal("innerWidth", 390); mount();
  expect(input()).toBeTruthy();
  expect(document.documentElement.style.getPropertyValue("--dock-side")).toBe("");
  cleanup(); __resetAgentStores();
  vi.stubGlobal("innerWidth", 1440); mount();
  expect((await screen.findByTestId("agent-dock")).dataset.dockEdge).toBe(edge);
  fireEvent.click(screen.getByTestId("agent-pin"));
  cleanup(); __resetAgentStores(); mount();
  expect(input()).toBeTruthy();
  expect(chats()).toHaveLength(0);
});

it("uploads a search picture to chat only after Ask and sends it once", async () => {
  vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:fixture"; static revokeObjectURL = vi.fn(); });
  mount();
  const file = new File(["x"], "blue.png", { type: "image/png" });
  fireEvent.change(screen.getByTestId("search-file"), { target: { files: [file] } });
  await waitFor(() => expect(nav.push).toHaveBeenCalled());
  expect(requests.find("POST", "/api/agent/attachments")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^Ask about this picture/ }));
  await waitFor(() => expect(chats()).toHaveLength(1));
  expect(chats()[0]?.body).toMatchObject({ attachments: ["attachment_1"] });
});

it("asks about a picture with the search text while keeping an earlier chat draft", async () => {
  vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:fixture"; static revokeObjectURL = vi.fn(); });
  mount();
  fireEvent.keyDown(document, { key: "a" });
  fireEvent.change(composer(), { target: { value: "keep this draft" } });
  backToSearch();
  type("blue");
  const file = new File(["x"], "blue.png", { type: "image/png" });
  fireEvent.change(screen.getByTestId("search-file"), { target: { files: [file] } });
  await waitFor(() => expect(nav.push).toHaveBeenCalled());
  enter({ metaKey: true });
  await waitFor(() => expect(chats()).toHaveLength(1));
  expect(chats()[0]?.body).toMatchObject({ message: "blue", attachments: ["attachment_1"] });
  expect(composer().value).toBe("keep this draft");
});

it("returns to search from an open chat via the shortcut with the same draft", async () => {
  mount();
  fireEvent.keyDown(document, { key: "a" });
  const field = await screen.findByTestId("agent-composer");
  fireEvent.change(field, { target: { value: "glass" } });
  fireEvent.keyDown(field, { key: "k", ctrlKey: true });
  expect(input()).toBe(field);
  expect(input().value).toBe("glass");
  expect(document.activeElement).toBe(input());
  enter();
  expect(nav.push).toHaveBeenCalledWith("/search?q=glass");
  expect(chats()).toHaveLength(0);
});

it("falls back to floating with unavailable storage and still allows pinning", async () => {
  const unavailable = () => { throw new Error("blocked"); };
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(unavailable);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(unavailable);
  try {
    mount();
    expect(input()).toBeTruthy();
    fireEvent.keyDown(document, { key: "a" });
    fireEvent.click(await screen.findByTestId("agent-pin"));
    expect(screen.getByTestId("agent-dock").dataset.dockEdge).toBe("side");
  } finally {
    read.mockRestore(); write.mockRestore();
  }
});

it("offers the one box on the canvas list and none on settings, log and specimen pages", () => {
  nav.path = "/canvas";
  const view = mount();
  expect(input().placeholder).toBe("Search or ask");
  for (const path of ["/connect-agents", "/connect-assistant", "/connect-extension", "/agent-log", "/design"]) {
    nav.path = "/canvas"; view.rerender(tree());
    act(() => openLibraryDock(null));
    nav.path = path; view.rerender(tree());
    expect(screen.getByTestId("agent-dock-stack"), `${path} keeps an open chat`).toBeTruthy();
    act(() => closeLibraryDock());
    expect(screen.queryByTestId("agent-dock-stack"), path).toBeNull();
  }
});
