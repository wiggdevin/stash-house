import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, ensureThreads, getSession, openThread, refreshThreads, restoreThread, sendChat, stopChat } from "@/agent-ui/store";
import { controlledBody, json, mockFetch, ndjson } from "../../agent/ui/helpers";
import { A, B, CONV_A, CONV_B, SCOPE, chatDetail, click, dock, flush, listGets, renderHost, resetCase, selectByTestId, setWindow, sidebar } from "./harness";

const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };
const runNdjson = (id: string) => [{ type: "start", conversationId: id, runId: "r_1", model: "claude-opus-5-6" }, { type: "text", text: "ok" }, { type: "done", conversationId: id, answer: "ok" }].map((e) => JSON.stringify(e)).join("\n") + "\n";
const sideRow = (id: string) => sidebar()!.querySelector<HTMLElement>(`[data-testid="agent-conversation-row"][data-conversation-id="${id}"]`)!;

async function openChatsTab(waitForId?: string) {
  if (!sidebar()) click("canvas-sidebar-toggle");
  fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-chats"));
  if (waitForId) await waitFor(() => expect(sideRow(waitForId)).toBeTruthy());
}

async function setupPinnedHistory(extra: Record<string, Parameters<typeof mockFetch>[0][string]> = {}) {
  const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }), [`GET /api/agent/conversations/${A}`]: chatDetail(CONV_A), [`GET /api/agent/conversations/${B}`]: chatDetail(CONV_B), ...extra });
  renderHost();
  click("agent-dock-toggle");
  await within(dock()).findByText("Hero pass answer 1");
  fireEvent.click(within(dock()).getByTestId("agent-pin"));
  await waitFor(() => expect(dock().hasAttribute("data-pinned")).toBe(true));
  fireEvent.click(within(dock()).getByTestId("agent-history"));
  await within(dock()).findByTestId("agent-conversations");
  await openChatsTab(A);
  return f;
}

beforeEach(() => { __resetAgentStores(); localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setWindow(1024, 768); });

describe("Chats tab dock thread actions", () => {
  it("opens, creates New chat, deletes active thread, and reports failed open in dock", async () => {
    await setupPinnedHistory();
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect(await within(dock()).findByText("Palette notes answer 1")).toBeTruthy();
    expect([within(dock()).queryByTestId("agent-conversations"), within(dock()).queryByText("Hero pass answer 1"), getSession(SCOPE).conversationId]).toEqual([null, null, B]);
    resetCase();

    await setupPinnedHistory();
    click("canvas-sidebar-new-chat");
    await waitFor(() => expect(within(dock()).getByRole("button", { name: /: switch chat$/ })).toBe(within(dock()).getByTestId("agent-thread-title")));
    expect([!!within(dock()).getByTestId("agent-empty"), getSession(SCOPE).conversationId, getSession(SCOPE).thread]).toEqual([true, null, "new"]);
    await waitFor(() => expect(document.activeElement).toBe(within(dock()).getByTestId("agent-composer")));
    resetCase();

    let list = [CONV_A, CONV_B];
    await setupPinnedHistory({ "GET /api/agent/conversations": () => json({ conversations: list }), [`DELETE /api/agent/conversations/${A}`]: () => { list = [CONV_B]; return json({ ok: true }); } });
    fireEvent.click(within(sideRow(A)).getByTestId("agent-conversation-delete"));
    fireEvent.click(await within(sideRow(A)).findByTestId("agent-conversation-delete-confirm"));
    await waitFor(() => expect(getSession(SCOPE).conversationId).toBeNull());
    await waitFor(() => expect(within(dock()).getByRole("button", { name: /: switch chat$/ })).toBe(within(dock()).getByTestId("agent-thread-title")));
    await waitFor(() => expect(document.activeElement).toBe(within(dock()).getByTestId("agent-composer")));
    resetCase();

    await setupPinnedHistory({ [`GET /api/agent/conversations/${B}`]: () => json({ error: "boom" }, 500) });
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect((await within(dock()).findByTestId("agent-send-notice")).textContent).toContain("could not be opened");
    expect([within(dock()).queryByTestId("agent-conversations"), !!within(dock()).getByText("Hero pass answer 1"), getSession(SCOPE).conversationId]).toEqual([null, true, A]);
  });
});

