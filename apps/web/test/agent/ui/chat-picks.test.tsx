import { AGENT_DEFAULT_MODEL, type ChatEvent, type ConversationRef } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { historyKey, writeHistory } from "@/agent-ui/generation-history";
import { __resetRunAll, keyTiming } from "@/agent-ui/run-all";
import { __resetAgentStores, deleteThread, openThread } from "@/agent-ui/store";
import { resetSaved } from "@/agent-ui/thread/saved";
import { StartCanvasError, type CanvasPick, type StartCanvasReceipt } from "@/canvas";
import { CONV, controlledBody, deferred, estimateOf, jobOf, json, mockFetch, ndjson } from "./helpers";
import { renderLayer } from "./layer";

const canvas = vi.hoisted(() => ({ startCanvasWithPicks: vi.fn(), addPicksToCanvas: vi.fn() }));
vi.mock("@/canvas", () => ({
  ...canvas,
  StartCanvasError: class extends Error { constructor(message: string, readonly receipt: StartCanvasReceipt) { super(message); } },
}));

const uid = (n: number, prefix = "u") => prefix + "_" + String(n).padStart(32, "0");
const item = (n: number) => ({ itemId: uid(n), title: "Study " + n, cover: null });
const events: ChatEvent[] = [
  ...(["search_library", "view_items", "get_board"] as const).map((name, i) => ({ type: "tool_result" as const, callId: name, name, ok: true, error: null, summary: "Studies", items: [[5, 3], [1, 2], [4]][i]!.map(item) })),
  { type: "panel", libraryId: "chat", version: 1, source: 'root = ItemGrid(["' + uid(6) + '"])' },
  ...[7, 8, 9, 12].map((n) => ({ type: "estimate" as const, callId: "make" + n, estimate: estimateOf({ approvalKey: uid(n, "a") }), request: { mode: "generate" as const, prompt: "Study " + n, sources: [] } })),
];

let requests: ReturnType<typeof mockFetch>;
const other = uid(2, "c"), library = { type: "library" } as const;
const canvasStorage = "stash.chat.canvas.v2", pickStorage = "stash.chat.picks.v1";
const stored = (k: string) => JSON.parse(localStorage.getItem(k) ?? "{}");
const pick = (n: number) => fireEvent.click(screen.getByLabelText("Pick number " + n));
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const start = "Start a new canvas with these";
const picks = Array.from({ length: 8 }, (_, i) => ({ itemId: uid(i + 1), part: null }));

function result(list: CanvasPick[], failed = 0) {
  const receipt: StartCanvasReceipt = {
    version: 2, canvasId: "test-canvas", operationId: "sample-operation", title: "Study", mode: "open", workspaceId: "personal", registered: true, grid: null,
    picks: list.map(({ itemId }, slot) => ({ itemId, part: null, nodeId: "node" + slot, slot, state: slot < list.length - failed ? "placed" : "failed" })),
  };
  return {
    receipt, canvasId: receipt.canvasId, url: "/canvas/test-canvas",
    placed: receipt.picks.filter((p) => p.state === "placed").map((p) => p.itemId),
    failed: receipt.picks.filter((p) => p.state === "failed").map((p) => ({ itemId: p.itemId, reason: "Unavailable" })),
  };
}

