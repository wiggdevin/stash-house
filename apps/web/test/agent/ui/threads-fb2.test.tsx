/**
 * W1-C fix batch 2: one pending thread operation per dock. Each test is a schedule from the batch 1 verification
 * (B1-B6, W1, W2, W4), written first against 478b9617 and asserting only what a person or a caller can see: the requests
 * made, the turns, the open thread, the list, the tray and focus. No real chat turn: every route is a fetch mock.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, deleteThread, getSession, openThread, refreshThreads, renameThread, resetSession, restoreThread, sendBlocked, sendChat } from "@/agent-ui/store";
import { renderLayer } from "./layer";
import { controlledBody, json, mockFetch, ndjson } from "./helpers";

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };
const A = `c_${"a".repeat(32)}`;
const B = `c_${"b".repeat(32)}`;
const C = `c_${"c".repeat(32)}`;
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
const BUSY = () => json({ error: "the agent is still working in this canvas", code: "busy" }, 409);
const GONE = () => json({ type: "error", message: "conversation not found", code: "not_found" }, 404);
const line = (e: object) => JSON.stringify(e);

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const tick = () => act(settle);
const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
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
const userTexts = () => getSession(SCOPE).turns.flatMap((t) => (t.role === "user" ? [t.text] : []));
const lastReply = () => getSession(SCOPE).turns.at(-1);

beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("B1: a direct send (site start, SitePlanner) goes through the dock's guard", () => {
  it("a direct send while the last chat restores is not held and then aimed at the restored thread", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => late.promise,
      "POST /api/agent/chat": STOP_HERE,
    });
    const restoring = restoreThread(SCOPE);
    await settle();
    expect(getSession(SCOPE).thread).toBe("loading");
    const sending = sendChat(SCOPE, "build the hero", CTX);
    late.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) }));
    await Promise.all([restoring, sending]);
    expect(getSession(SCOPE).conversationId).toBe(A);
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
  });

  it("a direct send while another thread opens is not sent to the thread that is leaving", async () => {
    const late = deferred();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => late.promise,
      "POST /api/agent/chat": STOP_HERE,
    });
    await restoreThread(SCOPE);
    expect(getSession(SCOPE).conversationId).toBe(A);
    const opening = openThread(SCOPE, B);
    await sendChat(SCOPE, "build the hero", CTX);
    expect(f.find("POST", "/api/agent/chat").filter((c) => (c.body as { conversationId?: string }).conversationId === A)).toHaveLength(0);
    late.resolve(json({ conversation: CONV_B, messages: messages(B, CONV_B.title) }));
    await opening;
  });

  it("a direct send the server refuses as busy keeps its turn and the error in the thread", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": BUSY,
    });
    await restoreThread(SCOPE);
    await sendChat(SCOPE, "build the hero", CTX);
    expect(userTexts()).toContain("build the hero");
    const last = lastReply();
    expect(last?.role === "assistant" && last.error).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBe(A);
  });

  it("a direct send to a thread deleted in another tab keeps its turn and the error; the id is forgotten", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      "POST /api/agent/chat": GONE,
    });
    await restoreThread(SCOPE);
    await sendChat(SCOPE, "build the hero", CTX);
    expect(userTexts()).toEqual(["build the hero"]);
    const last = lastReply();
    expect(last?.role === "assistant" && last.error).toBeTruthy();
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(stored()).not.toContain(A);
  });
});

describe("B2: a failed thread read is failed with Retry, never empty or new", () => {
  it("a restored thread whose read answers 501 is failed, not empty, and Send waits", async () => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => json({ error: "not built" }, 501),
    });
    await restoreThread(SCOPE);
    expect(getSession(SCOPE).thread).toBe("failed");
    expect(sendBlocked(getSession(SCOPE))).toBe("failed");
  });

  it("an open from New chat that fails is failed with Retry; Send waits; Retry opens that thread", async () => {
    let fail = false;
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: () => (fail ? json({ error: "database is locked" }, 500) : detail(CONV_B)()),
      "POST /api/agent/chat": STOP_HERE,
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    fireEvent.click(screen.getByTestId("agent-new-chat"));
    await waitFor(() => expect(threadState()).toBe("new"));
    fail = true;
    await openSwitcher();
    fireEvent.click(within(row(B)).getByTestId("agent-conversation"));
    expect(await screen.findByTestId("agent-thread-failed")).toBeTruthy();
    type("for palette");
    enter();
    await tick();
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    expect(composer().value).toBe("for palette");
    fail = false;
    fireEvent.click(screen.getByTestId("agent-thread-retry"));
    expect(await screen.findByText("Palette notes answer 1")).toBeTruthy();
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toMatchObject({ conversationId: B, message: "for palette" });
  });

  it("an open from the empty state that fails is failed, not empty", async () => {
    let list: (typeof CONV_A)[] = [];
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: list }),
      [`GET /api/agent/conversations/${A}`]: () => json({ error: "database is locked" }, 500),
    });
    await restoreThread(SCOPE);
    expect(getSession(SCOPE).thread).toBe("empty");
    list = [CONV_A];
    await refreshThreads(SCOPE);
    await openThread(SCOPE, A);
    expect(getSession(SCOPE).thread).toBe("failed");
    expect(sendBlocked(getSession(SCOPE))).toBe("failed");
  });
});

describe("B3: a same-thread open during a restore never leaves Send loading", () => {
  it("restore reads A, A is opened by hand, the restore answers, A is deleted, the hand open answers: Send is free", async () => {
    const first = deferred();
    const second = deferred();
    const reads = [first.promise, second.promise];
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: () => reads.shift() ?? detail(CONV_A)(),
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
    });
    const restoring = restoreThread(SCOPE);
    await settle();
    expect(getSession(SCOPE).thread).toBe("loading");
    const opening = openThread(SCOPE, A);
    first.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) }));
    await restoring;
    await deleteThread(SCOPE, A);
    second.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) }));
    await opening;
    await settle();
    expect(getSession(SCOPE).thread).not.toBe("loading");
    expect(sendBlocked(getSession(SCOPE))).toBeNull();
  });
});

describe("B5: a send handed back never drops its text", () => {
  it("audit 9: refreshing after busy keeps unsent words until that text is sent", async () => {
    const post = deferred();
    let sendCount = 0;
    let turnCount = 0;
    const history = () => json({ conversation: CONV_A, messages: messages(A, CONV_A.title).slice(0, ++turnCount === 1 ? 1 : 2) });
    const finish = () => ndjson(`${line({ type: "start", conversationId: A, runId: "r_1", model: "claude-sonnet-5-5" })}\n${line({ type: "done", conversationId: A, answer: "Sent." })}\n`);
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: history,
      "POST /api/agent/chat": () => (++sendCount === 1 ? post.promise : finish()),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass question 0");
    type("unsent words");
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    type("next draft");
    await act(async () => post.resolve(BUSY()));
    enter();
    await within(screen.getByTestId("agent-thread")).findByText("Sent.");
    expect(screen.getByText("Hero pass answer 1")).toBeTruthy();
    expect(userTexts()).toContain("unsent words");
    type("unsent words");
    enter();
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(3));
    await waitFor(() => expect(userTexts().filter((text) => text === "unsent words")).toHaveLength(1));
  });

  for (const [name, answer, word] of [
    ["busy", BUSY, "answering in another tab"],
    ["gone", GONE, "deleted in another tab"],
  ] as const) {
    it(`a ${name} refusal while the composer holds another draft keeps both texts`, async () => {
      const post = deferred();
      const f = mockFetch({
        "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
        [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
        "POST /api/agent/chat": () => post.promise,
      });
      renderLayer();
      openDock();
      await screen.findByText("Hero pass answer 1");
      type("first words");
      enter();
      await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
      type("second words");
      await act(async () => post.resolve(answer()));
      expect((await screen.findByTestId("agent-send-notice")).textContent).toContain(word);
      expect(screen.getByTestId("agent-send-notice").textContent).not.toContain("your message is back");
      expect(composer().value).toBe("second words");
      expect(userTexts()).toContain("first words");
    });
  }
});

it("audit 10: opening a vanished recent chat takes the dock back to New chat", async () => {
  mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
    [`GET /api/agent/conversations/${A}`]: GONE,
  });
  resetSession(SCOPE);
  renderLayer();
  openDock();
  fireEvent.click(await screen.findByTestId("agent-expand"));
  await openSwitcher();
  fireEvent.click(within(row(A)).getByText(CONV_A.title));
  expect((await screen.findByTestId("agent-send-notice")).textContent).toBe("That chat no longer exists.");
  expect(screen.getByTestId("agent-thread-title").textContent).toContain("New chat");
  expect(threadState()).toBe("new");
});

describe("B6: a delete and a send of the same thread never overlap", () => {
  it("Send while the open thread's delete is on the way: the deleted thread never comes back", async () => {
    const del = deferred();
    const body = controlledBody();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`DELETE /api/agent/conversations/${A}`]: () => del.promise,
      "POST /api/agent/chat": () => ndjson(body.body),
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
    deleteRow(A);
    type("to hero pass");
    enter();
    await tick();
    body.push(line({ type: "start", conversationId: A, runId: "r_1", model: "claude-sonnet-5-5" }));
    await tick();
    await act(async () => del.resolve(new Response(null, { status: 204 })));
    await tick();
    body.push(line({ type: "done", conversationId: A, answer: "ok" }));
    body.close();
    await tick();
    await tick();
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(stored()).not.toContain(A);
  });

  it("a delete of the thread that is sending is refused until the stream settles", async () => {
    const body = controlledBody();
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`DELETE /api/agent/conversations/${A}`]: () => new Response(null, { status: 204 }),
      "POST /api/agent/chat": () => ndjson(body.body),
    });
    await restoreThread(SCOPE);
    const sending = sendChat(SCOPE, "still talking", CTX);
    await settle();
    expect(getSession(SCOPE).busy).toBe(true);
    await deleteThread(SCOPE, A);
    expect(f.find("DELETE", `/api/agent/conversations/${A}`)).toHaveLength(0);
    body.push(line({ type: "done", conversationId: A, answer: "ok" }));
    body.close();
    await sending;
    expect(getSession(SCOPE).conversationId).toBe(A);
  });
});

describe("W1: the restore picks from the list that shows", () => {
  it("a refresh that lands while the restore's list waits never leaves a pick the shown list disagrees with", async () => {
    const r1 = deferred();
    let reads = 0;
    mockFetch({
      "GET /api/agent/conversations": () => (reads++ ? json({ conversations: [{ ...CONV_B, updatedAt: "2026-12-11T10:00:00.000Z" }, CONV_A] }) : r1.promise),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`GET /api/agent/conversations/${B}`]: detail(CONV_B),
    });
    const restoring = restoreThread(SCOPE);
    await refreshThreads(SCOPE);
    r1.resolve(json({ conversations: [CONV_A, CONV_B] }));
    await restoring;
    await settle();
    const s = getSession(SCOPE);
    expect(s.conversationId).toBe(s.threads?.[0]?.id);
  });
});

describe("W2: only the newest list operation writes", () => {
  it("an older refresh that fails after a newer one landed writes no failure note", async () => {
    const r1 = deferred();
    let reads = 0;
    mockFetch({ "GET /api/agent/conversations": () => (reads++ ? json({ conversations: [CONV_A] }) : r1.promise) });
    const older = refreshThreads(SCOPE);
    await refreshThreads(SCOPE);
    r1.resolve(json({ error: "database is locked" }, 500));
    await older;
    expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A]);
    expect(getSession(SCOPE).threadsNote).toBeNull();
  });

  it("a rename that lands after a later list read still shows its title", async () => {
    const patch = deferred();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`PATCH /api/agent/conversations/${A}`]: () => patch.promise,
    });
    await refreshThreads(SCOPE);
    const renaming = renameThread(SCOPE, A, "Hero, final");
    await refreshThreads(SCOPE);
    patch.resolve(json({ conversation: { ...CONV_A, title: "Hero, final" } }));
    await renaming;
    expect(getSession(SCOPE).threads?.[0]?.title).toBe("Hero, final");
  });
});

describe("W4: focus after a delete lands on a real target", () => {
  const setup = async (del: () => Response | Promise<Response>) => {
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B, CONV_C] }),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
      [`DELETE /api/agent/conversations/${A}`]: del,
      [`DELETE /api/agent/conversations/${B}`]: del,
    });
    renderLayer();
    openDock();
    await screen.findByText("Hero pass answer 1");
    await openSwitcher();
  };

  it("deleting the open thread puts focus in the composer", async () => {
    await setup(() => new Response(null, { status: 204 }));
    deleteRow(A);
    await waitFor(() => expect(threadState()).toBe("new"));
    await waitFor(() => expect(document.activeElement).toBe(composer()));
  });

  it("deleting another thread puts focus on the nearest remaining row", async () => {
    await setup(() => new Response(null, { status: 204 }));
    deleteRow(B);
    await waitFor(() => expect(row(B)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(within(row(C)).getByTestId("agent-conversation")));
  });

  it("a delete that fails puts focus back on that row's Delete", async () => {
    await setup(() => json({ error: "database is locked" }, 500));
    deleteRow(B);
    await waitFor(() => expect(screen.getByTestId("agent-history-note").textContent).toContain("database is locked"));
    await waitFor(() => expect(document.activeElement).toBe(within(row(B)).getByTestId("agent-conversation-delete")));
  });
});

describe("New chat during a restore (kept)", () => {
  it("New chat while the last chat loads wins over the late answer", async () => {
    const late = deferred();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [CONV_A] }),
      [`GET /api/agent/conversations/${A}`]: () => late.promise,
    });
    const restoring = restoreThread(SCOPE);
    await settle();
    resetSession(SCOPE);
    late.resolve(json({ conversation: CONV_A, messages: messages(A, CONV_A.title) }));
    await restoring;
    expect(getSession(SCOPE).conversationId).toBeNull();
    expect(getSession(SCOPE).thread).toBe("new");
    expect(sendBlocked(getSession(SCOPE))).toBeNull();
  });
});

describe("advisor checks (fix batch 2 review)", () => {
  it("New chat while the restore's list read is on the way still gets the list", async () => {
    const list = deferred();
    let reads = 0;
    mockFetch({
      "GET /api/agent/conversations": () => (reads++ ? json({ conversations: [CONV_A, CONV_B] }) : list.promise),
      [`GET /api/agent/conversations/${A}`]: detail(CONV_A),
    });
    const restoring = restoreThread(SCOPE);
    await settle();
    resetSession(SCOPE);
    list.resolve(json({ conversations: [CONV_A, CONV_B] }));
    await restoring;
    await waitFor(() => expect(getSession(SCOPE).threads?.map((c) => c.id)).toEqual([A, B]));
    expect(getSession(SCOPE).thread).toBe("new");
    expect(getSession(SCOPE).conversationId).toBeNull();
  });

  it.each([
    ["200", () => json({ conversations: [] }), null],
    ["500", () => json({ error: "database is locked" }, 500), "Chat history could not be loaded."],
    ["501", () => json({ error: "not built" }, 501), "Chat history is not available yet."],
  ])("the library dock only reads its list (%s), as at 478b9617: it stays idle and Send is not blocked", async (_, answer, note) => {
    const LIB = { type: "library" as const };
    mockFetch({ "GET /api/agent/conversations": answer as () => Response });
    await restoreThread(LIB);
    expect(getSession(LIB).thread).toBe("idle");
    expect(getSession(LIB).threads).toEqual([]);
    expect(getSession(LIB).threadsNote).toBe(note);
    expect(sendBlocked(getSession(LIB))).toBeNull();
  });
});
