import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { panelMotion, sheetMotion } from "@/agent-ui/dock/motion";
import { DOCK_INITIAL, dockReducer } from "@/agent-ui/dock/useDockState";
import { __resetAgentStores, deleteThread, getSession, openThread, refreshThreads, renameThread, resetAgentAuthority, resetSession, restoreThread, sendBlocked, sendChat } from "@/agent-ui/store";
import { setSiteSelection } from "@/maker/site/selection-store";
import { controlledBody, convOf, deferred, hexId, json, mockFetch, msgOf, ndjson } from "./helpers";
import { renderLayer } from "./layer";

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };
const A = hexId("c", "a"), B = hexId("c", "b"), C = hexId("c", "c"), MAKE = hexId("m", "a");
const STORE_KEY = "stash.agent.thread.canvas:main";
const CONV_A = convOf(A, "Hero pass", "canvas:main", { updatedAt: "2026-12-10T10:00:00.000Z" });
const CONV_B = convOf(B, "Palette notes", "canvas:main", { updatedAt: "2026-12-09T10:00:00.000Z" });
const CONV_C = convOf(C, "Old moodboard", "canvas:main", { updatedAt: "2026-01-01T10:00:00.000Z" });
const msgs = (id: string, title: string, extra = 0) => Array.from({ length: 2 + extra }, (_, i) => msgOf(id, i % 2 ? "assistant" : "user", i % 2 ? `${title} answer ${i}` : `${title} question ${i}`, `m_${id.slice(2, 10)}${i}`));
const detail = (c: typeof CONV_A, extra = 0) => () => json({ conversation: c, messages: msgs(c.id, c.title, extra) });
const STOP = () => json({ error: "stop here" }, 400);
const BUSY = () => json({ error: "the agent is still working in this canvas", code: "busy" }, 409);
const GONE = () => json({ type: "error", message: "conversation not found", code: "not_found" }, 404);
const settle = () => new Promise((r) => setTimeout(r, 0));
const tick = () => act(settle);
const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
const dockView = () => document.querySelector("[data-dock-view]")?.getAttribute("data-dock-view");
const threadState = () => document.querySelector("[data-dock-view]")?.getAttribute("data-thread");
const composer = () => screen.getByTestId("agent-composer") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(composer(), { target: { value: text } });
const enter = () => fireEvent.keyDown(composer(), { key: "Enter" });
const openSwitcher = async () => (fireEvent.click(screen.getByTestId("agent-thread-title")), screen.findByTestId("agent-conversations"));
const row = (id: string) => document.querySelector(`[data-testid="agent-conversation-row"][data-conversation-id="${id}"]`) as HTMLElement;
const stored = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!));
const deleteRow = (id: string) => { fireEvent.click(within(row(id)).getByTestId("agent-conversation-delete")); fireEvent.click(within(row(id)).getByTestId("agent-conversation-delete-confirm")); };
const userTexts = () => getSession(SCOPE).turns.flatMap((t) => (t.role === "user" ? [t.text] : []));
const reload = () => { cleanup(); __resetAgentStores(); };
const baseRoutes = (convs = [CONV_A, CONV_B], over: Parameters<typeof mockFetch>[0] = {}) => mockFetch({
  "GET /api/agent/conversations": () => json({ conversations: convs }),
  [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
  [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
  [`GET /api/agent/conversations/${C}`]: detail(CONV_C),
  ...over,
});

function withWaitingCheck(routes: Parameters<typeof mockFetch>[0]) {
  const gate = deferred<void>(), doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
  setFrameMake(doc, frameId, MAKE, "local-user");
  const state = { makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev: 2, pages: [{ path: "index", title: "Home", file: "index.html" }], versions: [], spec: null, lastExport: null };
  const f = mockFetch({ ...routes, [`GET /api/makes/${MAKE}/site`]: async () => (await gate.promise, json(state)) });
  setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" }, { surface: "canvas", canvasId: "main", frameId });
  renderLayer({ doc, selectedNodeIds: [frameId] });
  return { f, open: () => act(async () => { gate.resolve(); await settle(); }) };
}

beforeEach(() => { __resetAgentStores(); localStorage.clear(); });
afterEach(() => { cleanup(); setSiteSelection(null); vi.unstubAllGlobals(); });

describe("restore, remembering, switching, rename & delete", () => {
  it("restores newest thread on first open (nothing fetched before), remembers last opened across reload, and falls back when gone", async () => {
    let list = [CONV_A, CONV_B];
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => (list.includes(CONV_B) ? detail(CONV_B)() : json({ error: "not found" }, 404)),
    });
    renderLayer();
    expect(f.calls).toHaveLength(0);
    openDock();
    await waitFor(() => expect(dockView()).toBe("thread"));
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("Hero pass");
    expect(threadState()).toBe("ready");
    expect(f.calls.filter((c) => c.method === "GET" && c.url.startsWith("/api/agent/conversations")).map((c) => c.url)).toEqual(["/api/agent/conversations?scope=canvas%3Amain", `/api/agent/conversations/${A}?scope=canvas%3Amain`]);

    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    await screen.findByText("Palette notes answer 1");
    reload(); renderLayer(); openDock();
    expect(await screen.findByText("Palette notes answer 1")).toBeTruthy();
    expect(screen.queryByText("Hero pass answer 1")).toBeNull();
    expect(getSession(SCOPE).conversationId).toBe(B);

    list = [CONV_A];
    reload(); renderLayer(); openDock();
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBe(A);
  });

  it("handles empty canvas, empty restored thread, remembered old thread outside page, and remembered 404 relist", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("empty"));
    expect(dockView()).toBe("focus");
    expect(screen.queryByTestId("agent-thread-line")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-expand"));
    const empty = await screen.findByTestId("agent-empty");
    expect(within(empty).queryByText("Ask the agent")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message the agent" })).toBe(composer());
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");

    reload();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }), [`GET /api/agent/conversations/${A}`]: () => json({ conversation: CONV_A, messages: [] }) });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("ready"));
    await tick();
    expect(dockView()).toBe("focus");

    reload(); localStorage.setItem(STORE_KEY, C);
    const f = baseRoutes([CONV_A]);
    renderLayer(); openDock();
    expect(await screen.findByText("Old moodboard answer 1")).toBeTruthy();
    expect(f.find("GET", `/api/agent/conversations/${A}`)).toHaveLength(0);

    reload(); localStorage.setItem(STORE_KEY, B);
    let list = [CONV_B, CONV_A];
    const f2 = mockFetch({
      "GET /api/agent/conversations": () => { const out = json({ conversations: list }); list = [CONV_A]; return out; },
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => json({ error: "not found" }, 404),
    });
    renderLayer(); openDock();
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(f2.find("GET", "/api/agent/conversations")).toHaveLength(2);
    expect(stored()).not.toContain(B);
  });

  it("stays on the new chat after a reload, keeps the old ones listed, and remembers the next one opened", async () => {
    const f = baseRoutes();
    renderLayer(); openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    expect(threadState()).toBe("new");

    const before = f.find("GET", `/api/agent/conversations/${A}`).length;
    reload(); renderLayer(); openDock();
    await waitFor(() => expect(getSession(SCOPE).threads).toHaveLength(2));
    await tick();
    expect(threadState()).toBe("new");
    expect(screen.queryByText("Hero pass answer 1")).toBeNull();
    expect(f.find("GET", `/api/agent/conversations/${A}`)).toHaveLength(before);

    fireEvent.click(screen.getByTestId("agent-expand"));
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    await screen.findByText("Palette notes answer 1");
    reload(); renderLayer(); openDock();
    expect(await screen.findByText("Palette notes answer 1")).toBeTruthy();
  });

  it("remembers new chat id on stream start and never lets late restore replace New chat", async () => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("empty"));
    type("start something"); enter();
    await act(async () => body.push(JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-sonnet-5-6" })));
    await waitFor(() => expect(stored()).toContain(A));
    fireEvent.click(screen.getByTestId("agent-stop"));

    reload(); localStorage.clear();
    const late = deferred<Response>();
    baseRoutes([CONV_A], { [`GET /api/agent/conversations/${A}`]: () => late.promise });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    expect((await screen.findByTestId("agent-thread-title")).textContent).toContain("Loading chat…");
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    expect(threadState()).toBe("new");
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");
    await act(async () => late.resolve(detail(CONV_A)()));
    await tick();
    expect(screen.queryByText("Hero pass answer 1")).toBeNull();
    expect(getSession(SCOPE).conversationId).toBeNull();
  });

  it("renames (including busy refusal and blank title ignored), deletes with scope & focus, and preserves unsent draft", async () => {
    let busyPatch = false;
    const f = baseRoutes([CONV_A, CONV_B, CONV_C], {
      [`PATCH /api/agent/conversations/${A}`]: (c) => busyPatch ? json({ error: "still working", code: "busy" }, 409) : json({ conversation: { ...CONV_A, title: (c.body as { title: string }).title } }),
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
      [`DELETE /api/agent/conversations/${B}`]: () => new Response(null, { status: 204 }),
      "POST /api/agent/chat": STOP,
    });
    renderLayer(); openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    // Esc returns focus to Rename
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    fireEvent.keyDown(within(row(A)).getByTestId("agent-thread-rename"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(within(row(A)).getByTestId("agent-conversation-rename")));
    // Blank cleaned title ignored
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const blankInput = within(row(A)).getByTestId("agent-thread-rename");
    fireEvent.change(blankInput, { target: { value: " ​\u0007‮ " } });
    fireEvent.keyDown(blankInput, { key: "Enter" });
    await tick();
    expect(f.find("PATCH", `/api/agent/conversations/${A}`)).toHaveLength(0);
    // Busy rename keeps title & shows note
    busyPatch = true;
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const busyIn = within(row(A)).getByTestId("agent-thread-rename");
    fireEvent.change(busyIn, { target: { value: "Hero, final" } });
    fireEvent.keyDown(busyIn, { key: "Enter" });
    expect((await screen.findByTestId("agent-history-note")).textContent).toContain("still working");
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("Hero pass");
    // Real rename succeeds & returns focus
    busyPatch = false;
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const okIn = within(row(A)).getByTestId("agent-thread-rename");
    fireEvent.change(okIn, { target: { value: "Hero, final" } });
    fireEvent.keyDown(okIn, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("agent-thread-title").textContent).toContain("Hero, final"));
    await waitFor(() => expect(document.activeElement).toBe(within(row(A)).getByTestId("agent-conversation-rename")));
    // Delete confirm focuses Keep; Esc closes confirm; confirming deletes B & focuses C
    fireEvent.click(within(row(B)).getByTestId("agent-conversation-delete"));
    const keep = within(row(B)).getByTestId("agent-conversation-keep");
    expect(document.activeElement).toBe(keep);
    fireEvent.keyDown(keep, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(within(row(B)).getByTestId("agent-conversation-delete")));
    deleteRow(B);
    await waitFor(() => expect(row(B)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(within(row(C)).getByTestId("agent-conversation")));
    // Scope on GET, PATCH, DELETE
    const scoped = f.calls.filter((c) => /\/api\/agent\/conversations\/c_/.test(c.url));
    expect(scoped.map((c) => c.method).sort()).toEqual(["DELETE", "GET", "PATCH", "PATCH"]);
    for (const c of scoped) expect(c.url, c.method).toContain("?scope=canvas%3Amain");
    // Delete open thread keeps unsent draft, focuses composer, starts fresh next send
    type("keep me");
    const beforeDel = f.calls.length;
    deleteRow(A);
    await waitFor(() => expect(threadState()).toBe("new"));
    expect(f.calls.slice(beforeDel).map((c) => `${c.method} ${c.url}`)).toEqual([`DELETE /api/agent/conversations/${A}?scope=canvas%3Amain`]);
    expect(composer().value).toBe("keep me");
    expect(stored()).not.toContain(A);
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).not.toHaveProperty("conversationId");
  });

  it("failed delete puts focus back on Delete button; provider switch keeps conversationId", async () => {
    const f = baseRoutes([CONV_A, CONV_B], {
      [`DELETE /api/agent/conversations/${B}`]: () => json({ error: "database is locked" }, 500),
      "POST /api/agent/chat": STOP,
    });
    renderLayer(); openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    deleteRow(B);
    await waitFor(() => expect(screen.getByTestId("agent-history-note").textContent).toContain("database is locked"));
    await waitFor(() => expect(document.activeElement).toBe(within(row(B)).getByTestId("agent-conversation-delete")));
    fireEvent.change(screen.getByTestId("agent-model"), { target: { value: "gpt-6.3-astra" } });
    type("continue with GPT"); enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: A, model: "gpt-6.3-astra" });
  });
});