function fixture(onCanvas = false, options: { waitForOther?: Promise<void>; send?: () => Response; actor?: string; laterReply?: string } = {}) {
  let later = false;
  const scope = onCanvas ? { type: "canvas" as const, canvasId: "main" } : library;
  const at = "2026-12-01T00:00:00Z";
  const conversation = { id: CONV, scope: onCanvas ? "canvas:main" : "library", title: "Study", createdAt: at, updatedAt: at };
  const base = { conversationId: CONV, context: null, createdAt: at };
  const refs = (): ConversationRef[] =>
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 12].map((n) => {
      const status = n === 9 ? "failed" : n === 12 && !later ? "pending" : "ready";
      return { n, itemId: status === "ready" ? uid(n) : null, part: null, status, kind: n < 7 ? "reference" : "result", source: n < 7 ? "search" : "estimate", key: n < 7 ? "item:" + uid(n) : "estimate:1:make" + n };
    });
  requests = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [conversation] }),
    ["DELETE /api/agent/conversations/" + CONV]: () => json({ deleted: true }),
    ["GET /api/agent/conversations/" + other]: async () => (await options.waitForOther, json({ conversation: { ...conversation, id: other }, messages: [], refs: [] })),
    ["GET /api/agent/conversations/" + CONV]: () =>
      json({
        conversation, refs: refs(),
        messages: [
          { ...base, id: "q", role: "user", text: "Collect shape studies", events: [] },
          { ...base, id: "r", role: "assistant", text: "Studies", events },
          ...(options.laterReply ? [{ ...base, id: "q2", role: "user", text: "Describe", events: [] }, { ...base, id: "r2", role: "assistant", text: options.laterReply, events: [] }] : []),
        ],
      }),
    "GET /api/items/*": ({ url }) => json({ item: { ...FIXTURES.image, id: url.split("/").at(-1), title: "Study", summary: "" } }),
    "GET /api/generate/*": ({ url }) => {
      const n = Number(url.split("_").at(-1));
      const job = jobOf({ ...(n === 10 && { mode: "remix", sources: [{ itemId: uid(7), part: null }] }), id: uid(n, "g"), approvalKey: uid(n, "a"), itemId: uid(n), prompt: "Study " + n, status: n === 9 ? "failure" : n === 12 && !later ? "in_progress" : "success" });
      return json(url.includes("/a_") ? { key: { status: "job", job } } : { job });
    },
    "POST /api/agent/chat": options.send ?? (() => new Response("Number 5 is no longer ready.", { status: 400 })),
    "GET /api/saves": () => json({ saved: [] }),
    "GET /api/boards": () => json({ boards: [] }),
    "POST /api/boards": () => json({ board: { id: "b_test", slug: "test", title: "Test", description: null, origin: "user", isPrivate: false, cover: null, parentId: null, itemCount: 0, createdAt: null, updatedAt: null } }),
    "POST /api/saves": () => json({ saves: [] }),
  });
  async function mount() {
    await openThread(scope, CONV);
    if (onCanvas) renderLayer();
    else render(<QueryClientProvider client={new QueryClient()}><AgentCapabilityProvider capabilities={{ agent: true, generation: true, authorityKey: null, openActorKey: options.actor }}><GlobalAgentDock /></AgentCapabilityProvider></QueryClientProvider>);
    if (onCanvas) fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    else fireEvent.keyDown(document, { key: "a" });
    await screen.findByLabelText("Pick number 3");
  }
  return { mount, finish: () => void (later = true) };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetAgentStores();
  __resetRunAll();
  keyTiming.pollMs = 10;
  resetSaved();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  __resetRunAll();
  vi.unstubAllGlobals();
  expect(requests.calls.filter((c) => c.method === "POST" && c.url.includes("/api/generate"))).toEqual([]);
});

