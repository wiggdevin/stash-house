/**
 * W1-C "the chat remembers": the canvas chat restores the thread last opened on this canvas (first open, reload,
 * fallback to the newest), keeps its states apart (not loaded, empty, new on purpose, failed), lets the person switch,
 * rename and delete threads from the dock header, and shows a thread line on the folded dock. No real chat turn: every
 * route is a fetch mock.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { panelMotion, sheetMotion } from "@/agent-ui/dock/motion";
import { dockReducer, DOCK_INITIAL } from "@/agent-ui/dock/useDockState";
import { __resetAgentStores, getSession } from "@/agent-ui/store";
import { renderLayer } from "./layer";
import { json, mockFetch } from "./helpers";

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const A = `c_${"a".repeat(32)}`;
const B = `c_${"b".repeat(32)}`;
const conv = (id: string, title: string, updatedAt: string) => ({ id, scope: "canvas:main", title, createdAt: "2026-12-09T09:00:00.000Z", updatedAt });
const CONV_A = conv(A, "Hero pass", "2026-12-10T10:00:00.000Z");
const CONV_B = conv(B, "Palette notes", "2026-12-09T10:00:00.000Z");
const messages = (id: string, title: string, extra = 0) =>
  Array.from({ length: 2 + extra }, (_, i) => ({
    id: `m_${id.slice(2, 10)}${i}`,
    conversationId: id,
    role: i % 2 ? ("assistant" as const) : ("user" as const),
    text: i % 2 ? `${title} answer ${i}` : `${title} question ${i}`,
    events: [],
    context: null,
    createdAt: `2026-12-09T10:0${i}:00.000Z`,
  }));
const detail = (c: typeof CONV_A, extra = 0) => () => json({ conversation: c, messages: messages(c.id, c.title, extra) });

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}

const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
const dockView = () => document.querySelector("[data-dock-view]")?.getAttribute("data-dock-view");
const threadState = () => document.querySelector("[data-dock-view]")?.getAttribute("data-thread");
const composer = () => screen.getByTestId("agent-composer") as HTMLTextAreaElement;
const openSwitcher = async () => {
  fireEvent.click(screen.getByTestId("agent-thread-title"));
  return screen.findByTestId("agent-conversations");
};
const row = (id: string) => document.querySelector(`[data-testid="agent-conversation-row"][data-conversation-id="${id}"]`) as HTMLElement;
/** A reload: the module stores start empty again; the browser storage stays. */
const reload = () => {
  cleanup();
  __resetAgentStores();
};

beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("restore (W1-C C1)", () => {
  it("restores the newest thread on first open and lands on the thread, fetching nothing before", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderLayer();
    expect(f.calls).toHaveLength(0);
    openDock();
    await waitFor(() => expect(dockView()).toBe("thread"));
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("Hero pass");
    expect(threadState()).toBe("ready");
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(f.calls.filter((c) => c.method === "GET" && c.url.startsWith("/api/agent/conversations")).map((c) => c.url)).toEqual([
      "/api/agent/conversations?scope=canvas%3Amain",
      `/api/agent/conversations/${A}?scope=canvas%3Amain`,
    ]);
  });

  it("after a reload brings back the thread last opened on this canvas, not the newest", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    await screen.findByText("Palette notes answer 1");

    reload();
    renderLayer();
    openDock();
    expect(await screen.findByText("Palette notes answer 1")).toBeTruthy();
    expect(screen.queryByText("Hero pass answer 1")).toBeNull();
    expect(getSession(SCOPE).conversationId).toBe(B);
    expect(dockView()).toBe("thread");
  });

  it("falls back to the newest thread by activity when the remembered one is gone", async () => {
    let list = [CONV_A, CONV_B];
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      // Fix batch 1 (WARN 2): a remembered id missing from the list is asked for by id; a deleted one answers 404.
      [`GET /api/agent/conversations/${B}`]: () => (list.includes(CONV_B) ? detail(CONV_B)() : json({ error: "not found" }, 404)),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    await screen.findByText("Palette notes answer 1");

    // B was deleted elsewhere (another tab); the remembered id is no longer in the server's list.
    list = [CONV_A];
    reload();
    renderLayer();
    openDock();
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBe(A);
  });

  it("a canvas with no threads opens on the composer in the empty state", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("empty"));
    expect(dockView()).toBe("focus");
    expect(screen.queryByTestId("agent-thread-line")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-expand"));
    expect(await screen.findByTestId("agent-empty")).toBeTruthy();
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");
  });

  it("a late restore never replaces New chat", async () => {
    const late = deferred();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => late.promise,
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-new-chat"));
    expect(threadState()).toBe("new");
    await act(async () => late.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) })));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(screen.queryByText("Hero pass answer 1")).toBeNull();
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(threadState()).toBe("new");
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");
  });

  // Fix batch 2 (one pending operation): a hand open can no longer start during a restore, so the old race is gone.
  it("while the last chat loads the history rows are disabled; the restored thread shows when it answers", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: () => late.promise,
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    await openSwitcher();
    const open = within(row(B)).getByTestId("agent-conversation") as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    fireEvent.click(open);
    await act(async () => late.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) })));
    await waitFor(() => expect(threadState()).toBe("ready"));
    expect(f.find("GET", `/api/agent/conversations/${B}`)).toHaveLength(0);
    expect(getSession(SCOPE).conversationId).toBe(A);
  });

  it("deleting the open thread keeps the unsent draft and never sends it into another thread", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.change(composer(), { target: { value: "unsent words" } });
    await openSwitcher();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-delete"));
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-delete-confirm"));
    await waitFor(() => expect(f.find("DELETE", `/api/agent/conversations/${A}`)).toHaveLength(1));
    await waitFor(() => expect(threadState()).toBe("new"));
    expect(composer().value).toBe("unsent words");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(row(A)).toBeNull();
    expect(row(B)).toBeTruthy();
    // The deleted id is no longer remembered.
    const stored = Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!));
    expect(stored).not.toContain(A);
  });

  it("renames a thread from the switcher", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`PATCH /api/agent/conversations/${A}`]: (c) => json({ conversation: { ...CONV_A, title: (c.body as { title: string }).title } }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const input = within(row(A)).getByTestId("agent-thread-rename") as HTMLInputElement;
    expect(input.value).toBe("Hero pass");
    fireEvent.change(input, { target: { value: "Hero, final" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(f.find("PATCH", `/api/agent/conversations/${A}`)).toHaveLength(1));
    expect(f.find("PATCH", `/api/agent/conversations/${A}`)[0]!.body).toEqual({ title: "Hero, final" });
    await waitFor(() => expect(screen.getByTestId("agent-thread-title").textContent).toContain("Hero, final"));
    expect(within(row(A)).getByTestId("agent-conversation").textContent).toContain("Hero, final");
  });

  it("a rename refused as busy (a run works in the thread) says so and keeps the title", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`PATCH /api/agent/conversations/${A}`]: () => json({ error: "the agent is still working in this conversation", code: "busy" }, 409),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const input = within(row(A)).getByTestId("agent-thread-rename") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Hero, final" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await screen.findByTestId("agent-history-note")).textContent).toContain("still working");
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("Hero pass");
    expect(within(row(A)).getByTestId("agent-conversation").textContent).toContain("Hero pass");
  });

  it("a failed load shows its own state and a retry that restores", async () => {
    let fail = true;
    mockFetch({
      "GET /api/agent/conversations": () => (fail ? json({ error: "database is locked" }, 500) : json({ conversations: [CONV_A] })),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("failed"));
    const failed = await screen.findByTestId("agent-thread-failed");
    expect(failed.textContent).toContain("could not be loaded");
    fail = false;
    fireEvent.click(within(failed).getByTestId("agent-thread-retry"));
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(threadState()).toBe("ready");
  });

  it("a busy answer (the thread runs in another tab) keeps the thread, hands the text back and re-reads before the next send", async () => {
    // Fix batch 1 (WARN 4) replaces the W1-C reading of busy: the text goes back to the composer with a notice, the id
    // stays, and the next send reads the thread again first.
    let gets = 0;
    let busy = true;
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => json({ conversation: CONV_A, messages: messages(A, CONV_A.title, ++gets > 1 ? 2 : 0) }),
      "POST /api/agent/chat": () => (busy ? json({ error: "the agent is already working in this scope", code: "busy" }, 409) : json({ error: "stop here" }, 400)),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.change(composer(), { target: { value: "one more" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe("This canvas is answering in another tab.");
    await waitFor(() => expect(composer().value).toBe("one more"));
    expect(screen.queryAllByTestId("agent-turn-user").map((t) => t.textContent)).not.toContain("one more");
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(gets).toBe(1);

    busy = false;
    fireEvent.keyDown(composer(), { key: "Enter" });
    // The other tab's finished turn shows: the thread was read again before this send.
    expect(await screen.findByText("Hero pass answer 3")).toBeTruthy();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(2));
    expect(gets).toBe(2);
    expect(f.find("POST", "/api/agent/chat")[1]!.body).toMatchObject({ conversationId: A, message: "one more" });
  });

  it("a provider switch on a restored thread sends its id, so the server keeps its per-provider session rule", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": () => json({ error: "stop here" }, 400),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.change(screen.getByTestId("agent-model"), { target: { value: "gpt-6.3-astra" } });
    fireEvent.change(composer(), { target: { value: "continue with GPT" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: A, model: "gpt-6.3-astra" });
  });
});

describe("folded dock and pinned dock (W1-C C2)", () => {
  it("an outside click folds the thread; the folded dock shows the thread line, and Show thread brings it back", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(dockView()).toBe("focus"));
    const line = screen.getByTestId("agent-thread-line");
    expect(line.textContent).toContain("Hero pass");
    expect(line.textContent).toContain("Hero pass answer 1");
    fireEvent.click(within(line).getByTestId("agent-show-thread"));
    await waitFor(() => expect(dockView()).toBe("thread"));
    expect(screen.getByText("Hero pass answer 1")).toBeTruthy();
  });

  it("a pinned dock keeps the thread open on an outside click", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.click(screen.getByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true");
    expect(screen.getByText("Hero pass answer 1")).toBeTruthy();
    expect(screen.queryByTestId("agent-thread-line")).toBeNull();
  });

  it("reducer: open lands on the thread only when asked to (the session has turns)", () => {
    expect(dockReducer(DOCK_INITIAL, { type: "open" }).view).toBe("focus");
    expect(dockReducer(DOCK_INITIAL, { type: "open", thread: true }).view).toBe("thread");
    expect(dockReducer({ ...DOCK_INITIAL, pinned: true, view: "thread" }, { type: "open", thread: false }).view).toBe("thread");
  });

  it("a restore that lands while the 390 panel still grows hands every grown value to the sheet (no frozen half-size sheet)", () => {
    // The landing swaps panelMotion for sheetMotion mid-enter; a value the sheet target leaves out stops where it is.
    const sheet = sheetMotion(false).animate;
    for (const [k, v] of Object.entries(panelMotion(false).animate)) expect(sheet[k], k).toBe(v);
  });
});