describe("phone sheets non-stacking", () => {
  it("Inspector and sidebar sheets replace each other, Chats pick shows thread, and Tab traps on resize to 390", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }), [`GET /api/agent/conversations/${A}`]: chatDetail(CONV_A), [`GET /api/agent/conversations/${B}`]: chatDetail(CONV_B) });
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(390, doc);
    const host = screen.getByTestId("canvas-host");
    selectByTestId(`maker-frame-${fid}`);
    click("maker-inspector-open");
    await waitFor(() => expect(host.hasAttribute("data-sheet-open")).toBe(true));
    click("canvas-rail-layers");
    await screen.findByTestId("canvas-sidebar");
    await waitFor(() => expect(screen.queryByTestId("maker-inspector")).toBeNull());
    click("maker-inspector-open");
    await waitFor(() => expect(sidebar()).toBeNull());
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    click("canvas-rail-chats");
    await waitFor(() => expect(sideRow(B)).toBeTruthy());
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect(await within(dock()).findByText("Palette notes answer 1")).toBeTruthy();
    await waitFor(() => expect(host.hasAttribute("data-sheet-open")).toBe(false));
    expect([sidebar(), dock().style.visibility !== "hidden"]).toEqual([null, true]);
    resetCase();

    const { resize } = renderHost();
    click("agent-dock-toggle");
    await within(dock()).findByText("Hero pass answer 1");
    fireEvent.click(within(dock()).getByTestId("agent-pin"));
    const toggle = screen.getByTestId("canvas-sidebar-toggle");
    toggle.focus(); fireEvent.click(toggle);
    fireEvent.click(await screen.findByTestId("canvas-sidebar-pin"));
    await resize(390);
    await waitFor(() => expect(dock().style.visibility).toBe("hidden"));
    const inSheet = [...sidebar()!.querySelectorAll<HTMLElement>("button:not([disabled])")];
    act(() => inSheet.at(-1)!.focus());
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(sidebar()!.contains(document.activeElement)).toBe(true);
    document.body.focus();
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(sidebar()!.contains(document.activeElement)).toBe(true);
    const returned = vi.fn();
    screen.getByTestId("canvas-sidebar-toggle").addEventListener("focus", returned);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(sidebar()).toBeNull());
    // Focus returns to the toggle, then the chat sheet that was underneath takes it.
    expect(returned).toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(dock()));
  });
});