it("keeps badges/order on reload, returns refused draft, creates board for picks, and consumes picks only on completion", async () => {
  const f = fixture(true);
  await f.mount();
  pick(3); pick(5);
  cleanup(); __resetAgentStores();
  await f.mount();
  expect(within(screen.getAllByTestId("agent-result-card")[0]!).getByLabelText("Pick number 5").getAttribute("aria-pressed")).toBe("true");
  expect(within(await screen.findByTestId("genui-item-grid")).getByLabelText("Pick number 6")).toBeTruthy();
  expect(within(screen.getAllByTestId("agent-estimate-card")[2]!).getByLabelText("Pick number 9").textContent).toBe("9");
  const composer = screen.getByTestId("agent-composer") as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: "Study these" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  expect([(await screen.findByTestId("agent-send-notice")).textContent, composer.value]).toEqual(["Number 5 is no longer ready.", "Study these"]);
  expect(requests.find("POST", "/api/agent/chat")[0]?.body).toMatchObject({ pickedRefs: [3, 5], scope: { type: "canvas", canvasId: "main" } });
  click("Remove number 3"); click("Clear");
  expect(screen.queryByText("Clear")).toBeNull();
  pick(3); pick(5);
  click("Save to a new board");
  fireEvent.change(screen.getByTestId("agent-save-search"), { target: { value: "Test" } });
  fireEvent.click(screen.getByTestId("agent-save-new"));
  await screen.findByText("Saved to Test.");
  expect(requests.find("POST", "/api/saves").map((c) => c.body)).toEqual([{ boardId: "b_test", itemIds: [uid(3), uid(5)], part: null }]);
  cleanup(); __resetAgentStores(); localStorage.clear();

  const body = controlledBody();
  await fixture(false, { send: () => ndjson(body.body) }).mount();
  pick(3);
  fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "Use these" } });
  fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
  body.push(JSON.stringify({ type: "start", runId: "test", model: AGENT_DEFAULT_MODEL, conversationId: CONV }));
  expect(screen.getByLabelText("Remove number 3")).toBeTruthy();
  body.push(JSON.stringify({ type: "done", answer: "Done", conversationId: CONV }));
  body.close();
  await waitFor(() => expect(screen.queryByLabelText("Remove number 3")).toBeNull());
  expect(stored(pickStorage)).toEqual({});
});

it("starts canvas in number order, retries receipt on reload, adds later result by consent, and preserves chip order", async () => {
  const f = fixture();
  const partial = result(picks, 2), complete = result(picks);
  canvas.startCanvasWithPicks.mockResolvedValueOnce(partial).mockResolvedValueOnce(complete);
  canvas.addPicksToCanvas.mockResolvedValueOnce(result([...picks, { itemId: uid(12) }]));
  await f.mount();
  click(start);
  const title = screen.getByLabelText("Canvas title") as HTMLInputElement;
  expect(title.value).toBe("Collect shape studies");
  fireEvent.change(title, { target: { value: "Study" } });
  click("Start");
  await screen.findByText("Canvas ‘Study’: 6 placed, 2 failed");
  expect(canvas.startCanvasWithPicks).toHaveBeenCalledWith({ title: "Study", picks });
  cleanup(); __resetAgentStores();
  await f.mount();
  click("Retry failed");
  await screen.findByText("Canvas ‘Study’: 8 placed");
  expect(canvas.startCanvasWithPicks).toHaveBeenLastCalledWith({ title: "Study", picks: picks.slice(-2), receipt: partial.receipt });
  expect(screen.getByRole("link", { name: "Open canvas" }).getAttribute("href")).toBe("/canvas/test-canvas");
  act(f.finish);
  const add = await screen.findByRole("button", { name: "Add number 12 to ‘Study’" });
  expect(canvas.addPicksToCanvas).not.toHaveBeenCalled();
  fireEvent.click(add);
  await waitFor(() => expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("test-canvas", [{ itemId: uid(12), part: null }], complete.receipt));
  cleanup(); __resetAgentStores(); localStorage.clear();

  // Chip order kept while preview/start/additions sort by number
  const f2 = fixture(); f2.finish(); await f2.mount();
  const initial = [picks[0]!, picks[4]!, picks[7]!], first = result(initial);
  const additions = [picks[1]!, picks[6]!, { itemId: uid(12), part: null }];
  canvas.startCanvasWithPicks.mockResolvedValueOnce(first);
  canvas.addPicksToCanvas.mockResolvedValueOnce(result([...initial, ...additions]));
  const chips = () => screen.getAllByLabelText(/^Remove number/).map((b) => b.textContent);
  const preview = () => within(screen.getByLabelText("Items to place")).getAllByRole("listitem").map((li) => li.textContent);
  [8, 1, 5].forEach(pick);
  expect(chips()).toEqual(["8", "1", "5"]);
  click(start);
  expect(preview()).toEqual(["1reference", "5reference", "8result"]);
  click("Start");
  await screen.findByText("Canvas ‘Study’: 3 placed");
  expect([canvas.startCanvasWithPicks.mock.calls.at(-1)![0], chips()]).toEqual([{ title: "Collect shape studies", picks: initial }, ["8", "1", "5"]]);
  click("Clear"); [12, 7, 2].forEach(pick);
  click("Add to canvas…");
  expect(preview()).toEqual(["2reference", "7result", "12result"]);
  click("Add");
  await waitFor(() => expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("test-canvas", additions, first.receipt));
});

