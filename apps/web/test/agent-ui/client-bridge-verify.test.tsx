// @vitest-environment jsdom
import { CLIENT_ACK_BROWSER_REASONS, ClientCommandAckBodySchema, type ChatEvent, type ClientCommand, type StoreScope } from "@stash/schema";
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
  setFollowAgent,
  type ClientCommandOutcome,
  type CommandRouterLike,
} from "@/agent-ui/client-bridge-ui";
import { __resetAgentStores, openItem, registerClientCommandExecutor, sendChat } from "@/agent-ui/store";
import { clearSelection } from "@/library/stores";
import { json, mockFetch, ndjson } from "../agent/ui/helpers";

type AckBody = { commandId: string; ok: boolean; reason?: string; result?: unknown; error?: string; revision?: number };
const WIRE_KEYS = ["commandId", "ok", "reason", "result", "error", "revision"];

const ackOk = () => mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }) });
const postedAcks = (f: ReturnType<typeof mockFetch>) => f.find("POST", "/api/agent/client-ack").map((c) => c.body as AckBody);
const here = () => `${window.location.pathname}${window.location.search}`;

/** A router that lands on `land(href)` (default: the requested href) after `delayMs`. */
function routerTo(opts: { delayMs?: number; land?: (href: string) => string | null } = {}): CommandRouterLike & {
  push: ReturnType<typeof vi.fn>;
  back: ReturnType<typeof vi.fn>;
} {
  const go = (href: string) => {
    const dest = opts.land ? opts.land(href) : href;
    if (dest !== null) window.history.pushState({}, "", dest);
  };
  return {
    push: vi.fn((href: string) => {
      if (opts.delayMs) setTimeout(() => go(href), opts.delayMs);
      else go(href);
    }),
    back: vi.fn(),
  };
}

function run(command: ClientCommand, env: Partial<Parameters<typeof executeClientCommand>[2]> & { router: CommandRouterLike }, id = "cmd_verify") {
  return executeClientCommand(id, command, { pathname: window.location.pathname, navigationWaitMs: 400, ...env });
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  localStorage.clear();
  __resetAgentStores();
  __resetClientBridge();
  clearSelection();
  navState.push.mockReset();
  navState.back.mockReset();
  document.body.innerHTML = "";
});

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetClientBridge();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("navigate is acknowledged only once the browser is there", () => {
  it("acks success after the address really changes, with the post-navigation location", async () => {
    const f = ackOk();
    const router = routerTo({ delayMs: 40 });
    const ack = await run({ type: "navigate", href: "/search?q=warm" }, { router });
    expect(ack).toMatchObject({ ok: true, delivery: "delivered", result: { navigated: "/search?q=warm", location: "/search?q=warm" } });
    expect(postedAcks(f)).toHaveLength(1);
    expect(postedAcks(f)[0]).toMatchObject({ commandId: "cmd_verify", ok: true });
  });

  it("sends a negative ack when the router never navigates", async () => {
    const f = ackOk();
    const router = routerTo({ land: () => null });
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router, navigationWaitMs: 120 });
    expect(router.push).toHaveBeenCalledWith("/b/board-1");
    expect(ack).toMatchObject({
      ok: false,
      result: { reason: "navigation_mismatch", expected: "/b/board-1", actual: "/" },
    });
    expect(ack.error).toMatch(/not confirmed/);
    expect(postedAcks(f)[0]).toMatchObject({ ok: false, reason: "navigation_mismatch", result: { reason: "navigation_mismatch" } });
  });

  it("sends a negative ack when the app redirects somewhere else", async () => {
    ackOk();
    const ack = await run({ type: "navigate", href: "/canvas/main" }, { router: routerTo({ land: () => "/login" }), navigationWaitMs: 120 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", expected: "/canvas/main", actual: "/login" } });
  });

  it("requires every requested query value but tolerates parameters the page adds", async () => {
    ackOk();
    const extra = await run({ type: "navigate", href: "/search?q=warm" }, { router: routerTo({ land: (h) => `${h}&tab=all` }) });
    expect(extra.ok).toBe(true);
    window.history.replaceState({}, "", "/");
    const dropped = await run({ type: "navigate", href: "/search?q=warm" }, { router: routerTo({ land: () => "/search?q=cold" }), navigationWaitMs: 120 });
    expect(dropped).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", actual: "/search?q=cold" } });
  });

  it("keeps the workspace prefix and verifies against it", async () => {
    ackOk();
    window.history.replaceState({}, "", "/w/ws1/b/board-1");
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/w/ws1/search?q=warm" }, { router });
    expect(router.push).toHaveBeenCalledWith("/w/ws1/search?q=warm");
    expect(ack.ok).toBe(true);
  });

  it("acks an already-current address as success", async () => {
    ackOk();
    window.history.replaceState({}, "", "/b/board-1");
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router: routerTo({ land: () => null }), navigationWaitMs: 0 });
    expect(ack.ok).toBe(true);
  });

  it("marks an older navigation as superseded when a newer one starts, and the newer one wins", async () => {
    const f = ackOk();
    const router = routerTo({ delayMs: 60 });
    const older = run({ type: "navigate", href: "/b/older" }, { router, navigationWaitMs: 1000 }, "cmd_older");
    const newer = run({ type: "navigate", href: "/b/newer" }, { router, navigationWaitMs: 1000 }, "cmd_newer");
    const [a, b] = await Promise.all([older, newer]);
    expect(a).toMatchObject({ ok: false, result: { reason: "superseded", expected: "/b/older" } });
    expect(b).toMatchObject({ ok: true, result: { navigated: "/b/newer" } });
    expect(here()).toBe("/b/newer");
    expect(postedAcks(f).map((x) => [x.commandId, x.ok])).toEqual(
      expect.arrayContaining([
        ["cmd_older", false],
        ["cmd_newer", true],
      ]),
    );
  });

  it("does not navigate or fail when the user turned follow off", async () => {
    ackOk();
    setFollowAgent(false);
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router });
    expect(router.push).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: true, result: { skipped: true, reason: "follow_off" } });
  });
});