describe("shared list reads & run-end refreshes", () => {
  it("dedupes in-flight and loaded list GETs across sidebar/dock; History forces refresh", async () => {
    const held: (() => void)[] = [];
    const f = mockFetch({ "GET /api/agent/conversations": () => new Promise<Response>((r) => held.push(() => r(json({ conversations: [CONV_A, CONV_B] })))), [`GET /api/agent/conversations/${A}`]: chatDetail(CONV_A) });
    renderHost();
    await openChatsTab();
    click("canvas-sidebar-tab-layers"); click("canvas-sidebar-tab-chats");
    await waitFor(() => expect(listGets(f.calls)).toBe(1));
    click("agent-dock-toggle");
    await act(async () => void held.splice(0).forEach((h) => h()));
    expect(await within(dock()).findByText("Hero pass answer 1")).toBeTruthy();
    await waitFor(() => expect(sideRow(A)).toBeTruthy());
    await flush();
    expect(listGets(f.calls)).toBe(1);
    resetCase();

    const f2 = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }), [`GET /api/agent/conversations/${B}`]: chatDetail(CONV_B) });
    renderHost();
    await openChatsTab(B);
    fireEvent.click(within(sideRow(B)).getByTestId("agent-conversation"));
    expect(await within(dock()).findByText("Palette notes answer 1")).toBeTruthy();
    await flush();
    expect(listGets(f2.calls)).toBe(1);
    fireEvent.click(within(dock()).getByTestId("agent-history"));
    await flush();
    expect(listGets(f2.calls)).toBe(2);
    resetCase();

    const f3 = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }) });
    renderHost();
    await openChatsTab(A);
    click("canvas-sidebar-new-chat");
    await within(dock()).findByTestId("agent-composer");
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    await flush();
    expect(listGets(f3.calls)).toBe(1);
  });

  it("run end refreshes list (with/without dock, no ensure, stop, error), newest read wins, error note survives", async () => {
    let list: (typeof CONV_A)[] = [];
    const chatMock = () => mockFetch({ "GET /api/agent/conversations": () => json({ conversations: list }), "POST /api/agent/chat": () => { list = [CONV_A]; return ndjson(runNdjson(A)); } });
    // Without dock open
    const f1 = chatMock();
    renderHost();
    await openChatsTab();
    await screen.findByTestId("canvas-sidebar-new-chat");
    click("canvas-sidebar-tab-layers");
    await act(async () => void (await sendChat(SCOPE, "hello", CTX)));
    await flush();
    click("canvas-sidebar-tab-chats");
    await waitFor(() => expect(sideRow(A)).toBeTruthy());
    expect([listGets(f1.calls), dock().dataset.testid !== "agent-dock"]).toEqual([2, true]);
    resetCase();

    // With dock open: single GET after run
    list = [];
    const f2 = chatMock();
    renderHost();
    click("agent-dock-toggle");
    await within(dock()).findByTestId("agent-composer");
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    await flush();
    const before = listGets(f2.calls);
    await act(async () => void (await sendChat(SCOPE, "hello", CTX)));
    await flush();
    expect([listGets(f2.calls), getSession(SCOPE).threads?.map((c) => c.id)]).toEqual([before + 1, [A]]);
    resetCase();

    // Store-only: no ensure, stop mid-stream, and stream error
    list = [];
    const f3 = chatMock();
    await sendChat(SCOPE, "hello", CTX);
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]));
    expect(listGets(f3.calls)).toBe(1);
    __resetAgentStores(); list = [];
    const body = controlledBody();
    const f4 = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: list }), "POST /api/agent/chat": () => ndjson(body.body) });
    await ensureThreads(SCOPE);
    const done = sendChat(SCOPE, "hello", CTX);
    body.push(JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-opus-5-6" }));
    await waitFor(() => expect(getSession(SCOPE).conversationId).toBe(A));
    list = [CONV_A]; stopChat(SCOPE); await done;
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]));
    expect(listGets(f4.calls)).toBe(2);
    __resetAgentStores(); list = [];
    const f5 = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: list }), "POST /api/agent/chat": () => { list = [CONV_A]; return ndjson(JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-opus-5-6" }) + "\n" + JSON.stringify({ type: "error", message: "boom" }) + "\n"); } });
    await ensureThreads(SCOPE); await sendChat(SCOPE, "hello", CTX);
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]));
    expect(listGets(f5.calls)).toBe(2);

    // Newest read wins & action note survives failed/subsequent list reads
    __resetAgentStores();
    const held: (() => void)[] = [];
    let n = 0;
    mockFetch({ "GET /api/agent/conversations": () => (++n === 1 ? json({ conversations: [CONV_B] }) : new Promise<Response>((r) => held.push(() => r(json({ conversations: [CONV_A, CONV_B] }))))), [`GET /api/agent/conversations/${A}`]: chatDetail(CONV_A), [`GET /api/agent/conversations/${B}`]: chatDetail(CONV_B) });
    await ensureThreads(SCOPE);
    const p = Promise.all([refreshThreads(SCOPE), restoreThread(SCOPE)]);
    held.splice(0).forEach((h) => h()); await p;
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    expect([getSession(SCOPE).threads?.map((c) => c.id), getSession(SCOPE).conversationId]).toEqual([[A, B], A]);

    __resetAgentStores();
    let fail = false;
    const f6 = mockFetch({ "GET /api/agent/conversations": () => (fail ? json({ error: "boom" }, 500) : json({ conversations: [CONV_A, CONV_B] })), [`GET /api/agent/conversations/${B}`]: () => json({ error: "boom" }, 500) });
    await ensureThreads(SCOPE); await openThread(SCOPE, B);
    fail = true; await refreshThreads(SCOPE);
    expect(getSession(SCOPE).threadsNote).toContain("could not be opened");
    const c6 = listGets(f6.calls);
    fail = false; await ensureThreads(SCOPE);
    expect([listGets(f6.calls), getSession(SCOPE).threadsNote?.includes("could not be opened")]).toEqual([c6 + 1, true]);
  });
});
