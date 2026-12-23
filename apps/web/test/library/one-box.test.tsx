import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { __resetAgentStores } from "@/agent-ui/store";
import { searchColour } from "@/library/SearchBar";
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
const mount = (agent = true) => render(wrap(
  <AgentCapabilityProvider initial={{ agent, generation: false, authorityKey: null }}><GlobalAgentDock /></AgentCapabilityProvider>
));
let requests: ReturnType<typeof mockFetch>;
const chats = () => requests.find("POST", "/api/agent/chat");
beforeEach(() => {
  vi.clearAllMocks();
  nav.path = "/"; nav.params = "";
  localStorage.clear(); __resetAgentStores();
  requests = mockFetch({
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
  cleanup(); __resetAgentStores(); localStorage.clear();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it.each([
  ["#f0A", "ff00aa"], [" #ABC ", "aabbcc"], ["#fACade", "facade"], ["#A1B2C3", "a1b2c3"],
  ["a1b2c3", "a1b2c3"], ["123456", "123456"], ["decade", undefined], ["facade", undefined],
  ["abc", undefined], ["a1b", undefined], ["#abcd", undefined], ["#ff0022ff", undefined], ["#ffg", undefined],
])("interprets %s", (value, expected) => expect(searchColour(value)).toBe(expected));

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
  expect(screen.getByRole("button", { name: /^Ask / }).getAttribute("aria-current")).toBe("true");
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

it("still searches with the agent disabled and ignores the Ask shortcut", () => {
  mount(false); type("decade");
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
