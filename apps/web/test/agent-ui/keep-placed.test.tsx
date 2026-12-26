// Placing a picture that was made but not saved saves it, so the lists that show it read again: when a person places it
// from the chat, and when an assistant tool does.
import type { ChatEvent, ItemSummary } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { controlledBody, json, mockFetch, ndjson } from "../agent/ui/helpers";
import { makeSummary, qc } from "../library/_ui";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/inbox", useSearchParams: () => new URLSearchParams(), useRouter: () => router }));
/** A canvas server that takes every write at once. What it stores, and that it saves a draft, is tested in apps/sync. */
vi.mock("@hocuspocus/provider", () => ({ HocuspocusProvider: class {
  hasUnsyncedChanges = false;
  constructor({ onSynced }: { onSynced: (e: { state: boolean }) => void }) { queueMicrotask(() => onSynced({ state: true })); }
  on() {} off() {} destroy() {}
} }));

import { draftState, markDrafts, resetDrafts } from "@/agent-ui/drafts";
import { WorkspaceAgentProvider } from "@/agent-ui/GlobalAgentDock";
import { keepPlaced } from "@/agent-ui/keep-placed";
import { __resetAgentStores, sendChat, stopChat } from "@/agent-ui/store";
import { rememberCanvas } from "@/canvas/recent";
import { Inbox } from "@/library/Inbox";
import { PlaceOnCanvasButton } from "@/library/PlaceOnCanvas";

const CONV_ID = "c_0123456789abcdef0123456789abcdef", DRAFT = "u_draft", OTHER = "u_other";
beforeEach(() => { __resetAgentStores(); resetDrafts(); router.refresh.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); });

const line = (e: object) => `${JSON.stringify(e)}\n`;
/** The Inbox page with the assistant's own effects mounted, over a server where `saved` says what is in the library. */
function page({ keepFails = false, known = true, tools = [], saves = [DRAFT], body }: { body?: ReadableStream<Uint8Array>; keepFails?: boolean; known?: boolean; tools?: { name: string; ok: boolean }[]; saves?: string[] } = {}) {
  const saved = new Set<string>(), entry = (id: string) => ({ item: makeSummary(id) as ItemSummary, suggestions: [], ...(saved.has(id) ? {} : { unsaved: true }) });
  const generation = { jobId: "g_1", mode: "generate", provider: "mock", model: "m", prompt: "p", sourceItemIds: [], canvasId: null };
  const events = [
    { type: "start", conversationId: CONV_ID, runId: "r1", model: "test" },
    ...tools.map(({ name, ok }, i) => ({ type: "tool_result", callId: `c${i}`, name, ok, summary: "", error: ok ? null : "refused" })),
    { type: "done", conversationId: CONV_ID, answer: "done" },
  ] as ChatEvent[];
  const f = mockFetch({
    "GET /api/inbox": () => json({ entries: [entry(DRAFT), entry(OTHER)], pageInfo: { total: 2, nextCursor: null }, dismissed: 0 }),
    "GET /api/items/*": ({ url }) => { const id = url.split("/").at(-1)!; return json({ item: { ...FIXTURES.image, id, provenance: { ...FIXTURES.image.provenance, generation: { ...generation, ...(saved.has(id) ? {} : { draft: true }) } } } }); },
    "POST /api/items/*": ({ url }) => { if (keepFails) return json({ error: "try again" }, 500); const id = url.split("/").at(-2)!; saved.add(id); return json({ item: { ...FIXTURES.image, id } }); },
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "GET /api/canvases": () => json({ canvases: [{ id: "board", title: "Board" }] }),
    // The server saves the drafts with the tools' writes; their results do not say which pictures those were.
    "POST /api/agent/chat": () => { for (const id of saves) saved.add(id); return ndjson(body ?? events.map((e) => line(e)).join("")); },
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  const client = qc(), refreshed = vi.spyOn(client, "invalidateQueries");
  if (known) markDrafts([DRAFT, OTHER], "draft");
  render(<QueryClientProvider client={client}><WorkspaceAgentProvider><Inbox /><PlaceOnCanvasButton itemId={DRAFT} itemTitle="this one" /></WorkspaceAgentProvider></QueryClientProvider>);
  return { refreshed: () => refreshed.mock.calls.map(([q]) => q?.queryKey?.[0]), inboxReads: () => f.find("GET", "/api/inbox").length, itemReads: () => f.calls.filter((c) => c.method === "GET" && c.url.startsWith("/api/items/")).length };
}
const unsaved = () => screen.queryAllByText("Not in your library yet").length;
const chat = () => sendChat({ type: "library" }, "Place it", { surface: "library", selectedNodeIds: [], itemIds: [] });

it("reads the library and Inbox lists again when a person places a draft", async () => {
  const p = page();
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => keepPlaced(DRAFT));
  await waitFor(() => expect(unsaved()).toBe(1));
  expect(p.refreshed()).toEqual(expect.arrayContaining(["items", "inbox"]));
  expect([draftState(DRAFT), draftState(OTHER)]).toEqual(["kept", "draft"]);
  expect(router.refresh).not.toHaveBeenCalled(); // the lists, not the whole page
});

it.each([true, false])("reads them again after Place on canvas, also when the page did not know it was a draft (known: %s)", async (known) => {
  rememberCanvas("board");
  page({ known });
  await waitFor(() => expect(unsaved()).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: /Place on canvas · this one/ }));
  await waitFor(() => expect(unsaved()).toBe(1));
  expect(draftState(DRAFT)).toBe("kept");
});