it("handles StartCanvasError receipt, post-turn snapshot wait, pending open/start guards, reload warning, and delete cleanup", async () => {
  const f = fixture(true); await f.mount();
  const initial = result([picks[2]!], 1), complete = result([picks[2]!]);
  initial.receipt.registered = false;
  canvas.startCanvasWithPicks.mockRejectedValueOnce(new StartCanvasError("Try again later", initial.receipt)).mockResolvedValueOnce(complete);
  canvas.addPicksToCanvas.mockResolvedValueOnce(result([picks[2]!, picks[4]!]));
  pick(3); click(start);
  fireEvent.change(screen.getByLabelText("Canvas title"), { target: { value: "Study" } });
  click("Start");
  await screen.findByText("Try again later");
  expect([screen.queryByText("Add to canvas…"), screen.queryByText("Open canvas")]).toEqual([null, null]);
  click("Retry failed");
  await screen.findByText("Canvas ‘Study’: 1 placed");
  pick(3); pick(5); click("Add to canvas…"); click("Add");
  await screen.findByText("Canvas ‘Study’: 2 placed");
  expect(canvas.addPicksToCanvas).toHaveBeenCalledWith("test-canvas", [picks[4]], complete.receipt);
  cleanup(); __resetAgentStores(); localStorage.clear();

  // W1 + W2 + W3 + delete cleanup
  const openGate = deferred<void>();
  await fixture(false, { waitForOther: openGate.promise }).mount();
  pick(3);
  let opening!: ReturnType<typeof openThread>;
  act(() => { opening = openThread(library, other); });
  expect([screen.queryAllByLabelText(/Pick number/).length, screen.queryByText(start), screen.queryByLabelText("Chat picks")]).toEqual([0, null, null]);
  await act(async () => { openGate.resolve(); await opening; });
  expect([Object.values(stored(pickStorage)), stored(canvasStorage)]).toEqual([[[3]], {}]);

  const startGate = deferred<ReturnType<typeof result>>();
  let interrupted = "";
  canvas.startCanvasWithPicks.mockImplementationOnce(() => { interrupted = localStorage.getItem(canvasStorage) ?? "{}"; return startGate.promise; });
  await act(async () => { await openThread(library, CONV); });
  click(start); click("Start");
  await waitFor(() => expect(canvas.startCanvasWithPicks).toHaveBeenCalledTimes(3));
  await act(async () => { await openThread(library, other); });
  expect(screen.queryByText("Placing items…")).toBeNull();
  await act(async () => { await openThread(library, CONV); });
  expect([screen.queryByText(start), !!screen.getByText("Placing items…")]).toEqual([null, true]);
  await act(async () => startGate.resolve(result([picks[2]!])));
  await screen.findByText("Canvas ‘Study’: 1 placed");
  expect(Object.values(JSON.parse(interrupted))).toEqual([{ pending: true, title: "Collect shape studies", at: expect.any(Number) }]);
  cleanup(); __resetAgentStores();
  localStorage.setItem(canvasStorage, interrupted);
  await fixture().mount();
  expect(screen.getByRole("link", { name: "View canvases" }).getAttribute("href")).toBe("/canvas");
  click("Clear");
  expect(screen.queryByText(start)).toBeNull();
  click("Start anyway");
  expect(screen.getByText(start)).toBeTruthy();
  await act(async () => { await deleteThread(library, CONV); });
  expect([stored(pickStorage), stored(canvasStorage)]).toEqual([{}, {}]);
  cleanup(); __resetAgentStores();

  // Post-turn snapshot before numbers & New chat clears picks
  const body = controlledBody();
  const startEvent = { type: "start", runId: "test", model: AGENT_DEFAULT_MODEL, conversationId: CONV };
  const card = { type: "tool_result", callId: "search", name: "search_library", ok: true, error: null, summary: "Study", items: [item(1)] };
  requests = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/agent/chat": () => ndjson(body.body),
    ["GET /api/agent/conversations/" + CONV]: () => json({ conversation: { id: CONV, scope: "canvas:main", title: "Study", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }, messages: [{ id: "reply", role: "assistant", text: "", conversationId: CONV, events: [startEvent, card], context: null, createdAt: "2026-12-01T00:00:00Z" }], refs: [{ n: 31, kind: "reference", itemId: uid(1), key: "item:" + uid(1), source: "search", status: "ready", part: null }] }),
    "GET /api/saves": () => json({ saved: [] }),
  });
  renderLayer();
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  await waitFor(() => expect(screen.queryByTestId("agent-thread-pending")).toBeNull());
  fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "Find studies" } });
  fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
  body.push(JSON.stringify(startEvent)); body.push(JSON.stringify(card));
  await screen.findByTestId("agent-result-card");
  expect(screen.queryByLabelText(/Pick number/)).toBeNull();
  body.push(JSON.stringify({ type: "done", answer: "", conversationId: CONV })); body.close();
  await screen.findByLabelText("Pick number 31");
  pick(31);
  fireEvent.click(screen.getByTestId("agent-new-chat"));
  await waitFor(() => expect(screen.queryByLabelText("Remove number 31")).toBeNull());
});

