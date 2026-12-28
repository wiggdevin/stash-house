// @vitest-environment jsdom
/** The agent's "chat:new": accepted while the reply runs, carried out only once that reply has finished. */
import type { AgentScope, ChatEvent } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname, useRouter: () => ({ push: vi.fn(), back: vi.fn(), refresh: vi.fn() }) }));

import { __resetClientBridge, ClientCommandBridge, executeClientCommand, setFollowAgent } from "@/agent-ui/client-bridge-ui";
import { __resetAgentStores, getSession, resetSession, sendChat, stopChat } from "@/agent-ui/store";
import { registerDockThreadActions } from "@/agent-ui/thread-actions";
import { controlledBody, convOf, json, mockFetch, ndjson } from "../agent/ui/helpers";
import { renderLayer } from "../agent/ui/layer";
import { installFakeNext, type FakeNext } from "./fake-next";

const LIBRARY: AgentScope = { type: "library" }, CANVAS: AgentScope = { type: "canvas", canvasId: "c1" };
const CONV = "c_" + "7".repeat(32);
type Ack = { commandId: string; ok: boolean; reason?: string; result?: Record<string, unknown> };

let fake: FakeNext;
const offs: (() => void)[] = [];
beforeEach(() => { fake = installFakeNext("/"); localStorage.clear(); __resetAgentStores(); __resetClientBridge(); document.body.innerHTML = ""; });
afterEach(() => { offs.splice(0).forEach((off) => off()); cleanup(); fake.uninstall(); __resetAgentStores(); __resetClientBridge(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function showCanvas(id: string) {
  const host = document.createElement("div");
  host.setAttribute("data-testid", "canvas-host"); host.setAttribute("data-canvas-id", id);
  document.body.appendChild(host);
}
const settled = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

/** A chat with the bridge mounted, whose agent has asked for a new chat and been told yes (or `ack`'s answer). */
async function asked(scope: AgentScope, ack: () => Response | Promise<Response> = () => json({ acked: true }), viaDock = false) {
  const stream = controlledBody();
  const f = mockFetch({
    "POST /api/agent/chat": () => ndjson(stream.body),
    "POST /api/agent/client-ack": ack,
    "GET /api/agent/conversations": () => json({ conversations: [convOf(CONV, "Old chat", scope.type === "canvas" ? "canvas:c1" : "library")] }),
    "GET /api/*": () => json({}, 404),
  });
  render(<ClientCommandBridge />);
  const push = (e: ChatEvent) => stream.push(JSON.stringify(e));
  if (viaDock) {
    renderLayer({ canvasId: "c1" });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "clear the chat" } });
    await settled();
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
    await vi.waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
  }
  const sent = viaDock ? undefined : sendChat(scope, "clear the chat", { surface: scope.type === "canvas" ? "canvas" : "library", selectedNodeIds: [], itemIds: [] });
  push({ type: "start", conversationId: CONV, runId: "r_1", model: "claude-opus-5-6" } as ChatEvent);
  push({ type: "client_command", commandId: "cmd_new", command: { type: "activate_action", actionId: "chat:new" }, expiresInMs: 13_000, issuedAt: new Date().toISOString(), origin: { workspaceId: "local", canvasId: scope.type === "canvas" ? scope.canvasId : null } } as ChatEvent);
  const acks = () => f.find("POST", "/api/agent/client-ack").map((c) => c.body as Ack);
  await vi.waitFor(() => expect(acks()).toHaveLength(1));
  await settled();
  const finish = async (...events: ChatEvent[]) => {
    await act(async () => { try { events.forEach(push); stream.close(); } catch { /* stopped: already cancelled */ } await sent; });
    await settled();
  };
  return { f, acks, push, finish };
}
const text = (t: string) => ({ type: "text", text: t }) as ChatEvent;
const done = { type: "done", conversationId: CONV, answer: "" } as ChatEvent;

