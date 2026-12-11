/**
 * W1-C fix batch 1: the dock's send waits for the thread it aims at, a failed load is not an empty one, late answers
 * are dropped, every thread call carries its scope, deletes win their races, and the thread list works by keyboard.
 * No real chat turn: every route is a fetch mock. Keyboard tests use fireEvent (no user-event package in this repo).
 */
import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, deleteThread, getSession, refreshThreads, renameThread, resetAgentAuthority, restoreThread } from "@/agent-ui/store";
import { setSiteSelection } from "@/maker/site/selection-store";
import { renderLayer } from "./layer";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const A = `c_${"a".repeat(32)}`;
const B = `c_${"b".repeat(32)}`;
const C = `c_${"c".repeat(32)}`;
const MAKE = `m_${"a".repeat(32)}`;
const STORE_KEY = "stash.agent.thread.canvas:main";
const conv = (id: string, title: string, updatedAt: string) => ({ id, scope: "canvas:main", title, createdAt: "2026-12-09T09:00:00.000Z", updatedAt });
const CONV_A = conv(A, "Hero pass", "2026-12-10T10:00:00.000Z");
const CONV_B = conv(B, "Palette notes", "2026-12-09T10:00:00.000Z");
const CONV_C = conv(C, "Old moodboard", "2026-01-01T10:00:00.000Z");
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
const STOP_HERE = () => json({ error: "stop here" }, 400);

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
const dockView = () => document.querySelector("[data-dock-view]")?.getAttribute("data-dock-view");
const threadState = () => document.querySelector("[data-dock-view]")?.getAttribute("data-thread");
const composer = () => screen.getByTestId("agent-composer") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(composer(), { target: { value: text } });
const enter = () => fireEvent.keyDown(composer(), { key: "Enter" });
const openSwitcher = async () => {
  fireEvent.click(screen.getByTestId("agent-thread-title"));
  return screen.findByTestId("agent-conversations");
};
const row = (id: string) => document.querySelector(`[data-testid="agent-conversation-row"][data-conversation-id="${id}"]`) as HTMLElement;
const stored = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!));
const deleteRow = (id: string) => {
  fireEvent.click(within(row(id)).getByTestId("agent-conversation-delete"));
  fireEvent.click(within(row(id)).getByTestId("agent-conversation-delete-confirm"));
};

/** A canvas with a site selection, so every dock send waits for its check until `open()`. */
function withWaitingCheck(routes: Parameters<typeof mockFetch>[0]) {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
  setFrameMake(doc, frameId, MAKE, "local-user");
  const state = { makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev: 2, pages: [{ path: "index", title: "Home", file: "index.html" }], versions: [], spec: null, lastExport: null };
  const f = mockFetch({ ...routes, [`GET /api/makes/${MAKE}/site`]: async () => (await gate, json(state)) });
  setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" }, { surface: "canvas", canvasId: "main", frameId });
  renderLayer({ doc, selectedNodeIds: [frameId] });
  return { f, open: () => act(async () => (open(), await new Promise((r) => setTimeout(r, 0)))) };
}

beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  setSiteSelection(null);
  vi.unstubAllGlobals();
});