it("rebuilds stored fix beside parent on reload and avoids redundant conversation refresh when follow-up is mapped", async () => {
  const actor = JSON.stringify(["test-workspace", "test-user"]);
  const laterReply = "The shapes repeat. ".repeat(36).trim();
  const f = fixture(false, { actor, laterReply }); f.finish();
  const source = { itemId: uid(7), part: null };
  writeHistory(historyKey(actor, CONV, uid(7, "a")), {
    cards: [{ action: "fix", parentJobId: uid(7, "g"), previousResult: uid(7), estimate: { ...estimateOf({ credits: 0, sendsMedia: [{ ...source, title: "Study 7", rightsUse: "owned", commercialUse: false }] }), approvalKey: uid(10, "a") }, request: { mode: "remix", prompt: "Study 10", sources: [source] } }],
    good: [],
  });
  await f.mount();
  await screen.findByText(/1 revised/);
  cleanup(); __resetAgentStores(); __resetRunAll(); keyTiming.pollMs = 10;
  await f.mount();
  const parent = screen.getByLabelText("Pick number 7").closest('[data-testid="agent-estimate-card"]')!;
  const fix = within(parent.nextElementSibling as HTMLElement);
  expect([!!fix.getByText("Study 10"), !!fix.getByText("Sends: the previous result"), fix.queryByTestId("agent-estimate-run")]).toEqual([true, true, null]);
  expect((await fix.findByRole("link", { name: "Open" })).getAttribute("href")).toBe("/i/" + uid(10));
  expect(requests.find("GET", "/api/generate/" + uid(10, "a"))).toHaveLength(2);
  expect(screen.getByTestId("agent-thread").textContent?.endsWith(laterReply)).toBe(true);
  cleanup(); __resetAgentStores(); __resetRunAll(); keyTiming.pollMs = 10; localStorage.clear();

  writeHistory(historyKey(null, CONV, uid(7, "a")), {
    cards: [{ action: "fix", parentJobId: uid(7, "g"), estimate: { ...estimateOf(), approvalKey: uid(8, "a") }, request: { mode: "generate", prompt: "Study 8", sources: [] } }],
    good: [],
  });
  await fixture().mount();
  await waitFor(() => expect(screen.getAllByLabelText("Pick number 8")).toHaveLength(2));
  expect(requests.find("GET", "/api/agent/conversations/" + CONV)).toHaveLength(1);
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