it("leaves the lists and the Save button when the draft could not be saved", async () => {
  const p = page({ keepFails: true });
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => keepPlaced(DRAFT));
  expect([p.refreshed(), p.inboxReads(), draftState(DRAFT)]).toEqual([[], 1, "draft"]);
});

it.each([
  "place_item", "place_assets", "add_layer", "replace_image", "make_storyboard", "make_app_screens", "make_clip", "compose_ad", "make_brand_kit",
  "build_site", "change_site", "rebuild_site_section", "manage_saves", "set_favorite",
])("reads them again when the assistant uses a draft with %s, and its card says it is saved", async (name) => {
  page({ tools: [{ name, ok: true }] });
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => chat());
  await waitFor(() => expect(unsaved()).toBe(1));
  await waitFor(() => expect([draftState(DRAFT), draftState(OTHER)]).toEqual(["kept", "draft"]));
});

it("reads them once for a run that places many pictures", async () => {
  const p = page({ tools: Array.from({ length: 20 }, () => ({ name: "place_item", ok: true })), saves: [DRAFT, OTHER] });
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => chat());
  await waitFor(() => expect([unsaved(), draftState(DRAFT), draftState(OTHER)]).toEqual([0, "kept", "kept"]));
  expect([p.inboxReads(), p.itemReads()]).toEqual([2, 2]);
});

it("reads them again when the person stops the run, also when no card on the page knows a draft", async () => {
  const body = controlledBody(), p = page({ known: false, body: body.body });
  await waitFor(() => expect(unsaved()).toBe(2));
  const run = chat();
  await act(async () => { body.push(line({ type: "start", conversationId: CONV_ID, runId: "r1", model: "test" })); body.push(line({ type: "tool_result", callId: "c1", name: "place_item", ok: true, summary: "", error: null })); });
  expect([unsaved(), p.inboxReads()]).toEqual([2, 1]);
  await act(async () => { stopChat({ type: "library" }); await run; });
  await waitFor(() => expect([unsaved(), p.inboxReads()]).toEqual([1, 2]));
});

it.each([{ name: "place_assets", ok: false }, { name: "get_item", ok: true }])("reads nothing again after $name (ok: $ok)", async (tool) => {
  const p = page({ tools: [tool] });
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => chat());
  expect([p.refreshed(), p.inboxReads(), p.itemReads()]).toEqual([[], 1, 0]);
});