describe("send aims at the thread it was pressed on (BLOCK 1)", () => {
  it("Enter and Send do nothing while the last chat loads; the text stays and goes to that chat once it shows", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => late.promise,
      "POST /api/agent/chat": STOP_HERE,
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    type("hello");
    enter();
    fireEvent.click(screen.getByTestId("agent-send"));
    await tick();
    expect(composer().value).toBe("hello");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("agent-thread-pending").textContent).toBe("Loading your last chat…");

    await act(async () => late.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) })));
    await waitFor(() => expect(threadState()).toBe("ready"));
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: A, message: "hello" });
  });

  it("Enter does nothing while a chat opens from the list; the text goes to the opened chat after", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => late.promise,
      "POST /api/agent/chat": STOP_HERE,
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    type("hello");
    enter();
    await tick();
    expect(composer().value).toBe("hello");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(screen.getByTestId("agent-thread-pending").textContent).toBe("Opening chat…");
    await act(async () => late.resolve(json({ conversation: CONV_B, messages: messages(B, CONV_B.title) })));
    await screen.findByText("Palette notes answer 1");
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: B, message: "hello" });
  });

  it("a send waiting for its check is dropped when another chat opens meanwhile; the text stays", async () => {
    const { f, open } = withWaitingCheck({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
      "POST /api/agent/chat": STOP_HERE,
    });
    openDock();
    await screen.findByText("Hero pass answer 1");
    type("for hero pass");
    enter();
    await waitFor(() => expect(f.find("GET", `/api/makes/${MAKE}/site`).length).toBeGreaterThanOrEqual(1));
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    await screen.findByText("Palette notes answer 1");
    await open();
    expect((await screen.findByTestId("agent-send-notice")).textContent).toContain("Not sent: the chat changed");
    expect(composer().value).toBe("for hero pass");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
  });

  it("a second Enter while one send waits is refused; the newer text stays in the box", async () => {
    const { f, open } = withWaitingCheck({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": STOP_HERE });
    openDock();
    await waitFor(() => expect(threadState()).toBe("empty"));
    type("first");
    enter();
    await waitFor(() => expect(f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1));
    type("second");
    enter();
    await open();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ message: "first" });
    expect(composer().value).toBe("second");
  });

  it("New chat cancels a waiting send", async () => {
    const { f, open } = withWaitingCheck({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": STOP_HERE,
    });
    openDock();
    await screen.findByText("Hero pass answer 1");
    type("for hero pass");
    enter();
    await waitFor(() => expect(f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    await open();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(composer().value).toBe("for hero pass");
    expect(getSession(SCOPE).thread).toBe("new");
  });

  it("Stop cancels a waiting send", async () => {
    const { f, open } = withWaitingCheck({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": STOP_HERE });
    openDock();
    await waitFor(() => expect(threadState()).toBe("empty"));
    type("wait for it");
    enter();
    await waitFor(() => expect(f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-stop"));
    await open();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(composer().value).toBe("wait for it");
    expect(screen.getByTestId("agent-send")).toBeTruthy();
  });
});

describe("failed is not empty (BLOCK 2)", () => {
  it.each([
    ["no network", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["404", () => json({ error: "not found" }, 404)],
    ["503", () => json({ error: "unavailable" }, 503)],
  ])("a list answer of %s is failed with Retry, the header says so, and Send waits", async (_, answer) => {
    const f = mockFetch({ "GET /api/agent/conversations": answer as () => Response, "POST /api/agent/chat": STOP_HERE });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("failed"));
    const failed = screen.getByTestId("agent-thread-failed");
    expect(within(failed).getByTestId("agent-thread-retry")).toBeTruthy();
    type("hello");
    enter();
    await tick();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(composer().value).toBe("hello");
    fireEvent.click(screen.getByTestId("agent-expand"));
    expect((await screen.findByTestId("agent-thread-title")).textContent).toContain("Chat not loaded");
  });

  it("a thread that fails to load (500) is failed with Retry, and Retry shows it", async () => {
    let fail = true;
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => (fail ? json({ error: "database is locked" }, 500) : detail(CONV_A)()),
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("failed"));
    fail = false;
    fireEvent.click(screen.getByTestId("agent-thread-retry"));
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
  });

  it("a remembered thread that answers 404 makes the list be read again, then the newest still there shows", async () => {
    localStorage.setItem(STORE_KEY, B);
    let list = [CONV_B, CONV_A];
    const f = mockFetch({
      "GET /api/agent/conversations": () => {
        const out = json({ conversations: list });
        list = [CONV_A];
        return out;
      },
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => json({ error: "not found" }, 404),
    });
    renderLayer();
    openDock();
    expect(await screen.findByText("Hero pass answer 1")).toBeTruthy();
    expect(f.find("GET", "/api/agent/conversations")).toHaveLength(2);
    expect(stored()).not.toContain(B);
  });

  it("the header tells loading and new apart", async () => {
    const late = deferred();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }), [`GET /api/agent/conversations/${A}`]: () => late.promise });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    expect((await screen.findByTestId("agent-thread-title")).textContent).toContain("Loading chat…");
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");
  });

  it("a list open that fails keeps the open thread and its draft, and says why", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => json({ error: "database is locked" }, 500),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    type("half a thought");
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    expect((await screen.findByTestId("agent-send-notice")).textContent).toBe("That chat could not be opened. Try again.");
    expect(dockView()).toBe("thread");
    expect(screen.getByText("Hero pass answer 1")).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(composer().value).toBe("half a thought");
  });
});

