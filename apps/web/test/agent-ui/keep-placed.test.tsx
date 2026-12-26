// Placing a picture that was made but not saved saves it, so the lists that show it read again: when a person places it
// from the chat, and when an assistant tool does.
import type { ChatEvent, ItemSummary } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { json, mockFetch, ndjson } from "../agent/ui/helpers";
import { makeSummary, qc } from "../library/_ui";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/inbox", useSearchParams: () => new URLSearchParams(), useRouter: () => router }));

import { draftState, markDrafts, resetDrafts } from "@/agent-ui/drafts";
import { WorkspaceAgentProvider } from "@/agent-ui/GlobalAgentDock";
import { keepPlaced } from "@/agent-ui/keep-placed";
import { __resetAgentStores, sendChat } from "@/agent-ui/store";
import { Inbox } from "@/library/Inbox";

const CONV_ID = "c_0123456789abcdef0123456789abcdef", DRAFT = "u_draft", OTHER = "u_other";
beforeEach(() => { __resetAgentStores(); resetDrafts(); router.refresh.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The Inbox page with the assistant's own effects mounted, over a server where `saved` says what is in the library. */
function page({ keepFails = false, tool }: { keepFails?: boolean; tool?: { name: string; ok: boolean } } = {}) {
  const saved = new Set<string>(), entry = (id: string) => ({ item: makeSummary(id) as ItemSummary, suggestions: [], ...(saved.has(id) ? {} : { unsaved: true }) });
  const generation = { jobId: "g_1", mode: "generate", provider: "mock", model: "m", prompt: "p", sourceItemIds: [], canvasId: null };
  const events = [
    { type: "start", conversationId: CONV_ID, runId: "r1", model: "claude-opus-5-6" },
    { type: "tool_result", callId: "c1", name: tool?.name, ok: tool?.ok, summary: "", error: tool?.ok ? null : "refused" },
    { type: "done", conversationId: CONV_ID, answer: "done" },
  ] as ChatEvent[];
  const f = mockFetch({
    "GET /api/inbox": () => json({ entries: [entry(DRAFT), entry(OTHER)], pageInfo: { total: 2, nextCursor: null }, dismissed: 0 }),
    "GET /api/items/*": ({ url }) => { const id = url.split("/").at(-1)!; return json({ item: { ...FIXTURES.image, id, provenance: { ...FIXTURES.image.provenance, generation: { ...generation, ...(saved.has(id) ? {} : { draft: true }) } } } }); },
    "POST /api/items/*": ({ url }) => { if (keepFails) return json({ error: "try again" }, 500); const id = url.split("/").at(-2)!; saved.add(id); return json({ item: { ...FIXTURES.image, id } }); },
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    // The server saves the draft with the tool's write; its result does not say which picture that was.
    "POST /api/agent/chat": () => { saved.add(DRAFT); return ndjson(events.map((e) => `${JSON.stringify(e)}\n`).join("")); },
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  const client = qc(), refreshed = vi.spyOn(client, "invalidateQueries");
  markDrafts([DRAFT, OTHER], "draft");
  render(<QueryClientProvider client={client}><WorkspaceAgentProvider><Inbox /></WorkspaceAgentProvider></QueryClientProvider>);
  return { refreshed: () => refreshed.mock.calls.map(([q]) => q?.queryKey?.[0]), inboxReads: () => f.find("GET", "/api/inbox").length };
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

it("leaves the lists and the Save button when the draft could not be saved", async () => {
  const p = page({ keepFails: true });
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => keepPlaced(DRAFT));
  expect([p.refreshed(), p.inboxReads(), draftState(DRAFT)]).toEqual([[], 1, "draft"]);
});

it.each(["place_item", "place_assets", "add_layer", "replace_image", "make_storyboard", "make_app_screens", "make_clip", "compose_ad", "make_brand_kit"])(
  "reads them again when the assistant places a draft with %s, and its card says it is saved", async (name) => {
    page({ tool: { name, ok: true } });
    await waitFor(() => expect(unsaved()).toBe(2));
    await act(() => chat());
    await waitFor(() => expect(unsaved()).toBe(1));
    await waitFor(() => expect([draftState(DRAFT), draftState(OTHER)]).toEqual(["kept", "draft"]));
  });

it.each([{ name: "place_assets", ok: false }, { name: "get_item", ok: true }])("reads nothing again after $name (ok: $ok)", async (tool) => {
  const p = page({ tool });
  await waitFor(() => expect(unsaved()).toBe(2));
  await act(() => chat());
  expect([p.refreshed(), p.inboxReads()]).toEqual([[], 1]);
});
