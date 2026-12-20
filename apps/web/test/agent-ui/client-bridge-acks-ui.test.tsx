// @vitest-environment jsdom
// The client bridge's acknowledgements without the navigation verifier (split out of #13 into its own PR): failure
// reasons and wire safety, the chat store's refusals before anything runs, and the round trip through the server bridge.
import { CLIENT_ACK_BROWSER_REASONS, ClientCommandAckBodySchema, type AgentScope, type ChatEvent, type ClientCommand, type StoreScope } from "@stash/schema";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navState = vi.hoisted(() => ({
  push: vi.fn<(href: string, opts?: { scroll?: boolean }) => void>(),
  back: vi.fn<() => void>(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => ({ push: navState.push, back: navState.back, refresh: vi.fn() }),
}));

import { ackClientCommand, dispatchClientCommand, type ClientCommandResult } from "@/agent-server/client-bridge";
import { agentGlobals, closeRun, type LiveRun } from "@/agent-server/state";
import {
  __resetClientBridge,
  ClientCommandBridge,
  executeClientCommand,
  type ClientCommandOutcome,
  type CommandRouterLike,
} from "@/agent-ui/client-bridge-ui";
import {
  __resetAgentStores,
  registerClientCommandExecutor,
  sendChat,
  stopChat,
  type ClientCommandMeta,
} from "@/agent-ui/store";
import { clearSelection } from "@/library/stores";
import { controlledBody, json, mockFetch, ndjson } from "../agent/ui/helpers";
import { installFakeNext, type FakeNext } from "./fake-next";

type AckBody = { commandId: string; ok: boolean; reason?: string; result?: unknown; error?: string; revision?: number };
const WIRE_KEYS = ["commandId", "ok", "reason", "result", "error", "revision"];

const ackOk = () => mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }) });
const postedAcks = (f: ReturnType<typeof mockFetch>) => f.find("POST", "/api/agent/client-ack").map((c) => c.body as AckBody);
const here = () => `${window.location.pathname}${window.location.search}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Next's router, as the bridge sees it (see fake-next.ts): installed before each test, at "/". */
let fake: FakeNext;
/** A view Next has committed at `href`, in place of the current entry: where a test's page starts. */
const nextAt = (href: string) => fake.commit(href, "replace");
/** A navigation to `href` that Next has committed, pushing an entry (a link the person followed, say). */
const nextGo = (href: string) => fake.commit(href, "push");
/** The route whose content Next shows: what it rendered, which the address alone does not prove. */
const rendered = () => fake.shown();

/**
 * A router that lands on `land(href)` (default: the requested href) after `delayMs`, through Next (a push it commits
 * unless something newer takes its place); `onLand` then renders what the page would show there. `land` returning null
 * starts no navigation.
 */
function routerTo(opts: { delayMs?: number; land?: (href: string) => string | null; onLand?: (dest: string) => void } = {}): CommandRouterLike & {
  push: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
  back: ReturnType<typeof vi.fn>;
} {
  const go = (href: string, kind: "push" | "replace") => {
    const dest = opts.land ? opts.land(href) : href;
    if (dest !== null) fake.navigate(dest, kind, opts.delayMs ?? 0, () => opts.onLand?.(dest));
  };
  return {
    push: vi.fn((href: string) => go(href, "push")),
    replace: vi.fn((href: string) => go(href, "replace")),
    back: vi.fn(),
  };
}

/** The item modal (or the item page) for `id`, as ItemModal and ItemDetail render them. */
function mountItem(id: string, as: "modal" | "page" = "modal") {
  document.querySelectorAll('[data-testid="item-modal"], [data-testid="item-page"]').forEach((el) => el.remove());
  const body = document.createElement("div");
  body.setAttribute("data-testid", as === "modal" ? "item-modal-body" : "item-page");
  body.setAttribute("data-item-id", id);
  if (as === "page") {
    document.body.appendChild(body);
    return body;
  }
  const modal = document.createElement("div");
  modal.setAttribute("data-testid", "item-modal");
  modal.appendChild(body);
  document.body.appendChild(modal);
  return modal;
}

/** Undone after each test. */
const cleanups: (() => void)[] = [];

/** A timer that stops when the test ends, so a test that fails early leaves nothing running into the next one. */
function later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms);
  cleanups.push(() => clearTimeout(timer));
  return timer;
}

const meta = (over: Partial<ClientCommandMeta> = {}): ClientCommandMeta => ({ base: "/", expiresAt: null, workspaceId: null, canvasId: null, ...over });

function run(command: ClientCommand, env: Partial<Parameters<typeof executeClientCommand>[2]> & { router: CommandRouterLike }, id = "cmd_verify") {
  return executeClientCommand(id, command, { pathname: window.location.pathname, navigationWaitMs: 400, ...env });
}

beforeEach(() => {
  fake = installFakeNext("/");
  localStorage.clear();
  __resetAgentStores();
  __resetClientBridge();
  clearSelection();
  navState.push.mockReset();
  navState.back.mockReset();
  document.body.innerHTML = "";
});

afterEach(() => {
  for (const undo of cleanups.splice(0)) undo();
  cleanup();
  fake.uninstall();
  __resetAgentStores();
  __resetClientBridge();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});


describe("delegated commands: failures, timeouts and stale replies", () => {
  const focus: ClientCommand = { type: "focus_nodes", ids: [] };

  it("reports no_handler when nothing answers", async () => {
    ackOk();
    const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 50 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "no_handler" } });
  });

  it("a view's reply that comes past the deadline, before its timer has run, is acknowledged as expired, not ok", async () => {
    const f = ackOk();
    let reply: (() => void) | null = null;
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail;
      ev.preventDefault();
      reply = () => detail.respond({ ok: true, result: { focused: 1 } });
    };
    window.addEventListener("stash:client-command", onCommand);
    cleanups.push(() => window.removeEventListener("stash:client-command", onCommand));
    const ack = run(focus, { router: routerTo(), origin: meta({ expiresAt: Date.now() + 1000 }), delegatedTimeoutMs: 4000 });
    await vi.waitFor(() => expect(reply).not.toBeNull());
    // A busy tab: the view answers 1.2 s on, and the deadline's timer has not run yet.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 1200);
    reply!();
    expect(await ack).toMatchObject({ ok: false, result: { reason: "expired" } });
    expect(postedAcks(f)).toMatchObject([{ ok: false, reason: "expired" }]);
  });

  it("reports handler_timeout when a view claims the command but never answers", async () => {
    ackOk();
    const claim = (ev: Event) => ev.preventDefault();
    window.addEventListener("stash:client-command", claim);
    try {
      const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 50 });
      expect(ack).toMatchObject({ ok: false, result: { reason: "handler_timeout" } });
    } finally {
      window.removeEventListener("stash:client-command", claim);
    }
  });

  it("reports handler_timeout when the canvas is mounted but silent", async () => {
    ackOk();
    const host = document.createElement("div");
    host.setAttribute("data-testid", "canvas-host");
    document.body.appendChild(host);
    const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 50 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "handler_timeout" } });
  });

  it("ignores a reply that arrives after the timeout", async () => {
    const f = ackOk();
    let late: ((res: { ok: boolean }) => void) | undefined;
    const claim = (ev: Event) => {
      ev.preventDefault();
      late = (ev as CustomEvent<{ respond: (res: { ok: boolean }) => void }>).detail.respond;
    };
    window.addEventListener("stash:client-command", claim);
    try {
      const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 40 });
      late!({ ok: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(ack).toMatchObject({ ok: false, result: { reason: "handler_timeout" } });
      expect(postedAcks(f)).toHaveLength(1);
      expect(postedAcks(f)[0]!.ok).toBe(false);
    } finally {
      window.removeEventListener("stash:client-command", claim);
    }
  });

  it("keeps the first reply when a view answers twice, and passes its reason through", async () => {
    ackOk();
    const twice = (ev: Event) => {
      ev.preventDefault();
      const { respond } = (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail;
      respond({ ok: false, error: "Node not found", result: { reason: "preview_not_found", ids: ["n1"] } });
      respond({ ok: true });
    };
    window.addEventListener("stash:client-command", twice);
    try {
      const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 200 });
      expect(ack).toMatchObject({ ok: false, error: "Node not found", result: { reason: "preview_not_found", ids: ["n1"] } });
    } finally {
      window.removeEventListener("stash:client-command", twice);
    }
  });

  it("treats a reply without an explicit ok: true as a failure", async () => {
    ackOk();
    const loose = (ev: Event) => {
      ev.preventDefault();
      (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail.respond({ ok: "yes", result: { focused: 1 } });
    };
    window.addEventListener("stash:client-command", loose);
    try {
      const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 200 });
      expect(ack).toMatchObject({ ok: false, result: { reason: "client_error", focused: 1 } });
    } finally {
      window.removeEventListener("stash:client-command", loose);
    }
  });

  it("tags preview failures with a reason", async () => {
    ackOk();
    const ack = await run({ type: "interact_preview", action: "click" }, { router: routerTo(), delegatedTimeoutMs: 200 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "preview_not_found" } });
  });
});

describe("ack delivery and wire safety", () => {
  it("reports whether the server still waited for the ack", async () => {
    const cases: Array<[() => Response | Promise<Response>, ClientCommandOutcome["delivery"]]> = [
      [() => json({ acked: true }), "delivered"],
      [() => json({ acked: false }, 404), "stale"],
      [() => json({ error: "bad" }, 400), "rejected"],
      [() => json({ error: "down" }, 503), "failed"],
      [() => Promise.reject(new TypeError("network")), "failed"],
    ];
    for (const [reply, delivery] of cases) {
      mockFetch({ "POST /api/agent/client-ack": reply });
      const ack = await run({ type: "select_items", ids: ["a"] }, { router: routerTo() });
      expect(ack.delivery).toBe(delivery);
      vi.unstubAllGlobals();
    }
  });

  it("only ever posts the fields the ack route accepts, within its limits", async () => {
    const f = ackOk();
    const longError = "x".repeat(5000);
    const failing = (ev: Event) => {
      ev.preventDefault();
      (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail.respond({ ok: false, error: longError, result: { reason: "preview_failed", blob: "y".repeat(200_000) } });
    };
    window.addEventListener("stash:client-command", failing);
    try {
      await run({ type: "focus_nodes", ids: [] }, { router: routerTo(), getRevision: () => 1.5, delegatedTimeoutMs: 200 });
    } finally {
      window.removeEventListener("stash:client-command", failing);
    }
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const loop = (ev: Event) => {
      ev.preventDefault();
      (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail.respond({ ok: true, result: circular });
    };
    window.addEventListener("stash:client-command", loop);
    try {
      await run({ type: "focus_nodes", ids: [] }, { router: routerTo(), getRevision: () => -1, delegatedTimeoutMs: 200 });
    } finally {
      window.removeEventListener("stash:client-command", loop);
    }
    const [big, unserializable] = postedAcks(f);
    expect(big!.error).toHaveLength(4000);
    expect(big!.reason).toBe("preview_failed");
    expect(big!.result).toEqual({ reason: "preview_failed", truncated: true });
    expect(big!.revision).toBeUndefined();
    expect(unserializable).toEqual({ commandId: "cmd_verify", ok: true, result: { unserializable: true } });
    for (const body of postedAcks(f)) {
      for (const key of Object.keys(body)) expect(WIRE_KEYS).toContain(key);
      expect(JSON.stringify(body).length).toBeLessThan(128 * 1024);
    }
  });

  it("runs a replayed command id only once", async () => {
    const f = ackOk();
    navState.push.mockImplementation((href: string) => nextGo(href));
    const unregisterNone = registerClientCommandExecutor(null);
    unregisterNone();
    render(<ClientCommandBridge />);
    const command = { type: "client_command" as const, commandId: "cmd_replayed", command: { type: "navigate" as const, href: "/b/once" } };
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "POST /api/agent/chat": () =>
        ndjson(
          [
            { type: "start", conversationId: "c_" + "9".repeat(32), runId: "r_replay", model: "claude-opus-5-5" },
            command,
            command,
            { type: "done", conversationId: "c_" + "9".repeat(32), answer: "done" },
          ]
            .map((e) => JSON.stringify(e))
            .join("\n") + "\n",
        ),
    });
    void f;
    await sendChat({ type: "library" }, "Go once", { surface: "library", selectedNodeIds: [], itemIds: [] });
    await vi.waitFor(() => expect(here()).toBe("/b/once"));
    await new Promise((r) => setTimeout(r, 100));
    expect(navState.push).toHaveBeenCalledTimes(1);
  });

  it("sends a top-level reason only on negative acks, and only from the shared browser list", async () => {
    const f = ackOk();
    await run({ type: "select_items", ids: ["a"] }, { router: routerTo() });
    await run({ type: "navigate", href: "//elsewhere.example/x" }, { router: routerTo() });
    const odd = (ev: Event) => {
      ev.preventDefault();
      (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail.respond({ ok: false, error: "x", result: { reason: "timeout" } });
    };
    window.addEventListener("stash:client-command", odd);
    try {
      await run({ type: "focus_nodes", ids: [] }, { router: routerTo(), delegatedTimeoutMs: 200 });
    } finally {
      window.removeEventListener("stash:client-command", odd);
    }
    const [selected, missed, claimed] = postedAcks(f);
    expect(selected).not.toHaveProperty("reason");
    expect(missed).toMatchObject({ ok: false, reason: "invalid_href" });
    expect(claimed).toMatchObject({ ok: false, reason: "client_error" });
    for (const body of postedAcks(f)) expect(ClientCommandAckBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(true);
    for (const reason of [missed!.reason, claimed!.reason]) expect(CLIENT_ACK_BROWSER_REASONS).toContain(reason);
  });
});

const LIBRARY: AgentScope = { type: "library" };
const LIVE_CONV = "c_" + "7".repeat(32);
type CommandEvent = Extract<ChatEvent, { type: "client_command" }>;

/**
 * A chat whose stream stays open until end(). `flush` resolves once every event pushed so far has been received: it
 * pushes an event with a visible side effect and waits for it. Acks go to `ack` (default: accepted).
 */
function liveChat(opts: { scope?: AgentScope; chatPath?: string; ack?: (body: AckBody) => Response; routes?: Parameters<typeof mockFetch>[0] } = {}) {
  const scope = opts.scope ?? LIBRARY;
  const stream = controlledBody();
  const ack = (call: { body: unknown }) => (opts.ack ? opts.ack(call.body as AckBody) : json({ acked: true }));
  const f = mockFetch({
    [`POST ${opts.chatPath ?? "/api/agent/chat"}`]: () => ndjson(stream.body),
    "POST /api/agent/client-ack": ack,
    "POST /api/w/*": ack,
    ...opts.routes,
    "GET /api/*": () => json({ conversations: [] }),
  });
  const sent = sendChat(scope, "go", { surface: scope.type === "canvas" ? "canvas" : "library", selectedNodeIds: [], itemIds: [] });
  stream.push(JSON.stringify({ type: "start", conversationId: LIVE_CONV, runId: "r_live", model: "claude-opus-5-5" }));
  let marks = 0;
  const flush = async () => {
    let seen = false;
    const on = () => {
      seen = true;
    };
    window.addEventListener("stash:workspace-mutated", on);
    stream.push(JSON.stringify({ type: "tool_result", callId: `call_mark_${++marks}`, name: "create_board", ok: true, summary: "Created", error: null }));
    await vi.waitFor(() => expect(seen).toBe(true));
    window.removeEventListener("stash:workspace-mutated", on);
  };
  const command = (commandId: string, cmd: ClientCommand, extra: Partial<CommandEvent> = {}) =>
    stream.push(JSON.stringify({ type: "client_command", commandId, command: cmd, ...extra }));
  let ended = false;
  const end = async () => {
    if (!ended) {
      ended = true;
      try {
        stream.push(JSON.stringify({ type: "done", conversationId: LIVE_CONV, answer: "done" }));
        stream.close();
      } catch {
        // Already cancelled by a stop.
      }
    }
    await sent;
  };
  return { f, stream, flush, command, end };
}

const fresh = (expiresInMs: number, origin: CommandEvent["origin"] = { workspaceId: "local", canvasId: null }): Partial<CommandEvent> => ({
  expiresInMs,
  issuedAt: new Date().toISOString(),
  origin,
});

describe("the chat store refuses expired, displaced, cancelled and replayed commands before anything runs", () => {
  it("refuses a queued command whose deadline passed before the bridge mounted (server 100 ms, bridge at 160 ms)", async () => {
    const chat = liveChat();
    chat.command("cmd_late", { type: "navigate", href: "/b/late" }, fresh(75));
    await chat.flush();
    await sleep(160);
    render(<ClientCommandBridge />);
    await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(1));
    expect(navState.push).not.toHaveBeenCalled();
    expect(here()).toBe("/");
    expect(postedAcks(chat.f)[0]).toMatchObject({ commandId: "cmd_late", ok: false, reason: "expired" });
    await chat.end();
  });

  it("runs a queued command that is still within its deadline", async () => {
    navState.push.mockImplementation((href: string) => nextGo(href));
    const chat = liveChat();
    chat.command("cmd_in_time", { type: "navigate", href: "/b/on-time" }, fresh(5000));
    await chat.flush();
    render(<ClientCommandBridge />);
    await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(1));
    expect(postedAcks(chat.f)[0]).toMatchObject({ commandId: "cmd_in_time", ok: true });
    expect(here()).toBe("/b/on-time");
    await chat.end();
  });

  it("drops the queued commands of a stopped run, and of a finished one, without running or acking them", async () => {
    const stopped = liveChat();
    stopped.command("cmd_stopped", { type: "navigate", href: "/b/stopped" }, fresh(5000));
    await stopped.flush();
    stopChat(LIBRARY);
    await stopped.end();
    const finished = liveChat();
    finished.command("cmd_finished", { type: "navigate", href: "/b/finished" });
    await finished.flush();
    await finished.end();
    const ran = vi.fn();
    const refused = vi.fn();
    const off = registerClientCommandExecutor(ran, refused);
    off();
    render(<ClientCommandBridge />);
    await sleep(50);
    expect([ran.mock.calls.length, refused.mock.calls.length, navState.push.mock.calls.length]).toEqual([0, 0, 0]);
    expect(postedAcks(finished.f)).toHaveLength(0);
  });

  it("a canvas view's reply 90 ms after Stop is not acknowledged", async () => {
    const replies: (() => void)[] = [];
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ respond: (res: unknown) => void }>).detail;
      ev.preventDefault();
      replies.push(() => detail.respond({ ok: true, result: { focused: 1 } }));
    };
    window.addEventListener("stash:client-command", onCommand);
    try {
      nextAt("/canvas/c1");
      const host = document.createElement("div");
      host.setAttribute("data-testid", "canvas-host");
      host.setAttribute("data-canvas-id", "c1");
      document.body.appendChild(host);
      const scope: AgentScope = { type: "canvas", canvasId: "c1" };
      const chat = liveChat({ scope });
      render(<ClientCommandBridge />);
      chat.command("cmd_focus", { type: "focus_nodes", ids: ["n1"] }, fresh(5000, { workspaceId: "local", canvasId: "c1" }));
      await chat.flush();
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      stopChat(scope);
      await sleep(90);
      replies[0]!();
      await chat.end();
      await sleep(100);
      expect(postedAcks(chat.f).filter((a) => a.commandId === "cmd_focus")).toEqual([]);
    } finally {
      window.removeEventListener("stash:client-command", onCommand);
    }
  });

  it("keeps every live command id: past 4,096 a new command is refused rather than one forgotten, and no replay runs twice", async () => {
    const ran = vi.fn();
    const refused = vi.fn();
    const off = registerClientCommandExecutor(ran, refused);
    const chat = liveChat();
    // A replay is the same event again: same id, same issuedAt, same 13 s budget.
    const nav = fresh(13_000);
    chat.command("cmd_nav", { type: "navigate", href: "/b/once" }, nav);
    for (let i = 0; i < 4095; i++) chat.command(`cmd_other_${i}`, { type: "select_items", ids: [`it_${i}`] }, fresh(13_000));
    const extra = fresh(13_000);
    chat.command("cmd_extra", { type: "navigate", href: "/b/extra" }, extra);
    chat.command("cmd_nav", { type: "navigate", href: "/b/once" }, nav);
    chat.command("cmd_extra", { type: "navigate", href: "/b/extra" }, extra);
    await chat.flush();
    expect(ran.mock.calls.filter((c) => c[0] === "cmd_nav")).toHaveLength(1);
    expect(ran.mock.calls.filter((c) => c[0] === "cmd_extra")).toHaveLength(0);
    expect(ran).toHaveBeenCalledTimes(4096);
    expect(refused.mock.calls.map((c) => [c[0], (c[2] as { reason: string }).reason])).toEqual([
      ["cmd_extra", "unavailable"],
      ["cmd_extra", "unavailable"],
    ]);
    // Once their time (deadline plus a minute) has passed, the ids are forgotten and new commands run again.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 75_000);
    chat.command("cmd_later", { type: "navigate", href: "/b/later" }, { ...fresh(13_000), issuedAt: new Date(Date.now()).toISOString() });
    await chat.flush();
    expect(ran.mock.calls.filter((c) => c[0] === "cmd_later")).toHaveLength(1);
    off();
    await chat.end();
  });

  it("a command replayed within its deadline runs once, even after 256 newer commands", async () => {
    const ran = vi.fn();
    const refused = vi.fn();
    const off = registerClientCommandExecutor(ran, refused);
    const chat = liveChat();
    // A replay is the same event again: same id, same issuedAt, same 13 s budget.
    const nav = fresh(13_000);
    chat.command("cmd_nav", { type: "navigate", href: "/b/once" }, nav);
    for (let i = 0; i < 256; i++) chat.command(`cmd_other_${i}`, { type: "select_items", ids: [`it_${i}`] }, fresh(13_000));
    chat.command("cmd_nav", { type: "navigate", href: "/b/once" }, nav);
    await chat.flush();
    expect(ran.mock.calls.filter((c) => c[0] === "cmd_nav")).toHaveLength(1);
    expect(ran).toHaveBeenCalledTimes(257);
    expect(refused).not.toHaveBeenCalled();
    off();
    await chat.end();
  });

  it("a command refused while the tab is full does not keep new ones refused once room comes back, and its replay never runs", async () => {
    const ran = vi.fn();
    const refused = vi.fn();
    const off = registerClientCommandExecutor(ran, refused);
    const chat = liveChat();
    for (let i = 0; i < 4096; i++) chat.command(`cmd_live_${i}`, { type: "select_items", ids: [`it_${i}`] }, fresh(13_000));
    await chat.flush();
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now");
    const issuedNow = (budget: number) => ({ ...fresh(budget), issuedAt: new Date(Date.now()).toISOString() });
    // 60 s on, every live id is still kept (until 73 s): a new command is refused.
    clock.mockImplementation(() => realNow() + 60_000);
    const refusedOne = issuedNow(30_000);
    chat.command("cmd_refused", { type: "navigate", href: "/b/refused" }, refusedOne);
    await chat.flush();
    // 80 s on, those ids are past their time: a new command runs, and the refused one's replay (still in its deadline)
    // is refused again.
    clock.mockImplementation(() => realNow() + 80_000);
    chat.command("cmd_after", { type: "navigate", href: "/b/after" }, issuedNow(13_000));
    chat.command("cmd_refused", { type: "navigate", href: "/b/refused" }, refusedOne);
    await chat.flush();
    expect(ran.mock.calls.filter((c) => c[0] === "cmd_after")).toHaveLength(1);
    expect(ran.mock.calls.filter((c) => c[0] === "cmd_refused")).toHaveLength(0);
    expect(refused.mock.calls.map((c) => [c[0], (c[2] as { reason: string }).reason])).toEqual([
      ["cmd_refused", "unavailable"],
      ["cmd_refused", "unavailable"],
    ]);
    off();
    await chat.end();
  });

  it("drains a live run's queue in order and refuses the commands pushed out of it as displaced", async () => {
    const chat = liveChat();
    for (let i = 0; i < 18; i++) chat.command(`cmd_${i}`, { type: "select_items", ids: [`it_${i}`] }, fresh(5000));
    await chat.flush();
    render(<ClientCommandBridge />);
    await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(18));
    const acks = postedAcks(chat.f).map((a) => [a.commandId, a.ok, a.reason ?? null]);
    expect(acks.slice(0, 2)).toEqual([
      ["cmd_0", false, "displaced"],
      ["cmd_1", false, "displaced"],
    ]);
    expect(acks.slice(2)).toEqual(Array.from({ length: 16 }, (_, i) => [`cmd_${i + 2}`, true, null]));
    await chat.end();
  });

  it("runs a replayed event once, and gives a command held up on the way no fresh budget", async () => {
    const ran = vi.fn();
    const refused = vi.fn();
    const off = registerClientCommandExecutor(ran, refused);
    const chat = liveChat();
    chat.command("cmd_dup", { type: "close_modal" }, fresh(5000));
    chat.command("cmd_dup", { type: "close_modal" }, fresh(5000));
    // Issued 20 s before it arrived, with a 13 s budget: the stream's first command shows how long delivery takes.
    chat.command("cmd_held", { type: "close_modal" }, { ...fresh(13_000), issuedAt: new Date(Date.now() - 20_000).toISOString() });
    chat.command("cmd_old", { type: "close_modal" }, { ...fresh(15_000), issuedAt: new Date(Date.now() - 3_600_000).toISOString() });
    await chat.flush();
    expect(ran.mock.calls.map((c) => c[0])).toEqual(["cmd_dup"]);
    expect(refused.mock.calls.map((c) => [c[0], c[2].reason])).toEqual([
      ["cmd_held", "expired"],
      ["cmd_old", "expired"],
    ]);
    off();
    await chat.end();
  });

  it("refuses the stream's first command when it was held up past its deadline (750 ms budget, held 1601 ms)", async () => {
    const chat = liveChat();
    render(<ClientCommandBridge />);
    chat.command("cmd_held_first", { type: "navigate", href: "/b/late" }, { ...fresh(750), issuedAt: new Date(Date.now() - 1601).toISOString() });
    await chat.flush();
    await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(1));
    expect(postedAcks(chat.f)[0]).toMatchObject({ commandId: "cmd_held_first", ok: false, reason: "expired" });
    expect(navState.push).not.toHaveBeenCalled();
    expect(here()).toBe("/");
    await chat.end();
  });

  it("goes by the server's clock where it can: a tab clock behind it extends nothing, and one ahead of it refuses rather than runs late", async () => {
    const ran = vi.fn();
    const refused = vi.fn();
    const off = registerClientCommandExecutor(ran, refused);
    const skew = 11 * 60_000;
    // The server's clock is 11 minutes ahead of the tab's: a command that seems issued in the future shows it.
    const ahead = (ms: number) => ({ ...fresh(ms), issuedAt: new Date(Date.now() + skew).toISOString() });
    const chat = liveChat();
    chat.command("cmd_first", { type: "close_modal" }, ahead(5000));
    chat.command("cmd_second", { type: "close_modal" }, ahead(5000));
    await chat.flush();
    expect(ran.mock.calls.map((c) => c[0])).toEqual(["cmd_first", "cmd_second"]);
    const deadline = (ran.mock.calls[1]![2] as ClientCommandMeta).expiresAt!;
    expect(deadline - Date.now()).toBeGreaterThan(4000);
    expect(deadline - Date.now()).toBeLessThanOrEqual(5000);
    await chat.end();

    // The server's clock is 11 minutes behind. From the tab, that looks the same as a command held up for 11 minutes,
    // so it is refused rather than run late.
    const behind = liveChat();
    behind.command("cmd_behind", { type: "close_modal" }, { ...fresh(5000), issuedAt: new Date(Date.now() - skew).toISOString() });
    await behind.flush();
    expect(ran.mock.calls.map((c) => c[0])).toEqual(["cmd_first", "cmd_second"]);
    expect(refused.mock.calls.map((c) => [c[0], c[2].reason])).toEqual([["cmd_behind", "expired"]]);
    off();
    await behind.end();
  });

  it("after a switch to workspace B, refuses a workspace A command and acks it to A, never to B", async () => {
    nextAt("/w/wsA/b/board-1");
    const chat = liveChat({ chatPath: "/api/w/wsA/agent/chat" });
    chat.command("cmd_queued", { type: "navigate", href: "/b/board-2" }, fresh(5000, { workspaceId: "wsA", canvasId: null }));
    await chat.flush();
    nextGo("/w/wsB/b/other");
    render(<ClientCommandBridge />);
    chat.command("cmd_direct", { type: "apply_filters", query: { q: "x" } }, fresh(5000, { workspaceId: "wsA", canvasId: null }));
    await chat.flush();
    await vi.waitFor(() => expect(chat.f.find("POST", "/api/w/wsA/agent/client-ack")).toHaveLength(2));
    expect(chat.f.find("POST", "/api/w/wsB/agent/client-ack")).toHaveLength(0);
    expect(chat.f.find("POST", "/api/w/wsA/agent/client-ack").map((c) => [(c.body as AckBody).commandId, (c.body as AckBody).reason])).toEqual([
      ["cmd_queued", "workspace_mismatch"],
      ["cmd_direct", "workspace_mismatch"],
    ]);
    expect(navState.push).not.toHaveBeenCalled();
    expect(here()).toBe("/w/wsB/b/other");
    await chat.end();
  });

  it("refuses a command whose origin names another workspace than the page that started the run", async () => {
    nextAt("/w/wsA/");
    const chat = liveChat({ chatPath: "/api/w/wsA/agent/chat" });
    render(<ClientCommandBridge />);
    chat.command("cmd_foreign", { type: "navigate", href: "/b/x" }, fresh(5000, { workspaceId: "wsB", canvasId: null }));
    await chat.flush();
    await vi.waitFor(() => expect(chat.f.find("POST", "/api/w/wsA/agent/client-ack")).toHaveLength(1));
    expect(chat.f.find("POST", "/api/w/wsA/agent/client-ack")[0]!.body).toMatchObject({ ok: false, reason: "workspace_mismatch" });
    expect(navState.push).not.toHaveBeenCalled();
    await chat.end();
  });

  it("runs a canvas command while an item modal covers its canvas, and refuses it once another canvas is shown", async () => {
    const handled: string[] = [];
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ commandId: string; respond: (res: unknown) => void }>).detail;
      ev.preventDefault();
      handled.push(detail.commandId);
      detail.respond({ ok: true, result: { focused: 0 } });
    };
    window.addEventListener("stash:client-command", onCommand);
    try {
      nextAt("/canvas/c1");
      const host = document.createElement("div");
      host.setAttribute("data-testid", "canvas-host");
      host.setAttribute("data-canvas-id", "c1");
      document.body.appendChild(host);
      const chat = liveChat({ scope: { type: "canvas", canvasId: "c1" } });
      render(<ClientCommandBridge />);
      nextGo("/i/it_1");
      mountItem("it_1");
      chat.command("cmd_under_modal", { type: "focus_nodes", ids: [] }, fresh(5000, { workspaceId: "local", canvasId: "c1" }));
      await chat.flush();
      await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(1));
      host.setAttribute("data-canvas-id", "c2");
      chat.command("cmd_other", { type: "focus_nodes", ids: [] }, fresh(5000, { workspaceId: "local", canvasId: "c1" }));
      await chat.flush();
      await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(2));
      expect(handled).toEqual(["cmd_under_modal"]);
      expect(postedAcks(chat.f).map((a) => [a.commandId, a.ok, a.reason ?? null])).toEqual([
        ["cmd_under_modal", true, null],
        ["cmd_other", false, "workspace_mismatch"],
      ]);
      await chat.end();
    } finally {
      window.removeEventListener("stash:client-command", onCommand);
    }
  });

  it("never lets a run with no canvas act on a canvas the person has entered since, while its chrome commands still run off a canvas", async () => {
    const handled: string[] = [];
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ commandId: string; respond: (res: unknown) => void }>).detail;
      ev.preventDefault();
      handled.push(detail.commandId);
      detail.respond({ ok: true, result: { zoom: 1.75 } });
    };
    window.addEventListener("stash:client-command", onCommand);
    try {
      const chat = liveChat();
      render(<ClientCommandBridge />);
      // The person enters canvas c2 while the library run is going.
      nextGo("/canvas/c2");
      const host = document.createElement("div");
      host.setAttribute("data-testid", "canvas-host");
      host.setAttribute("data-canvas-id", "c2");
      document.body.appendChild(host);
      chat.command("cmd_viewport", { type: "set_viewport", zoom: 1.75 }, fresh(5000));
      await chat.flush();
      await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(1));
      expect(handled).toEqual([]);
      expect(postedAcks(chat.f)[0]).toMatchObject({ commandId: "cmd_viewport", ok: false, reason: "workspace_mismatch" });

      host.remove();
      nextGo("/");
      chat.command("cmd_refresh", { type: "activate_action", actionId: "chrome:refresh" }, fresh(5000));
      await chat.flush();
      await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(2));
      expect(postedAcks(chat.f)[1]).toMatchObject({ commandId: "cmd_refresh", ok: true });
      await chat.end();
    } finally {
      window.removeEventListener("stash:client-command", onCommand);
    }
  });

  it("never hands a canvas command to another canvas", async () => {
    const handled: string[] = [];
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ commandId: string; respond: (res: unknown) => void }>).detail;
      ev.preventDefault();
      handled.push(detail.commandId);
      detail.respond({ ok: true, result: { focused: 0 } });
    };
    window.addEventListener("stash:client-command", onCommand);
    try {
      nextAt("/canvas/c1");
      const chat = liveChat({ scope: { type: "canvas", canvasId: "c1" } });
      chat.command("cmd_queued", { type: "focus_nodes", ids: [] }, fresh(5000, { workspaceId: "local", canvasId: "c1" }));
      await chat.flush();
      nextGo("/canvas/c2");
      render(<ClientCommandBridge />);
      chat.command("cmd_direct", { type: "set_viewport", x: 0, y: 0 }, fresh(5000, { workspaceId: "local", canvasId: "c1" }));
      await chat.flush();
      nextGo("/canvas/c1");
      chat.command("cmd_home", { type: "focus_nodes", ids: [] }, fresh(5000, { workspaceId: "local", canvasId: "c1" }));
      await chat.flush();
      await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(3));
      expect(handled).toEqual(["cmd_home"]);
      expect(postedAcks(chat.f).map((a) => [a.commandId, a.ok, a.reason ?? null])).toEqual([
        ["cmd_queued", false, "workspace_mismatch"],
        ["cmd_direct", false, "workspace_mismatch"],
        ["cmd_home", true, null],
      ]);
      await chat.end();
    } finally {
      window.removeEventListener("stash:client-command", onCommand);
    }
  });
});

describe("end to end through the server bridge", () => {
  const OWNER: StoreScope = { workspaceId: "ws-e2e", userId: "user-e2e" };
  const runs: LiveRun[] = [];
  let n = 0;

  afterEach(() => {
    for (const r of runs.splice(0)) {
      closeRun(r);
      agentGlobals().runs.delete(r.runId);
    }
  });

  /** A live run whose browser executes each pushed command with `router`, acking through the real ackClientCommand. */
  function wire(router: CommandRouterLike, navigationWaitMs = 400) {
    const outcomes: Array<Promise<ClientCommandOutcome>> = [];
    mockFetch({
      "POST /api/agent/client-ack": (call) =>
        ackClientCommand((call.body as AckBody).commandId, call.body as AckBody, OWNER) ? json({ acked: true }) : json({ acked: false }, 404),
    });
    const runId = "r_" + (++n).toString(16).padStart(32, "a");
    const live: LiveRun = {
      runId,
      scope: "library",
      agentName: "chat.e2e",
      conversationId: "c_" + "d".repeat(32),
      storeScope: OWNER,
      allowGeneration: false,
      maxGenerations: 0,
      generations: 0,
      sourceItemIds: new Set(),
      ended: new AbortController(),
      push: (e: ChatEvent) => {
        if (e.type === "client_command") {
          outcomes.push(executeClientCommand(e.commandId, e.command, { router, pathname: window.location.pathname, navigationWaitMs }));
        }
      },
    };
    agentGlobals().runs.set(runId, live);
    runs.push(live);
    return { runId, outcomes };
  }

  it("resolves a pushed navigation as success", async () => {
    const { runId } = wire(routerTo({ delayMs: 30 }));
    const res = await dispatchClientCommand(runId, { type: "navigate", href: "/b/board-1" }, 2000, OWNER);
    expect(res).toMatchObject({ ok: true, result: { navigated: "/b/board-1" } });
    expect(res.status).toBeUndefined();
  });

  /** A live run whose commands reach this tab through a real chat stream and the store's queue, as in the app. */
  function wireStream(scope: AgentScope = LIBRARY) {
    const chat = liveChat({
      scope,
      ack: (body) => (ackClientCommand(body.commandId, body, OWNER) ? json({ acked: true }) : json({ acked: false }, 404)),
    });
    const runId = "r_" + (++n).toString(16).padStart(32, "b");
    const live: LiveRun = {
      runId,
      scope: scope.type === "canvas" ? `canvas:${scope.canvasId}` : "library",
      agentName: "chat.e2e",
      conversationId: LIVE_CONV,
      storeScope: OWNER,
      allowGeneration: false,
      maxGenerations: 0,
      generations: 0,
      sourceItemIds: new Set(),
      ended: new AbortController(),
      push: (e: ChatEvent) => chat.stream.push(JSON.stringify(e)),
    };
    agentGlobals().runs.set(runId, live);
    runs.push(live);
    return { runId, chat };
  }

  it("sends the run's origin and a deadline under the server's timeout with each command", async () => {
    const pushed: ChatEvent[] = [];
    const live = wireStream({ type: "canvas", canvasId: "c1" });
    agentGlobals().runs.get(live.runId)!.push = (e) => pushed.push(e);
    const pending = dispatchClientCommand(live.runId, { type: "close_modal" }, 15_000, OWNER);
    const sent = pushed[0] as CommandEvent;
    expect(sent).toMatchObject({ origin: { workspaceId: "ws-e2e", canvasId: "c1" }, expiresInMs: 13_000 });
    expect(Math.abs(Date.parse(sent.issuedAt!) - Date.now())).toBeLessThan(1000);
    ackClientCommand(sent.commandId, { ok: true }, OWNER);
    await pending;
    await live.chat.end();
  });

  it("server times out at 100 ms and the bridge mounts at 160 ms: the command never runs, on any canvas", async () => {
    nextAt("/canvas/c1");
    const handled = vi.fn();
    window.addEventListener("stash:client-command", handled);
    try {
      const { runId, chat } = wireStream({ type: "canvas", canvasId: "c1" });
      const res = dispatchClientCommand(runId, { type: "focus_nodes", ids: [] }, 100, OWNER);
      await chat.flush();
      nextGo("/canvas/c2");
      await sleep(160);
      render(<ClientCommandBridge />);
      await vi.waitFor(() => expect(postedAcks(chat.f)).toHaveLength(1));
      expect(await res).toMatchObject({ ok: false, status: "timeout", reason: "timeout" });
      expect(handled).not.toHaveBeenCalled();
      expect(postedAcks(chat.f)[0]).toMatchObject({ ok: false, reason: "expired" });
      await chat.end();
    } finally {
      window.removeEventListener("stash:client-command", handled);
    }
  });

  it("the tab's refusal reaches the server before its own timeout, with the tab's reason", async () => {
    const { runId, chat } = wireStream();
    const expired = dispatchClientCommand(runId, { type: "navigate", href: "/b/x" }, 400, OWNER);
    await chat.flush();
    await sleep(320);
    render(<ClientCommandBridge />);
    expect(await expired).toMatchObject({ ok: false, status: "timeout", reason: "expired" });
    expect(navState.push).not.toHaveBeenCalled();

    nextAt("/canvas/c2");
    const canvas = wireStream({ type: "canvas", canvasId: "c1" });
    const elsewhere = await dispatchClientCommand(canvas.runId, { type: "set_viewport", x: 1, y: 1 }, 2000, OWNER);
    expect(elsewhere).toMatchObject({ ok: false, status: "failed", reason: "workspace_mismatch" });
    await chat.end();
    await canvas.chat.end();
  });

  it("times out on the server and the browser's late ack comes back stale", async () => {
    const { runId, outcomes } = wire(routerTo({ delayMs: 250 }), 2000);
    const res: ClientCommandResult = await dispatchClientCommand(runId, { type: "navigate", href: "/b/slow" }, 100, OWNER);
    expect(res).toMatchObject({ ok: false, status: "timeout", reason: "timeout" });
    const late = await outcomes[0]!;
    expect(late).toMatchObject({ ok: true, delivery: "stale" });
  });
});

/**
 * Each navigation is the bridge's from its push until Next is seen to commit it, or to commit the view a discard
 * restored in its place: an address alone proves neither what Next rendered nor which navigation committed. The stand-in
 * renders each commit's tree (rendered()), so these check content, not only the address.
 */