describe("late answers (BLOCK 3)", () => {
  it("an older list read that answers after a newer one is dropped", async () => {
    const first = deferred();
    const second = deferred();
    const answers = [first.promise, second.promise];
    mockFetch({ "GET /api/agent/conversations": () => answers.shift()! });
    const one = refreshThreads(SCOPE);
    const two = refreshThreads(SCOPE);
    second.resolve(json({ conversations: [CONV_A] }));
    await two;
    first.resolve(json({ conversations: [CONV_A, CONV_B] }));
    await one;
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]);
  });

  it("an older list read that answers after a rename does not bring the old title back", async () => {
    const list = deferred();
    let answers = 0;
    mockFetch({
      "GET /api/agent/conversations": () => (answers++ ? json({ conversations: [CONV_A] }) : list.promise),
      [`PATCH /api/agent/conversations/${A}`]: () => json({ conversation: { ...CONV_A, title: "Hero, final" } }),
    });
    const reading = refreshThreads(SCOPE);
    await refreshThreads(SCOPE);
    expect(getSession(SCOPE).threads?.[0]?.title).toBe("Hero pass");
    await renameThread(SCOPE, A, "Hero, final");
    expect(getSession(SCOPE).threads?.[0]?.title).toBe("Hero, final");
    list.resolve(json({ conversations: [CONV_A] }));
    await reading;
    expect(getSession(SCOPE).threads?.[0]?.title).toBe("Hero, final");
  });

  it("an older list read that answers after a delete does not bring the thread back", async () => {
    const list = deferred();
    let answers = 0;
    let listed = [CONV_A, CONV_B];
    mockFetch({
      // Fix batch 2: no tombstone; the server stops listing a deleted thread, and the late older read is dropped.
      "GET /api/agent/conversations": () => (answers++ ? json({ conversations: listed }) : list.promise),
      [`DELETE /api/agent/conversations/${B}`]: () => ((listed = [CONV_A]), new Response(null, { status: 204 })),
    });
    const reading = refreshThreads(SCOPE);
    await refreshThreads(SCOPE);
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A, B]);
    await deleteThread(SCOPE, B);
    list.resolve(json({ conversations: [CONV_A, CONV_B] }));
    await reading;
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]);
    await refreshThreads(SCOPE);
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]);
  });

  // Fix batch 2: a list read during the restore is skipped (one pending operation), so the restore's list stands.
  it("a list read asked for while the restore reads is skipped; the restore's list shows", async () => {
    const list = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => list.promise,
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    const restoring = restoreThread(SCOPE);
    await refreshThreads(SCOPE);
    list.resolve(json({ conversations: [CONV_A, CONV_B] }));
    await restoring;
    expect(f.find("GET", "/api/agent/conversations")).toHaveLength(1);
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A, B]);
    expect(getSession(SCOPE).conversationId).toBe(A);
  });

  it("a list read and a rename that answer after the workspace changed write nothing", async () => {
    const list = deferred();
    const patch = deferred();
    mockFetch({ "GET /api/agent/conversations": () => list.promise, [`PATCH /api/agent/conversations/${A}`]: () => patch.promise });
    const reading = refreshThreads(SCOPE);
    const renaming = renameThread(SCOPE, A, "Hero, final");
    resetAgentAuthority();
    list.resolve(json({ conversations: [CONV_A] }));
    patch.resolve(json({ conversation: { ...CONV_A, title: "Hero, final" } }));
    await Promise.all([reading, renaming]);
    expect(getSession(SCOPE).threads).toBeNull();
  });
});