describe("send guards, waiting checks, busy/gone refusals, and failed vs empty states", () => {
  it("Send waits while restoring or opening from switcher, then aims at the loaded chat", async () => {
    const lateA = deferred<Response>(), lateB = deferred<Response>();
    const f = baseRoutes([CONV_A, CONV_B], {
      [`GET /api/agent/conversations/${A}`]: () => lateA.promise,
      [`GET /api/agent/conversations/${B}`]: () => lateB.promise,
      "POST /api/agent/chat": STOP,
    });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    type("hello"); enter(); fireEvent.click(screen.getByTestId("agent-send"));
    await tick();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(screen.getByTestId("agent-thread-pending").textContent).toBe("Loading your last chat…");
    await act(async () => lateA.resolve(detail(CONV_A)()));
    await waitFor(() => expect(threadState()).toBe("ready"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    expect(screen.getByTestId("agent-thread-pending").textContent).toBe("Opening chat…");
    enter(); await tick();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    await act(async () => lateB.resolve(detail(CONV_B)()));
    await screen.findByText("Palette notes answer 1");
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: B, message: "hello" });
  });

  it("drops a waiting site-check send when switching thread, New chat, or Stop; refuses duplicate Enter", async () => {
    const w1 = withWaitingCheck({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }), [`GET /api/agent/conversations/${A}`]: detail(CONV_A), [`GET /api/agent/conversations/${B}`]: detail(CONV_B), "POST /api/agent/chat": STOP });
    openDock(); await screen.findByText("Hero pass answer 1");
    type("for hero"); enter();
    await waitFor(() => expect(w1.f.find("GET", `/api/makes/${MAKE}/site`).length).toBeGreaterThanOrEqual(1));
    await openSwitcher(); fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    await screen.findByText("Palette notes answer 1");
    await w1.open();
    expect((await screen.findByTestId("agent-send-notice")).textContent).toContain("Not sent: the chat changed");
    expect(w1.f.find("POST", "/api/agent/chat")).toHaveLength(0);

    reload();
    const w2 = withWaitingCheck({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": STOP });
    openDock(); await waitFor(() => expect(threadState()).toBe("empty"));
    type("first"); enter();
    await waitFor(() => expect(w2.f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1));
    type("second"); enter();
    await w2.open();
    await waitFor(() => expect(w2.f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(w2.f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ message: "first" });
    expect(composer().value).toBe("second");

    reload();
    const w3 = withWaitingCheck({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }), [`GET /api/agent/conversations/${A}`]: detail(CONV_A), "POST /api/agent/chat": STOP });
    openDock(); await screen.findByText("Hero pass answer 1");
    type("cancel me"); enter();
    await waitFor(() => expect(w3.f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    await w3.open();
    expect(w3.f.find("POST", "/api/agent/chat")).toHaveLength(0);

    reload();
    const w4 = withWaitingCheck({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": STOP });
    openDock(); await waitFor(() => expect(threadState()).toBe("new"));
    type("stop me"); enter();
    await waitFor(() => expect(w4.f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-stop"));
    await w4.open();
    expect(w4.f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(composer().value).toBe("stop me");
  });

  it.each([
    ["no network", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["404", () => json({ error: "not found" }, 404)],
    ["503", () => json({ error: "unavailable" }, 503)],
  ])("list answer %s is failed with Retry and blocks Send", async (_, answer) => {
    const f = mockFetch({ "GET /api/agent/conversations": answer as () => Response, "POST /api/agent/chat": STOP });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("failed"));
    expect(within(screen.getByTestId("agent-thread-failed")).getByTestId("agent-thread-retry")).toBeTruthy();
    type("hello"); enter(); await tick();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("agent-expand"));
    expect((await screen.findByTestId("agent-thread-title")).textContent).toContain("Chat not loaded");
  });

  it("handles thread read failures (500 retry, 501 failed, open from New/Empty, open over existing, vanished 404)", async () => {
    let fail = true;
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }), [`GET /api/agent/conversations/${A}`]: () => (fail ? json({ error: "locked" }, 500) : detail(CONV_A)()), [`GET /api/agent/conversations/${B}`]: () => (fail ? json({ error: "locked" }, 500) : detail(CONV_B)()), "POST /api/agent/chat": STOP });
    renderLayer(); openDock();
    await waitFor(() => expect(threadState()).toBe("failed"));
    fail = false; fireEvent.click(screen.getByTestId("agent-thread-retry"));
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();

    // Open B fails while A is open -> keeps A & draft
    fail = true; type("half a thought"); await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe("That chat could not be opened. Try again.");
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(composer().value).toBe("half a thought");

    // Open B fails from New chat -> failed + Retry opens B
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    await waitFor(() => expect(threadState()).toBe("new"));
    await openSwitcher(); fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    expect(await screen.findByTestId("agent-thread-failed")).toBeTruthy();
    fail = false; fireEvent.click(screen.getByTestId("agent-thread-retry"));
    expect(await screen.findByText("Palette notes answer 1")).toBeTruthy();

    // Store-level 501 and empty->failed
    reload();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }), [`GET /api/agent/conversations/${A}`]: () => json({ error: "not built" }, 501) });
    await restoreThread(SCOPE);
    expect(getSession(SCOPE).thread).toBe("failed");
    expect(sendBlocked(getSession(SCOPE))).toBe("failed");

    reload();
    let list: (typeof CONV_A)[] = [];
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: list }), [`GET /api/agent/conversations/${A}`]: () => json({ error: "locked" }, 500) });
    await restoreThread(SCOPE);
    expect(getSession(SCOPE).thread).toBe("empty");
    list = [CONV_A]; await refreshThreads(SCOPE); await openThread(SCOPE, A);
    expect(getSession(SCOPE).thread).toBe("failed");

    // Vanished recent chat -> New chat + notice
    reload();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }), [`GET /api/agent/conversations/${A}`]: GONE });
    resetSession(SCOPE); renderLayer(); openDock();
    fireEvent.click(await screen.findByTestId("agent-expand")); await openSwitcher();
    fireEvent.click(within(row(A)).getByText(CONV_A.title));
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe("That chat no longer exists.");
    expect(threadState()).toBe("new");
  });

  it("handles busy and gone refusals (returns draft, re-reads before next send, keeps newer draft & unsent turns, ignores non-code 404)", async () => {
    let gets = 0, busy = true;
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => json({ conversation: CONV_A, messages: msgs(A, CONV_A.title, ++gets > 1 ? 2 : 0) }),
      "POST /api/agent/chat": () => (busy ? BUSY() : STOP()),
    });
    renderLayer(); openDock(); await screen.findByText("Hero pass answer 1");
    type("one more"); enter();
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe("This canvas is answering in another tab.");
    await waitFor(() => expect(composer().value).toBe("one more"));
    busy = false; enter();
    expect(await screen.findByText("Hero pass answer 3")).toBeTruthy();
    expect(gets).toBe(2);
    expect(f.find("POST", "/api/agent/chat")[1]!.body).toMatchObject({ conversationId: A, message: "one more" });

    // Busy with newer draft typed while in flight keeps unsent turn until resent
    reload();
    const post = deferred<Response>();
    let sends = 0, reads = 0;
    const okStream = () => ndjson(`${JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-sonnet-5-6" })}\n${JSON.stringify({ type: "done", conversationId: A, answer: "Sent." })}\n`);
    const f2 = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => json({ conversation: CONV_A, messages: msgs(A, CONV_A.title).slice(0, ++reads === 1 ? 1 : 2) }),
      "POST /api/agent/chat": () => (++sends === 1 ? post.promise : okStream()),
    });
    renderLayer(); openDock(); await screen.findByText("Hero pass question 0");
    type("unsent words"); enter();
    await waitFor(() => expect(f2.find("POST", "/api/agent/chat")).toHaveLength(1));
    type("next draft");
    await act(async () => post.resolve(BUSY()));
    expect(composer().value).toBe("next draft");
    expect(userTexts()).toContain("unsent words");
    enter();
    await within(screen.getByTestId("agent-thread")).findByText("Sent.");
    type("unsent words"); enter();
    await waitFor(() => expect(userTexts().filter((t) => t === "unsent words")).toHaveLength(1));

    // Gone in another tab returns draft & forgets id; plain HTML 404 never forgets
    reload();
    let listed = [CONV_A, CONV_B], mode: "gone" | "html404" = "html404";
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: listed }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": () => mode === "html404" ? new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }) : ((listed = [CONV_B]), GONE()),
    });
    renderLayer(); openDock(); await screen.findByText("Hero pass answer 1");
    type("ping"); enter(); await screen.findByTestId("agent-turn-error");
    expect(getSession(SCOPE).conversationId).toBe(A);
    mode = "gone"; type("are you there"); enter();
    expect((await screen.findByTestId("agent-send-notice")).textContent).toContain("deleted in another tab");
    await waitFor(() => expect(composer().value).toBe("are you there"));
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(stored()).not.toContain(A);
  });
});