describe("chat:new", () => {
  it.each([
    ["the library", LIBRARY, null],
    ["a canvas", CANVAS, "c1"],
    ["the library while the tab shows a canvas", LIBRARY, "c1"],
    ["a canvas the tab has left", CANVAS, null],
  ] as const)("in %s: the reply is not cut off, then a new chat starts and the old one is listed", async (_name, scope, shown) => {
    if (shown) showCanvas(shown);
    const toCanvas = vi.fn();
    window.addEventListener("stash:client-command", toCanvas);
    offs.push(() => window.removeEventListener("stash:client-command", toCanvas));
    const chat = await asked(scope);
    expect(chat.acks()[0]).toMatchObject({ commandId: "cmd_new", ok: true, result: { actionId: "chat:new" } });
    expect(toCanvas).not.toHaveBeenCalled();

    chat.push(text("Starting a new chat."));
    await vi.waitFor(() => expect(JSON.stringify(getSession(scope).turns)).toContain("Starting a new chat."));
    expect(getSession(scope)).toMatchObject({ busy: true, conversationId: CONV });
    expect(chat.f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(false);

    await chat.finish(done);
    expect(getSession(scope)).toMatchObject({ busy: false, conversationId: null, turns: [], thread: "new" });
    expect(getSession(scope).threads?.map((c) => c.id)).toEqual([CONV]);
    expect(chat.f.calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("works with Follow agent off", async () => {
    setFollowAgent(false);
    const chat = await asked(LIBRARY);
    expect(chat.acks()[0]!.ok).toBe(true);
    await chat.finish(done);
    expect(getSession(LIBRARY).conversationId).toBeNull();
  });

  it("does nothing when the reply is stopped", async () => {
    const chat = await asked(LIBRARY);
    act(() => stopChat(LIBRARY));
    await chat.finish(done);
    expect(getSession(LIBRARY).conversationId).toBe(CONV);
    expect(getSession(LIBRARY).turns).toHaveLength(2);
  });

  it.each([
    ["an error", [{ type: "error", code: "agent_error", message: "Out of credit" } as ChatEvent]],
    ["an error, then done", [{ type: "error", code: "agent_error", message: "Out of credit" } as ChatEvent, done]],
    ["a stream that breaks off", []],
  ])("does nothing when the reply ends with %s", async (_name, events) => {
    const chat = await asked(LIBRARY);
    await chat.finish(...events);
    expect(getSession(LIBRARY)).toMatchObject({ busy: false, conversationId: CONV });
    expect(getSession(LIBRARY).turns).toHaveLength(2);
  });

  it("does nothing when the user has already moved to another chat", async () => {
    const chat = await asked(LIBRARY), startFresh = vi.fn();
    offs.push(registerDockThreadActions(LIBRARY, { open: vi.fn(), newChat: vi.fn(), startFresh, remove: vi.fn() }));
    act(() => resetSession(LIBRARY));
    await chat.finish(done);
    expect(startFresh).not.toHaveBeenCalled();
  });

  it("does nothing when the agent was told it failed", async () => {
    const chat = await asked(LIBRARY, () => json({ acked: false }, 404));
    await chat.finish(done);
    expect(getSession(LIBRARY).conversationId).toBe(CONV);
  });

  describe("when the acknowledgement is answered late", () => {
    const yes = () => json({ acked: true }), no = () => json({ acked: false }, 404);
    /** A chat whose acknowledgement stays open until the test answers it. */
    async function held(scope: AgentScope = LIBRARY, viaDock = false) {
      let resolve!: (r: Response) => void, reject!: (e: Error) => void;
      const response = new Promise<Response>((a, b) => { resolve = a; reject = b; });
      const chat = await asked(scope, () => response, viaDock);
      const answer = async (r: Response | Error) => { await act(async () => { if (r instanceof Error) reject(r); else resolve(r); }); await settled(); };
      return { ...chat, answer };
    }
    const kept = () => { expect(getSession(LIBRARY)).toMatchObject({ busy: false, conversationId: CONV }); expect(getSession(LIBRARY).turns).toHaveLength(2); };
    const fresh = () => { expect(getSession(LIBRARY)).toMatchObject({ busy: false, conversationId: null, turns: [], thread: "new" }); expect(getSession(LIBRARY).threads?.map((c) => c.id)).toEqual([CONV]); };

    it.each([
      ["accepted before the reply finishes", yes, "before", fresh],
      ["accepted after the reply finishes", yes, "after", fresh],
      ["refused before the reply finishes", no, "before", kept],
      ["refused after the reply finishes", no, "after", kept],
      ["lost before the reply finishes", () => new Error("network"), "before", kept],
      ["lost after the reply finishes", () => new Error("network"), "after", kept],
    ] as const)("%s", async (_name, response, when, check) => {
      const chat = await held();
      if (when === "before") {
        await chat.answer(response());
        expect(getSession(LIBRARY)).toMatchObject({ busy: true, conversationId: CONV });
        await chat.finish(done);
      } else {
        await chat.finish(done);
        kept(); // not on a guess
        await chat.answer(response());
      }
      check();
    });

    it("never answered: the chat stays, and is free for the next message", async () => {
      const chat = await held();
      await chat.finish(done);
      kept();
      expect(getSession(LIBRARY).threads?.map((c) => c.id)).toEqual([CONV]);
    });

    it("accepted only past the command's deadline: the chat stays", async () => {
      const chat = await held(), now = Date.now();
      await chat.finish(done);
      vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      await chat.answer(yes());
      kept();
    });

    it("accepted after the reply was stopped: the chat stays", async () => {
      const chat = await held();
      act(() => stopChat(LIBRARY));
      await chat.finish(done);
      await chat.answer(yes());
      kept();
    });

    it("accepted after the user moved to another chat: that chat is left alone", async () => {
      const chat = await held(), startFresh = vi.fn();
      offs.push(registerDockThreadActions(LIBRARY, { open: vi.fn(), newChat: vi.fn(), startFresh, remove: vi.fn() }));
      await chat.finish(done);
      act(() => resetSession(LIBRARY));
      await chat.answer(yes());
      expect(startFresh).not.toHaveBeenCalled();
    });

    it("accepted after the stores were reset for another workspace: nothing starts there", async () => {
      const chat = await held(), startFresh = vi.fn();
      await chat.finish(done);
      act(() => __resetAgentStores());
      offs.push(registerDockThreadActions(LIBRARY, { open: vi.fn(), newChat: vi.fn(), startFresh, remove: vi.fn() }));
      await chat.answer(yes());
      expect(startFresh).not.toHaveBeenCalled();
    });

    it.each(["running", "finished"] as const)("accepted once a newer message is %s: neither it nor the chat is cut off", async (state) => {
      const chat = await held();
      await chat.finish(done);
      const next = controlledBody();
      vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("/api/agent/chat") ? ndjson(next.body) : json({ conversations: [] })));
      const sent = sendChat(LIBRARY, "one more thing", { surface: "library", selectedNodeIds: [], itemIds: [] });
      await act(async () => next.push(JSON.stringify({ type: "start", conversationId: CONV, runId: "r_2", model: "claude-opus-5-6" })));
      const end = async () => { await act(async () => { next.push(JSON.stringify(done)); next.close(); await sent; }); await settled(); };
      if (state === "finished") await end();
      await chat.answer(yes());
      expect(getSession(LIBRARY)).toMatchObject({ busy: state === "running", conversationId: CONV });
      expect(getSession(LIBRARY).turns).toHaveLength(4);
      if (state === "running") await end();
      expect(getSession(LIBRARY).turns).toHaveLength(4);
      expect(JSON.stringify(getSession(LIBRARY).turns.at(-1))).not.toContain("stopped");
    });

    it("in the real dock, accepted after the reply finishes: an unsent draft is kept", async () => {
      showCanvas("c1");
      const chat = await held(CANVAS, true);
      await chat.finish(text("Starting a new chat."), done);
      fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "next idea" } });
      expect(getSession(CANVAS).conversationId).toBe(CONV);
      await chat.answer(yes());
      expect(getSession(CANVAS)).toMatchObject({ busy: false, conversationId: null, turns: [] });
      expect((screen.getByTestId("agent-composer") as HTMLTextAreaElement).value).toBe("next idea");
    });
  });

  it("uses the open dock's quiet start, so nothing opens and no focus moves", async () => {
    const chat = await asked(LIBRARY), startFresh = vi.fn(() => resetSession(LIBRARY)), newChat = vi.fn();
    offs.push(registerDockThreadActions(LIBRARY, { open: vi.fn(), newChat, startFresh, remove: vi.fn() }));
    expect(startFresh).not.toHaveBeenCalled();
    await chat.finish(done);
    expect(startFresh).toHaveBeenCalledTimes(1);
    expect(newChat).not.toHaveBeenCalled();
  });

  it("in the real dock, open: keeps an unsent draft and leaves the focus where it is", async () => {
    showCanvas("c1");
    const chat = await asked(CANVAS, undefined, true), outside = document.body.appendChild(document.createElement("input"));
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "next idea" } });
    act(() => outside.focus());
    await chat.finish(text("Starting a new chat."), done);
    expect(getSession(CANVAS)).toMatchObject({ busy: false, conversationId: null, turns: [] });
    expect((screen.getByTestId("agent-composer") as HTMLTextAreaElement).value).toBe("next idea");
    expect(document.activeElement).toBe(outside);
  });

  it("in the real dock, closed while the reply runs: stays closed and does not report a failed reply", async () => {
    showCanvas("c1");
    const chat = await asked(CANVAS, undefined, true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await settled();
    expect(screen.getByTestId("agent-pill").dataset.kind).toBe("working");
    await chat.finish(text("Starting a new chat."), done);
    expect(getSession(CANVAS).conversationId).toBeNull();
    expect(screen.getByTestId("agent-pill").dataset.kind).toBe("done");
    expect(screen.getByTestId("agent-view").textContent).toBe("New chat · View");
  });

  it("a first message refused while the dock is closed is not reported as a new chat", async () => {
    showCanvas("c1");
    let refuse!: (r: Response) => void;
    const f = mockFetch({ "POST /api/agent/chat": () => new Promise<Response>((r) => { refuse = r; }), "GET /api/agent/conversations": () => json({ conversations: [] }), "GET /api/*": () => json({}, 404) });
    renderLayer({ canvasId: "c1" });
    act(() => resetSession(CANVAS)); // the user's own New chat
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "hello" } });
    await settled();
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
    await vi.waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await settled();
    await act(async () => refuse(json({ error: "Busy", code: "busy" }, 409)));
    await settled();
    expect(getSession(CANVAS)).toMatchObject({ busy: false, conversationId: null, turns: [] });
    expect(screen.getByTestId("agent-pill").dataset.kind).toBe("done");
    expect(screen.getByTestId("agent-pill").textContent).not.toContain("New chat");
  });

  it("is refused for a command that came from no chat in this tab", async () => {
    mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }) });
    const out = await executeClientCommand("cmd_other", { type: "activate_action", actionId: "chat:new" }, { router: { push: vi.fn(), back: vi.fn() }, pathname: "/" });
    expect(out).toMatchObject({ ok: false, result: { reason: "unavailable" } });
  });
});