describe("scope on every thread call (BLOCK 4)", () => {
  it("the dock sends ?scope= on the thread's GET, PATCH and DELETE", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`PATCH /api/agent/conversations/${A}`]: () => json({ conversation: { ...CONV_A, title: "Hero, final" } }),
      [`DELETE /api/agent/conversations/${B}`]: () => new Response(null, { status: 204 }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const input = within(row(A)).getByTestId("agent-thread-rename");
    fireEvent.change(input, { target: { value: "Hero, final" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // Fix batch 2: one pending operation; the delete waits until the rename has answered.
    await waitFor(() => expect((within(row(B)).getByTestId("agent-conversation-delete") as HTMLButtonElement).disabled).toBe(false));
    deleteRow(B);
    await waitFor(() => expect(f.find("DELETE", `/api/agent/conversations/${B}`)).toHaveLength(1));
    const one = f.calls.filter((c) => /\/api\/agent\/conversations\/c_/.test(c.url));
    expect(one.map((c) => c.method).sort()).toEqual(["DELETE", "GET", "PATCH"]);
    for (const c of one) expect(c.url, c.method).toContain("?scope=canvas%3Amain");
  });
});

describe("deletes win their races (BLOCK 5, WARN 6)", () => {
  // Fix batch 2 (one pending operation): the four races below can no longer start. Each test now pins the refusal.
  it("while the last chat loads its Delete is disabled and a direct delete is refused; the thread shows when it answers", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: () => late.promise,
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("loading"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    await openSwitcher();
    expect((within(row(A)).getByTestId("agent-conversation-delete") as HTMLButtonElement).disabled).toBe(true);
    expect(await deleteThread(SCOPE, A)).toBe(false);
    await act(async () => late.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) })));
    await waitFor(() => expect(threadState()).toBe("ready"));
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(f.find("DELETE", `/api/agent/conversations/${A}`)).toHaveLength(0);
    expect(stored()).toContain(A);
  });

  it("while a chat opens from the list its Delete is disabled; the opened chat shows", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => late.promise,
      [`DELETE /api/agent/conversations/${B}`]: () => new Response(null, { status: 204 }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    if (!row(B)) await openSwitcher();
    expect((within(row(B)).getByTestId("agent-conversation-delete") as HTMLButtonElement).disabled).toBe(true);
    expect(getSession(SCOPE).op?.kind).toBe("open");
    await act(async () => late.resolve(json({ conversation: CONV_B, messages: messages(B, CONV_B.title) })));
    expect(await screen.findByText("Palette notes answer 1")).toBeTruthy();
    expect(getSession(SCOPE).op).toBeNull();
    expect(f.find("DELETE", `/api/agent/conversations/${B}`)).toHaveLength(0);
  });

  it("while a delete is on the way the rows cannot open; the open thread stays and the deleted row leaves", async () => {
    const del = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
      [`DELETE /api/agent/conversations/${B}`]: () => del.promise,
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    deleteRow(B);
    const open = within(row(B)).getByTestId("agent-conversation") as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    fireEvent.click(open);
    await act(async () => del.resolve(new Response(null, { status: 204 })));
    await waitFor(() => expect(row(B)).toBeNull());
    expect(f.find("GET", `/api/agent/conversations/${B}`)).toHaveLength(0);
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(threadState()).toBe("ready");
  });

  it("a direct delete of the open thread while another opens is refused; Send goes to the opened chat after", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => late.promise,
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
      "POST /api/agent/chat": STOP_HERE,
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    expect(await deleteThread(SCOPE, A)).toBe(false);
    await act(async () => late.resolve(json({ conversation: CONV_B, messages: messages(B, CONV_B.title) })));
    await screen.findByText("Palette notes answer 1");
    expect(getSession(SCOPE).op).toBeNull();
    type("after the open");
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: B });
    expect(f.find("DELETE", `/api/agent/conversations/${A}`)).toHaveLength(0);
  });

  it("a 404 without the runner's not_found code (a missing route) never forgets the thread", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": () => new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    type("hello");
    enter();
    await screen.findByTestId("agent-turn-error");
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(stored()).toContain(A);
  });

  it("after deleting the open thread the next send starts a new conversation; nothing else is touched", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
      "POST /api/agent/chat": STOP_HERE,
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    type("keep me");
    await openSwitcher();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-delete"));
    expect(screen.getByTestId("agent-delete-confirm").textContent).toContain("Delete this chat and its messages? Canvas items stay.");
    const before = f.calls.length;
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-delete-confirm"));
    await waitFor(() => expect(threadState()).toBe("new"));
    // Only the conversation is deleted: no generation job or canvas call follows (jobs never reference a conversation).
    expect(f.calls.slice(before).map((c) => `${c.method} ${c.url}`)).toEqual([`DELETE /api/agent/conversations/${A}?scope=canvas%3Amain`]);
    expect(dockView()).toBe("thread");
    expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");
    expect(composer().value).toBe("keep me");
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).not.toHaveProperty("conversationId");
  });

  it("a send to a thread deleted in another tab hands the text back in a new chat and forgets the id", async () => {
    let deleted = true;
    let listed = [CONV_A, CONV_B];
    const f = mockFetch({
      // Fix batch 2: no tombstone; the other tab's delete means the server no longer lists A.
      "GET /api/agent/conversations": () => json({ conversations: listed }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": () => (deleted ? ((listed = [CONV_B]), json({ type: "error", message: "conversation not found", code: "not_found" }, 404)) : STOP_HERE()),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    expect(stored()).toContain(A);
    type("are you there");
    enter();
    expect((await screen.findByTestId("agent-send-notice")).textContent).toContain("deleted in another tab");
    await waitFor(() => expect(composer().value).toBe("are you there"));
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(threadState()).toBe("new");
    expect(stored()).not.toContain(A);
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([B]);
    deleted = false;
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(2));
    expect(f.find("POST", "/api/agent/chat")[1]!.body).not.toHaveProperty("conversationId");
  });
});

