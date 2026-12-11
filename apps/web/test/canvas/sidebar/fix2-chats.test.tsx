/**
 * W2-4a fix batch 2, R4 and the W3 residual, with the real chat session store and every route a fetch mock (no real
 * chat turn). R4: a run that ends (done, error, stop) after it made or touched a thread refreshes that scope's list in
 * the store, whether or not the dock ever opened, with one GET when the dock is open too. W3: the dock's first open
 * after a sidebar pick or New chat reads no second list; a pending newer read beats a cached older list; an action's
 * note survives a failed list read; the explicit History refresh still reads.
 */
import { createCanvasDoc } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores, ensureThreads, getSession, openThread, refreshThreads, restoreThread, sendChat, stopChat } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { controlledBody, json, mockFetch, ndjson } from "../../agent/ui/helpers";

const SCOPE = { type: "canvas" as const, canvasId: "test" };
const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };
const A = `c_${"a".repeat(32)}`;
const B = `c_${"b".repeat(32)}`;
const conv = (id: string, title: string, updatedAt: string) => ({ id, scope: "canvas:test", title, createdAt: "2026-12-09T09:00:00.000Z", updatedAt });
const CONV_A = conv(A, "Hero pass", "2026-12-10T10:00:00.000Z");
const CONV_B = conv(B, "Palette notes", "2026-12-09T10:00:00.000Z");
const messages = (id: string, title: string) =>
  [0, 1].map((i) => ({
    id: `m_${id.slice(2, 10)}${i}`,
    conversationId: id,
    role: i % 2 ? ("assistant" as const) : ("user" as const),
    text: i % 2 ? `${title} answer ${i}` : `${title} question ${i}`,
    events: [],
    context: null,
    createdAt: `2026-12-09T10:0${i}:00.000Z`,
  }));
const detail = (c: typeof CONV_A) => () => json({ conversation: c, messages: messages(c.id, c.title) });
const LIST = "/api/agent/conversations?scope=canvas%3Atest";
const listGets = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === "GET" && c.url === LIST).length;
const run = (id: string) =>
  [{ type: "start", conversationId: id, runId: "r_1", model: "claude-opus-5-5" }, { type: "text", text: "ok" }, { type: "done", conversationId: id, answer: "ok" }]
    .map((e) => JSON.stringify(e))
    .join("\n") + "\n";

function renderHost() {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
        <CanvasHost canvasId="test" doc={createCanvasDoc()} viewportSize={{ width: 1440, height: 800 }} initialViewport={{ x: 720, y: 400, zoom: 1 }} />
      </AgentCapabilityProvider>
    </QueryClientProvider>,
  );
}
const sidebar = () => screen.getByTestId("canvas-sidebar");
const dock = () => document.querySelector<HTMLElement>("aside[data-dock-view]")!;
const sideRow = (id: string) => sidebar().querySelector<HTMLElement>(`[data-testid="agent-conversation-row"][data-conversation-id="${id}"]`);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

async function chatsTab() {
  if (!screen.queryByTestId("canvas-sidebar")) fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
  fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-chats"));
}

beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("R4: a run that ends refreshes its scope's list in the store", () => {
  it("a send from outside the dock (dock never opened): the Chats tab lists the new thread when revisited", async () => {
    let list: (typeof CONV_A)[] = [];
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      "POST /api/agent/chat": () => {
        list = [CONV_A];
        return ndjson(run(A));
      },
    });
    renderHost();
    await chatsTab();
    await screen.findByTestId("canvas-sidebar-new-chat");
    await waitFor(() => expect(listGets(f.calls)).toBe(1));
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers"));
    await act(async () => void (await sendChat(SCOPE, "hello", CTX)));
    await flush();
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-chats"));
    await waitFor(() => expect(sideRow(A)).toBeTruthy());
    expect(listGets(f.calls)).toBe(2);
    expect(dock().dataset.testid).not.toBe("agent-dock");
  });

  it("with the dock open on that scope: one list GET after the run, not two", async () => {
    let list: (typeof CONV_A)[] = [];
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      "POST /api/agent/chat": () => {
        list = [CONV_A];
        return ndjson(run(A));
      },
    });
    renderHost();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await within(dock()).findByTestId("agent-composer");
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    await flush();
    const before = listGets(f.calls);
    await act(async () => void (await sendChat(SCOPE, "hello", CTX)));
    await flush();
    expect(listGets(f.calls)).toBe(before + 1);
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]);
  });

  it("a stop after the thread got its id refreshes the list too (store only, nothing mounted)", async () => {
    const body = controlledBody();
    let list: (typeof CONV_A)[] = [];
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      "POST /api/agent/chat": () => ndjson(body.body),
    });
    await ensureThreads(SCOPE);
    expect(listGets(f.calls)).toBe(1);
    const done = sendChat(SCOPE, "hello", CTX);
    body.push(JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-opus-5-5" }));
    await waitFor(() => expect(getSession(SCOPE).conversationId).toBe(A));
    list = [CONV_A];
    stopChat(SCOPE);
    await done;
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]));
    expect(listGets(f.calls)).toBe(2);
  });

  it("a run with no list ever loaded (store only, no ensure first) still lists its thread after it ends", async () => {
    let list: (typeof CONV_A)[] = [];
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      "POST /api/agent/chat": () => {
        list = [CONV_A];
        return ndjson(run(A));
      },
    });
    expect(getSession(SCOPE).threads).toBeNull();
    await sendChat(SCOPE, "hello", CTX);
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]));
    expect(listGets(f.calls)).toBe(1);
  });

  it("an error after the thread got its id refreshes the list (store only)", async () => {
    let list: (typeof CONV_A)[] = [];
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      "POST /api/agent/chat": () => {
        list = [CONV_A];
        return ndjson(JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-opus-5-5" }) + "\n" + JSON.stringify({ type: "error", message: "boom" }) + "\n");
      },
    });
    await ensureThreads(SCOPE);
    await sendChat(SCOPE, "hello", CTX);
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]));
    expect(listGets(f.calls)).toBe(2);
  });
});

describe("W3 residual: the list is read once, and the newest read wins", () => {
  it("a sidebar pick opens the dock without a second list GET", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    renderHost();
    await chatsTab();
    await waitFor(() => expect(sideRow(B)).toBeTruthy());
    fireEvent.click(within(sideRow(B)!).getByTestId("agent-conversation"));
    expect(await within(dock()).findByText("Palette notes answer 1")).toBeTruthy();
    await flush();
    expect(listGets(f.calls)).toBe(1);
  });

  it("New chat from the sidebar opens the dock without a second list GET", async () => {
    const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }) });
    renderHost();
    await chatsTab();
    await waitFor(() => expect(sideRow(A)).toBeTruthy());
    fireEvent.click(screen.getByTestId("canvas-sidebar-new-chat"));
    await within(dock()).findByTestId("agent-composer");
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    await flush();
    expect(listGets(f.calls)).toBe(1);
  });

  it("a pending newer read wins over a cached older list (restore waits for it)", async () => {
    const held: (() => void)[] = [];
    let n = 0;
    mockFetch({
      "GET /api/agent/conversations": () => {
        n += 1;
        if (n === 1) return json({ conversations: [CONV_B] });
        return new Promise<Response>((r) => held.push(() => r(json({ conversations: [CONV_A, CONV_B] }))));
      },
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    await ensureThreads(SCOPE);
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([B]);
    const newer = refreshThreads(SCOPE);
    const restore = restoreThread(SCOPE);
    held.splice(0).forEach((h) => h());
    await Promise.all([newer, restore]);
    await waitFor(() => expect(getSession(SCOPE).op).toBeNull());
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A, B]);
    expect(getSession(SCOPE).conversationId).toBe(A);
  });

  it("an action's note survives a failed list read, and the failed list is read again on the next ensure", async () => {
    let fail = false;
    const f = mockFetch({
      "GET /api/agent/conversations": () => (fail ? json({ error: "boom" }, 500) : json({ conversations: [CONV_A, CONV_B] })),
      [`GET /api/agent/conversations/${B}`]: () => json({ error: "boom" }, 500),
    });
    await ensureThreads(SCOPE);
    await openThread(SCOPE, B);
    expect(getSession(SCOPE).threadsNote).toContain("could not be opened");
    fail = true;
    await refreshThreads(SCOPE);
    expect(getSession(SCOPE).threadsNote).toContain("could not be opened");
    const before = listGets(f.calls);
    fail = false;
    await ensureThreads(SCOPE);
    expect(listGets(f.calls)).toBe(before + 1);
    // The list answered: the action's note still stands (only a list note clears).
    expect(getSession(SCOPE).threadsNote).toContain("could not be opened");
  });

  it("the dock's History button still reads the list anew", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderHost();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await within(dock()).findByText("Hero pass answer 1");
    await flush();
    const before = listGets(f.calls);
    fireEvent.click(within(dock()).getByTestId("agent-history"));
    await flush();
    expect(listGets(f.calls)).toBe(before + 1);
  });
});