describe("one pending op, races, direct sendChat, folded/pinned dock, and library scope", () => {
  it("guards concurrent ops: rows disabled during load/open/delete, late list/rename/authority resets dropped", async () => {
    const first = deferred<Response>(), second = deferred<Response>();
    const answers = [first.promise, second.promise];
    mockFetch({ "GET /api/agent/conversations": () => answers.shift()! });
    const p1 = refreshThreads(SCOPE), p2 = refreshThreads(SCOPE);
    second.resolve(json({ conversations: [CONV_A] })); await p2;
    first.resolve(json({ conversations: [CONV_A, CONV_B] })); await p1;
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]);

    // Older failed list after newer success writes no note; rename survives later refresh
    reload();
    const r1 = deferred<Response>(), patch = deferred<Response>();
    let n = 0;
    mockFetch({ "GET /api/agent/conversations": () => (n++ ? json({ conversations: [CONV_A] }) : r1.promise), [`PATCH /api/agent/conversations/${A}`]: () => patch.promise });
    const oldR = refreshThreads(SCOPE); await refreshThreads(SCOPE);
    r1.resolve(json({ error: "locked" }, 500)); await oldR;
    expect(getSession(SCOPE).threadsNote).toBeNull();
    const ren = renameThread(SCOPE, A, "Hero, final"); await refreshThreads(SCOPE);
    patch.resolve(json({ conversation: { ...CONV_A, title: "Hero, final" } })); await ren;
    expect(getSession(SCOPE).threads?.[0]?.title).toBe("Hero, final");

    // Reset authority drops late list/patch
    reload();
    const l2 = deferred<Response>(), p3 = deferred<Response>();
    mockFetch({ "GET /api/agent/conversations": () => l2.promise, [`PATCH /api/agent/conversations/${A}`]: () => p3.promise });
    const a1 = refreshThreads(SCOPE), a2 = renameThread(SCOPE, A, "X");
    resetAgentAuthority();
    l2.resolve(json({ conversations: [CONV_A] })); p3.resolve(json({ conversation: CONV_A }));
    await Promise.all([a1, a2]);
    expect(getSession(SCOPE).threads).toBeNull();

    // Direct delete refused while loading/opening/busy; restore skips concurrent list read; New chat during list read still gets list
    reload();
    const listD = deferred<Response>(), getA = deferred<Response>();
    let listReads = 0;
    const f = mockFetch({ "GET /api/agent/conversations": () => (listReads++ ? json({ conversations: [CONV_A, CONV_B] }) : listD.promise), [`GET /api/agent/conversations/${A}`]: () => getA.promise, [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }) });
    const rest = restoreThread(SCOPE);
    await refreshThreads(SCOPE);
    expect(f.find("GET", "/api/agent/conversations")).toHaveLength(1);
    resetSession(SCOPE);
    listD.resolve(json({ conversations: [CONV_A, CONV_B] })); await rest;
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A, B]));
    expect(getSession(SCOPE).thread).toBe("new");

    // Same-thread open during restore + delete leaves send free
    reload();
    const d1 = deferred<Response>(), d2 = deferred<Response>(), arr = [d1.promise, d2.promise];
    baseRoutes([CONV_A, CONV_B], { [`GET /api/agent/conversations/${A}`]: () => arr.shift() ?? detail(CONV_A)(), [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }) });
    const r = restoreThread(SCOPE); await settle();
    const o = openThread(SCOPE, A);
    d1.resolve(detail(CONV_A)()); await r;
    await deleteThread(SCOPE, A);
    d2.resolve(detail(CONV_A)()); await o; await settle();
    expect(sendBlocked(getSession(SCOPE))).toBeNull();
  });

  it("direct sendChat respects restore/open guards, keeps busy/gone turns, and blocks delete while streaming", async () => {
    const late = deferred<Response>();
    const f = baseRoutes([CONV_A, CONV_B], { [`GET /api/agent/conversations/${A}`]: () => late.promise, "POST /api/agent/chat": STOP });
    const r = restoreThread(SCOPE); await settle();
    const s = sendChat(SCOPE, "hero", CTX);
    late.resolve(detail(CONV_A)()); await Promise.all([r, s]);
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);

    // Busy & gone keep turns in thread
    reload();
    let mode: "busy" | "gone" | "stream" = "busy";
    const body = controlledBody();
    const f2 = baseRoutes([CONV_A], { "POST /api/agent/chat": () => (mode === "busy" ? BUSY() : mode === "gone" ? GONE() : ndjson(body.body)), [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }) });
    await restoreThread(SCOPE);
    await sendChat(SCOPE, "build busy", CTX);
    expect(userTexts()).toContain("build busy");
    expect(getSession(SCOPE).conversationId).toBe(A);
    mode = "stream";
    const sending = sendChat(SCOPE, "streaming", CTX); await settle();
    expect(getSession(SCOPE).busy).toBe(true);
    await deleteThread(SCOPE, A);
    expect(f2.find("DELETE", `/api/agent/conversations/${A}`)).toHaveLength(0);
    body.push(JSON.stringify({ type: "done", conversationId: A, answer: "ok" })); body.close(); await sending;
    mode = "gone";
    await sendChat(SCOPE, "build gone", CTX);
    expect(userTexts()).toEqual(["build gone"]);
    expect(getSession(SCOPE).conversationId).toBeNull();
  });

  it("UI disables rows during delete/open/load and handles folded/pinned dock + reducer + sheetMotion", async () => {
    const del = deferred<Response>();
    const f = baseRoutes([CONV_A, CONV_B], { [`DELETE /api/agent/conversations/${B}`]: () => del.promise });
    renderLayer(); openDock(); await screen.findByText("Hero pass answer 1");
    await openSwitcher(); deleteRow(B);
    expect((within(row(B)).getByTestId("agent-conversation") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => del.resolve(new Response(null, { status: 204 })));
    await waitFor(() => expect(row(B)).toBeNull());
    expect(f.find("GET", `/api/agent/conversations/${B}`)).toHaveLength(0);

    // Outside click folds thread & shows thread line; Show thread re-opens; pin keeps open
    fireEvent.click(screen.getByTestId("agent-thread-title"));
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(dockView()).toBe("focus"));
    const line = screen.getByTestId("agent-thread-line");
    expect(line.textContent).toContain("Hero pass");
    fireEvent.click(within(line).getByTestId("agent-show-thread"));
    await waitFor(() => expect(dockView()).toBe("thread"));
    fireEvent.click(screen.getByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true");
    expect(screen.queryByTestId("agent-thread-line")).toBeNull();

    // Reducer & sheetMotion
    expect(dockReducer(DOCK_INITIAL, { type: "open" }).view).toBe("focus");
    expect(dockReducer(DOCK_INITIAL, { type: "open", thread: true }).view).toBe("thread");
    expect(dockReducer({ ...DOCK_INITIAL, pinned: true, view: "thread" }, { type: "open", thread: false }).view).toBe("thread");
    const sheet = sheetMotion(false).animate;
    for (const [k, v] of Object.entries(panelMotion(false).animate)) expect(sheet[k], k).toBe(v);
  });

  it.each([
    ["200", () => json({ conversations: [] }), null],
    ["500", () => json({ error: "database is locked" }, 500), "Chat history could not be loaded."],
    ["501", () => json({ error: "not built" }, 501), "Chat history is not available yet."],
  ])("library dock only reads list (%s) and stays idle", async (_, answer, note) => {
    const LIB = { type: "library" as const };
    mockFetch({ "GET /api/agent/conversations": answer as () => Response });
    await restoreThread(LIB);
    expect(getSession(LIB)).toMatchObject({ thread: "idle", threads: [], threadsNote: note });
    expect(sendBlocked(getSession(LIB))).toBeNull();
  });
});