describe("remembering (WARN 2, WARN 3)", () => {
  it("a remembered thread older than the list's page is asked for by id and shows", async () => {
    localStorage.setItem(STORE_KEY, C);
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${C}`]: detail(CONV_C),
    });
    renderLayer();
    openDock();
    expect(await screen.findByText("Old moodboard answer 1")).toBeTruthy();
    expect(f.find("GET", `/api/agent/conversations/${A}`)).toHaveLength(0);
  });

  it("a new chat's id is remembered when its run starts, not when it ends", async () => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("empty"));
    type("start something");
    enter();
    await act(async () => body.push(JSON.stringify({ type: "start", conversationId: A, runId: "r_1", model: "claude-sonnet-5-5" })));
    await waitFor(() => expect(stored()).toContain(A));
    fireEvent.click(screen.getByTestId("agent-stop"));
  });
});

describe("keyboard (WARN 5)", () => {
  const setup = async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`PATCH /api/agent/conversations/${A}`]: () => json({ conversation: { ...CONV_A, title: "Hero, final" } }),
      [`DELETE /api/agent/conversations/${B}`]: () => new Response(null, { status: 204 }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    return f;
  };

  it("Enter and Esc in rename hand focus back to the row's Rename", async () => {
    await setup();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    fireEvent.keyDown(within(row(A)).getByTestId("agent-thread-rename"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(within(row(A)).getByTestId("agent-conversation-rename")));
    expect(dockView()).toBe("thread");
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const input = within(row(A)).getByTestId("agent-thread-rename");
    fireEvent.change(input, { target: { value: "Hero, final" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(within(row(A)).getByTestId("agent-conversation-rename")));
  });

  it("the delete confirm focuses Keep; Esc closes the confirm first and keeps the dock open", async () => {
    const f = await setup();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation-delete"));
    const keep = within(row(B)).getByTestId("agent-conversation-keep");
    expect(document.activeElement).toBe(keep);
    fireEvent.keyDown(keep, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("agent-delete-confirm")).toBeNull());
    expect(dockView()).toBe("thread");
    expect(screen.getByTestId("agent-conversations")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(row(B)).getByTestId("agent-conversation-delete")));
    fireEvent.click(within(row(B)).getByTestId("agent-conversation-delete"));
    fireEvent.click(within(row(B)).getByTestId("agent-conversation-keep"));
    expect(screen.queryByTestId("agent-delete-confirm")).toBeNull();
    expect(f.find("DELETE", `/api/agent/conversations/${B}`)).toHaveLength(0);
  });
});

describe("titles and folding (NIT 1, NIT 2)", () => {
  it("a rename that is blank once cleaned is ignored", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`PATCH /api/agent/conversations/${A}`]: () => json({ conversation: { ...CONV_A, title: "Conversation" } }),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    fireEvent.click(within(row(A)).getByTestId("agent-conversation-rename"));
    const input = within(row(A)).getByTestId("agent-thread-rename");
    fireEvent.change(input, { target: { value: " ​\u0007‮ " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(f.find("PATCH", `/api/agent/conversations/${A}`)).toHaveLength(0);
    expect(within(row(A)).getByTestId("agent-conversation").textContent).toContain("Hero pass");
  });

  it("a restored thread with no turns keeps the dock folded", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => json({ conversation: CONV_A, messages: [] }),
    });
    renderLayer();
    openDock();
    await waitFor(() => expect(threadState()).toBe("ready"));
    await tick();
    expect(dockView()).toBe("focus");
  });
});