describe("apply_filters is acknowledged only when the filter state matches", () => {
  it("acks the verified filter state", async () => {
    const f = ackOk();
    const ack = await run(
      { type: "apply_filters", query: { q: "warm", kinds: ["video", "image"], favorite: true } },
      { router: routerTo({ delayMs: 30 }) },
    );
    expect(ack).toMatchObject({
      ok: true,
      result: { href: "/search?q=warm&kinds=video%2Cimage&favorite=1", filters: { favorite: true, kinds: ["image", "video"], q: "warm" } },
    });
    expect(postedAcks(f)[0]).toMatchObject({ ok: true });
  });

  it("fails when the page drops a requested filter", async () => {
    ackOk();
    const ack = await run(
      { type: "apply_filters", query: { q: "warm", kinds: ["image"] } },
      { router: routerTo({ land: () => "/search?q=warm" }), navigationWaitMs: 120 },
    );
    expect(ack).toMatchObject({
      ok: false,
      result: {
        reason: "filters_mismatch",
        expectedFilters: { kinds: ["image"], q: "warm" },
        actualFilters: { q: "warm" },
      },
    });
  });

  it("fails when the page applies a filter that was not requested", async () => {
    ackOk();
    const ack = await run(
      { type: "apply_filters", query: { q: "warm" } },
      { router: routerTo({ land: (h) => `${h}&sort=oldest` }), navigationWaitMs: 120 },
    );
    expect(ack).toMatchObject({ ok: false, result: { reason: "filters_mismatch", actualFilters: { q: "warm", sort: "oldest" } } });
  });

  it("filters a board in place and verifies it there", async () => {
    ackOk();
    window.history.replaceState({}, "", "/b/board-1");
    const router = routerTo();
    const ack = await run({ type: "apply_filters", query: { sort: "new" } }, { router, pathname: "/b/board-1" });
    expect(router.push).toHaveBeenCalledWith("/b/board-1?sort=new");
    expect(ack).toMatchObject({ ok: true, result: { filters: { sort: "new" } } });
  });
});

describe("open_item and close_modal are verified", () => {
  it("acks open_item once the item route is showing, including encoded ids", async () => {
    ackOk();
    const ack = await run({ type: "open_item", id: "item 1" }, { router: routerTo({ delayMs: 20 }) });
    expect(ack).toMatchObject({ ok: true, result: { id: "item 1", href: "/i/item%201" } });
  });

  it("fails open_item when the item never opens", async () => {
    ackOk();
    const ack = await run({ type: "open_item", id: "it_1" }, { router: routerTo({ land: () => null }), navigationWaitMs: 100 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "item_not_open", id: "it_1", expected: "/i/it_1", actual: "/" } });
  });

  it("acks close_modal only after the item view has closed", async () => {
    ackOk();
    window.history.pushState({}, "", "/i/it_1");
    const modal = document.createElement("div");
    modal.setAttribute("data-testid", "item-modal");
    document.body.appendChild(modal);
    const router = routerTo();
    router.back.mockImplementation(() => {
      setTimeout(() => {
        window.history.replaceState({}, "", "/");
        modal.remove();
      }, 30);
    });
    const ack = await run({ type: "close_modal" }, { router });
    expect(router.back).toHaveBeenCalledTimes(1);
    expect(ack).toMatchObject({ ok: true, result: { closed: true } });
  });

  it("fails close_modal when the item view stays open", async () => {
    ackOk();
    openItem.set("it_1");
    const router = routerTo();
    const ack = await run({ type: "close_modal" }, { router, navigationWaitMs: 100 });
    expect(router.back).toHaveBeenCalledTimes(1);
    expect(ack).toMatchObject({ ok: false, result: { reason: "modal_still_open" } });
  });

  it("does not go back when no item view is open", async () => {
    ackOk();
    const router = routerTo();
    const ack = await run({ type: "close_modal" }, { router });
    expect(router.back).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: true, result: { closed: false } });
  });
});

describe("delegated commands: failures, timeouts and stale replies", () => {
  const focus: ClientCommand = { type: "focus_nodes", ids: [] };

  it("reports no_handler when nothing answers", async () => {
    ackOk();
    const ack = await run(focus, { router: routerTo(), delegatedTimeoutMs: 50 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "no_handler" } });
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
    navState.push.mockImplementation((href: string) => window.history.pushState({}, "", href));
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
    await run({ type: "navigate", href: "/b/x" }, { router: routerTo({ land: () => null }), navigationWaitMs: 0 });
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
    expect(missed).toMatchObject({ ok: false, reason: "navigation_mismatch" });
    expect(claimed).toMatchObject({ ok: false, reason: "client_error" });
    for (const body of postedAcks(f)) expect(ClientCommandAckBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(true);
    for (const reason of [missed!.reason, claimed!.reason]) expect(CLIENT_ACK_BROWSER_REASONS).toContain(reason);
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

  it("resolves a verified navigation as success", async () => {
    const { runId } = wire(routerTo({ delayMs: 30 }));
    const res = await dispatchClientCommand(runId, { type: "navigate", href: "/b/board-1" }, 2000, OWNER);
    expect(res).toMatchObject({ ok: true, result: { navigated: "/b/board-1" } });
    expect(res.status).toBeUndefined();
  });

  it("resolves an unverified navigation as a failed negative ack with details", async () => {
    const { runId } = wire(routerTo({ land: () => "/login" }), 120);
    const res = await dispatchClientCommand(runId, { type: "navigate", href: "/b/board-1" }, 2000, OWNER);
    expect(res).toMatchObject({
      ok: false,
      status: "failed",
      reason: "navigation_mismatch",
      result: { expected: "/b/board-1", actual: "/login" },
    });
  });

  it("resolves a superseded navigation as stale and the newer one as success", async () => {
    const { runId } = wire(routerTo({ delayMs: 60 }), 1000);
    const [older, newer] = await Promise.all([
      dispatchClientCommand(runId, { type: "navigate", href: "/b/older" }, 2000, OWNER),
      dispatchClientCommand(runId, { type: "navigate", href: "/b/newer" }, 2000, OWNER),
    ]);
    expect(older).toMatchObject({ ok: false, status: "stale", reason: "superseded" });
    expect(newer).toMatchObject({ ok: true });
  });

  it("times out on the server and the browser's late ack comes back stale", async () => {
    const { runId, outcomes } = wire(routerTo({ delayMs: 250 }), 2000);
    const res: ClientCommandResult = await dispatchClientCommand(runId, { type: "navigate", href: "/b/slow" }, 100, OWNER);
    expect(res).toMatchObject({ ok: false, status: "timeout", reason: "timeout" });
    const late = await outcomes[0]!;
    expect(late).toMatchObject({ ok: true, delivery: "stale" });
  });
});
