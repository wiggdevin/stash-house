// @vitest-environment jsdom
import { CLIENT_ACK_BROWSER_REASONS, ClientCommandAckBodySchema, type AgentScope, type ChatEvent, type ClientCommand, type StoreScope } from "@stash/schema";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  __asPersonEvent,
  __resetClientBridge,
  __testSuccessProofGate,
  ClientCommandBridge,
  deliverClientAck,
  executeClientCommand,
  postClientAck,
  setFollowAgent,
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
import { interactWithPreview } from "@/canvas/client-command";
import { clearSelection } from "@/library/stores";
import { controlledBody, deferred, json, mockFetch, ndjson } from "../agent/ui/helpers";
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

/** A request the way Next's router sends one: the page's address plus `_rsc`, with the `rsc` header. */
function nextRequest(href: string, init: RequestInit = {}) {
  try {
    void Promise.resolve(fetch(`${href}${href.includes("?") ? "&" : "?"}_rsc=t`, { ...init, headers: { rsc: "1", ...init.headers } })).catch(
      () => undefined,
    );
  } catch {
    // The request's answer plays no part here.
  }
}

/** The request Next makes for a navigation's page, before the navigation lands. */
const nextNavigationRequest = (href: string) => nextRequest(href);

/**
 * A navigation request the bridge did not make, while the command's push stays what the test router has pending (in
 * the app, Next following a redirect sends one). The bridge sees only the request, so it keeps the push and says it may
 * still land, and the push can then be seen landing.
 */
const otherNavigationRequest = (href = "/b/other") => nextNavigationRequest(href);

/**
 * A router with Next's ordering (see fake-next.ts): a push requests its page from the server (after `requestDelayMs`,
 * by default at once) and lands after `delayMs`, and a newer push discards one that has not landed yet. So does a
 * history write from the app, which Next syncs as a restore of a view at the address written; `restores` records the
 * replaceState calls Next took as restores from here on. A replace is a push that lands in place of the current entry.
 * A traversal to an entry Next made drops a pending push too, and Next restores that entry (`onTraverse` runs).
 */
function nextLikeRouter(opts: {
  delayMs: number;
  requestDelayMs?: number;
  onLand?: (dest: string) => void;
  /** With this set, back() goes back in history that much later. */
  backDelayMs?: number;
  onTraverse?: () => void;
}) {
  const restores = fake.restores;
  restores.mockClear();
  const go = (href: string, kind: "push" | "replace") => {
    if (opts.requestDelayMs === undefined) nextNavigationRequest(href);
    else later(() => nextNavigationRequest(href), opts.requestDelayMs);
    fake.navigate(href, kind, opts.delayMs, opts.onLand);
  };
  const back = vi.fn();
  if (opts.backDelayMs !== undefined) {
    const delay = opts.backDelayMs;
    back.mockImplementation(() => later(() => window.history.back(), delay));
  }
  fake.onTraverse = opts.onTraverse ?? null;
  return {
    push: vi.fn((href: string, _options?: { scroll?: boolean }) => go(href, "push")),
    replace: vi.fn((href: string, _options?: { scroll?: boolean }) => go(href, "replace")),
    back,
    restores,
  };
}

/**
 * The person clicks an element, a link by default, with the events a real press sends (pointerdown, then click). Like
 * Next's Link, the link keeps the browser from following it; a test whose press navigates then pushes the person's
 * navigation through the router, which requests the page as Next does. A press alone starts nothing.
 */
function clickControl(tag: "a" | "button" | "h1" = "a", href = "/b/person", text = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  if (el instanceof HTMLAnchorElement) {
    el.href = href;
    el.addEventListener("click", (e) => e.preventDefault());
  }
  document.body.appendChild(el);
  el.dispatchEvent(__asPersonEvent(new Event("pointerdown", { bubbles: true })));
  el.dispatchEvent(__asPersonEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
  el.remove();
}

/** What the search route renders once it is mounted. */
function mountSearchPage() {
  if (!document.querySelector('[data-testid="search-heading"]')) {
    const h = document.createElement("h1");
    h.setAttribute("data-testid", "search-heading");
    document.body.appendChild(h);
  }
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

/** A command origin whose run is stopped when the test ends, so a command still waiting then sends and does nothing. */
function stoppedAtEnd(over: Partial<ClientCommandMeta> = {}): ClientCommandMeta {
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  return meta({ ...over, signal: stop.signal });
}

/** Animation frames that take `ms`, as in a busy or background tab. */
function slowFrames(ms: number) {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), ms) as unknown as number);
}

function run(command: ClientCommand, env: Partial<Parameters<typeof executeClientCommand>[2]> & { router: CommandRouterLike }, id = "cmd_verify") {
  return executeClientCommand(id, command, { pathname: window.location.pathname, navigationWaitMs: 400, ...env });
}

/**
 * run() for a navigate, apply_filters or open_item that the test then acts on while its push is pending. The command
 * pushes before run() returns (checked here), so the test acts at once: after a sleep instead, a busy event loop can run
 * the command's wait out first (timers fire late, and in order of when they were due), and the person's action would
 * then come after the command had answered.
 */
function runPushed(command: ClientCommand, env: Partial<Parameters<typeof executeClientCommand>[2]> & { router: CommandRouterLike }, id = "cmd_verify") {
  const calls = () => vi.mocked(env.router.push).mock.calls.length + (env.router.replace ? vi.mocked(env.router.replace).mock.calls.length : 0);
  const before = calls();
  const answer = run(command, env, id);
  expect(calls(), "the command has pushed before run() returns").toBe(before + 1);
  return answer;
}

/** history.back() or forward() to an entry Next made, once Next has committed the view it restores there. */
function traverseToNextEntry(move: "back" | "forward"): Promise<void> {
  return new Promise((resolve) => {
    const onRender = fake.onRender;
    fake.onRender = (route, href) => {
      onRender?.(route, href);
      fake.onRender = onRender;
      resolve();
    };
    window.history[move]();
  });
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

describe("navigate is acknowledged only once the browser is there", () => {
  it("acks a navigation to a fragment only while the address ends in it", async () => {
    const f = ackOk();
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 20 });
    expect(await run({ type: "navigate", href: "/b/board-1#requested" }, { router }, "cmd_requested")).toMatchObject({
      ok: true,
      result: { location: "/b/board-1#requested" },
    });
    // The person's click moves the address to another fragment as the agent's lands.
    const moved = routerTo({ delayMs: 20, onLand: () => window.history.pushState(null, "", "/b/board-1#person") });
    const ack = await run({ type: "navigate", href: "/b/board-1#again" }, { router: moved }, "cmd_again");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", expected: "/b/board-1#again", actual: "/b/board-1#person" } });
    expect(postedAcks(f).map((a) => [a.commandId, a.ok])).toEqual([
      ["cmd_requested", true],
      ["cmd_again", false],
    ]);
  });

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

  it("requires every requested query value, and a parameter the page adds after landing is drift, not success", async () => {
    ackOk();
    // Next commits the push at the address requested; the page then adds a parameter with a replace of its own. Until
    // 2fa60de this was a success; the address must now be exactly the one requested (Chromium run at 2fa60de, (h)).
    const extra = await run({ type: "navigate", href: "/search?q=warm" }, { router: routerTo({ onLand: (dest) => nextAt(`${dest}&tab=all`) }) });
    expect(extra).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", drifted: true } });
    expect(here()).toBe("/search?q=warm&tab=all");
    nextAt("/");
    const dropped = await run({ type: "navigate", href: "/search?q=warm" }, { router: routerTo({ land: () => "/search?q=cold" }), navigationWaitMs: 120 });
    expect(dropped).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", actual: "/search?q=cold" } });
  });

  it("keeps the workspace prefix and verifies against it", async () => {
    ackOk();
    nextAt("/w/ws1/b/board-1");
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/w/ws1/search?q=warm" }, { router });
    expect(router.push).toHaveBeenCalledWith("/w/ws1/search?q=warm");
    expect(ack.ok).toBe(true);
  });

  it("acks an already-current address once Next has committed the push to it again", async () => {
    ackOk();
    nextAt("/b/board-1");
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router: routerTo({ delayMs: 30 }) });
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/b/board-1", location: "/b/board-1" } });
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

  it("refuses an explicit address in another workspace instead of rewriting it to this one", async () => {
    const f = ackOk();
    nextAt("/w/ws1/b/board-1");
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/w/ws2/search?q=warm" }, { router, origin: meta({ base: "/w/ws1", workspaceId: "ws1" }) });
    expect(router.push).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: false, result: { reason: "workspace_mismatch", requested: "/w/ws2/search?q=warm", workspaceId: "ws1" } });
    expect(f.find("POST", "/api/w/ws1/agent/client-ack")).toHaveLength(1);
    expect(here()).toBe("/w/ws1/b/board-1");
  });

  it("puts an unprefixed address in the run's workspace", async () => {
    const f = ackOk();
    nextAt("/w/ws1/b/board-1");
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/search?q=warm" }, { router, origin: meta({ base: "/w/ws1", workspaceId: "ws1" }) });
    expect(router.push).toHaveBeenCalledWith("/w/ws1/search?q=warm");
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/w/ws1/search?q=warm" } });
    expect(f.find("POST", "/api/w/ws1/agent/client-ack")).toHaveLength(1);
  });

  it("in a tab without workspace prefixes, refuses another workspace's address and drops the run's own prefix", async () => {
    ackOk();
    const router = routerTo();
    const other = await run({ type: "navigate", href: "/w/elsewhere/b/x" }, { router, origin: meta({ workspaceId: "local" }) });
    expect(other).toMatchObject({ ok: false, result: { reason: "workspace_mismatch" } });
    expect(router.push).not.toHaveBeenCalled();
    const own = await run({ type: "navigate", href: "/w/local/b/x?q=1" }, { router, origin: meta({ workspaceId: "local" }) });
    expect(router.push).toHaveBeenCalledWith("/b/x?q=1");
    expect(own.ok).toBe(true);
  });

  it("does not accept the same route in another workspace as arrival", async () => {
    ackOk();
    nextAt("/w/ws1/");
    const ack = await run(
      { type: "navigate", href: "/b/board-1" },
      { router: routerTo({ land: () => "/w/ws2/b/board-1" }), navigationWaitMs: 120, origin: meta({ base: "/w/ws1", workspaceId: "ws1" }) },
    );
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", expected: "/w/ws1/b/board-1", actual: "/w/ws2/b/board-1" } });
  });

  it("refuses a command whose tab has moved to another workspace, and acks it to the workspace it came from", async () => {
    const f = ackOk();
    nextAt("/w/wsB/b/x");
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router, origin: meta({ base: "/w/wsA", workspaceId: "wsA" }) });
    expect(router.push).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: false, result: { reason: "workspace_mismatch", base: "/w/wsA", actual: "/w/wsB/b/x" } });
    expect(f.find("POST", "/api/w/wsA/agent/client-ack")).toHaveLength(1);
    expect(f.find("POST", "/api/w/wsB/agent/client-ack")).toHaveLength(0);
  });

  it("acks a command from an unprefixed page to the unprefixed API even if the tab now shows a workspace", async () => {
    const f = ackOk();
    nextAt("/w/wsB/b/x");
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router: routerTo(), origin: meta() });
    expect(ack).toMatchObject({ ok: false, result: { reason: "workspace_mismatch", base: "/" } });
    expect(f.find("POST", "/api/agent/client-ack")).toHaveLength(1);
    expect(f.find("POST", "/api/w/wsB/agent/client-ack")).toHaveLength(0);
  });

  it("refuses an API or other non-page address, in this workspace or another, instead of leaving the app", async () => {
    ackOk();
    const router = routerTo();
    const handlers = [
      "/api/items",
      "/w/ws2/api/agent/client-ack",
      "/%61pi/pills",
      "/api",
      "/media/library/x.jpg",
      "/w/ws2/export/frame/c1/n1",
      "/makes/site/m1/3/index.html",
      "/makes/site/m1/3",
      "/ingest/batch",
      "/auth/sign-in",
      "/_next/static/chunks/a.js",
    ];
    for (const href of handlers) {
      const ack = await run({ type: "navigate", href }, { router });
      expect(ack, href).toMatchObject({ ok: false, result: { reason: "invalid_href" } });
    }
    expect(router.push).not.toHaveBeenCalled();
    expect(here()).toBe("/");
  });

  it("opens a built site at its own page, and names that page when asked for a preview file", async () => {
    const MAKE = `m_${"a".repeat(32)}`;
    const f = mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), [`GET /api/makes/${MAKE}/site`]: () => json({}) });
    const router = routerTo();
    const file = await run({ type: "navigate", href: `/makes/site/${MAKE}/3/index.html` }, { router });
    expect(file).toMatchObject({ ok: false, result: { reason: "invalid_href" }, error: expect.stringContaining(`navigate to /makes/site/${MAKE}.`) });
    expect(router.push).not.toHaveBeenCalled();
    expect(await run({ type: "navigate", href: `/makes/site/${MAKE}` }, { router })).toMatchObject({ ok: true });
    expect(router.push).toHaveBeenCalledWith(`/makes/site/${MAKE}`);
    expect(f.find("GET", `/api/makes/${MAKE}/site`)).toHaveLength(1);
  });

  it("does not report a site opened that this workspace does not have, or that it could not check", async () => {
    const MAKE = `m_${"a".repeat(32)}`;
    const router = routerTo();
    const answers: [string, () => Response][] = [["invalid_href", () => json({ error: "not found" }, 404)], ["invalid_href", () => json({ error: "not a site" }, 400)], ["unavailable", () => json({ error: "down" }, 500)]];
    for (const [reason, answer] of answers) {
      mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), [`GET /api/makes/${MAKE}/site`]: answer });
      expect(await run({ type: "navigate", href: `/makes/site/${MAKE}` }, { router })).toMatchObject({ ok: false, result: { reason } });
    }
    // Doubled slashes do not slip past the page check or the file guard.
    for (const href of [`/makes/site//${MAKE}`, `/makes/site/${MAKE}//1/index.html`])
      expect(await run({ type: "navigate", href }, { router }), href).toMatchObject({ ok: false });
    expect(router.push).not.toHaveBeenCalled();
    expect(here()).toBe("/");
  });

  it("does not push back into a workspace the person left while the site was checked", async () => {
    const MAKE = `m_${"a".repeat(32)}`;
    nextAt("/w/ws1/");
    const router = routerTo(), answer = deferred<Response>();
    const f = mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), [`GET /api/w/ws1/makes/${MAKE}/site`]: () => answer.promise });
    const ack = run({ type: "navigate", href: `/makes/site/${MAKE}` }, { router });
    await vi.waitFor(() => expect(f.find("GET", `/api/w/ws1/makes/${MAKE}/site`)).toHaveLength(1));
    // The person switches workspace while the answer is on its way.
    nextGo("/w/ws2/");
    await vi.waitFor(() => expect(window.location.pathname).toBe("/w/ws2/"));
    answer.resolve(json({}));
    expect(await ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(router.push).not.toHaveBeenCalled();
  });

  it("refuses a command past its deadline before navigating", async () => {
    const f = ackOk();
    const router = routerTo();
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router, origin: meta({ expiresAt: Date.now() - 1 }) });
    expect(router.push).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired" } });
    expect(postedAcks(f)[0]).toMatchObject({ ok: false, reason: "expired" });
  });
});

describe("success is revalidated after the revision settles", () => {
  it("reports an older navigation superseded during the revision wait as superseded, not success", async () => {
    const f = ackOk();
    slowFrames(30);
    const router = routerTo();
    const older = run({ type: "navigate", href: "/b/older" }, { router, getRevision: () => 1 }, "cmd_older");
    // The older one lands at once and then waits up to three slow frames for a revision that never changes.
    await vi.waitFor(() => expect(here()).toBe("/b/older"));
    await new Promise((r) => setTimeout(r, 40));
    const newer = run({ type: "navigate", href: "/b/newer" }, { router, getRevision: () => 1 }, "cmd_newer");
    const [a, b] = await Promise.all([older, newer]);
    expect(a).toMatchObject({ ok: false, result: { reason: "superseded", expected: "/b/older" } });
    expect(b).toMatchObject({ ok: true, result: { navigated: "/b/newer" } });
    expect(postedAcks(f).map((x) => [x.commandId, x.ok])).toEqual([
      ["cmd_older", false],
      ["cmd_newer", true],
    ]);
  });

  it("reports expired when delayed frames carry a matched navigation past its deadline", async () => {
    ackOk();
    slowFrames(40);
    const ack = await run(
      { type: "navigate", href: "/b/board-1" },
      { router: routerTo(), getRevision: () => 1, origin: meta({ expiresAt: Date.now() + 70 }) },
    );
    expect(here()).toBe("/b/board-1");
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired", expected: "/b/board-1" } });
  });

  it("reports expired, not success, when the first frame arrives after the deadline", async () => {
    ackOk();
    slowFrames(80);
    const ack = await run(
      { type: "apply_filters", query: { q: "warm" } },
      { router: routerTo({ onLand: mountSearchPage }), origin: meta({ expiresAt: Date.now() + 40 }) },
    );
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired" } });
  });

  it("fails when the page moves on while the revision settles", async () => {
    ackOk();
    slowFrames(30);
    const router = routerTo();
    const pending = run({ type: "navigate", href: "/b/board-1" }, { router, getRevision: () => 1 });
    await vi.waitFor(() => expect(here()).toBe("/b/board-1"));
    await new Promise((r) => setTimeout(r, 40));
    nextGo("/b/elsewhere");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", drifted: true, actual: "/b/elsewhere" } });
  });

  it("revalidates open_item and close_modal the same way", async () => {
    ackOk();
    slowFrames(30);
    const open = run({ type: "open_item", id: "it_1" }, { router: routerTo({ onLand: () => mountItem("it_1") }), getRevision: () => 1 });
    await vi.waitFor(() => expect(document.querySelector('[data-item-id="it_1"]')).not.toBeNull());
    await new Promise((r) => setTimeout(r, 40));
    document.querySelector('[data-testid="item-modal"]')!.remove();
    expect(await open).toMatchObject({ ok: false, result: { reason: "item_not_open", drifted: true } });

    nextGo("/i/it_2");
    const modal = mountItem("it_2");
    // Without the Navigation API the close shows the page the item view was opened over, with a replace that Next
    // commits; the item view then unmounts.
    const router = routerTo({ delayMs: 5, onLand: () => modal.remove() });
    const close = run({ type: "close_modal" }, { router, getRevision: () => 1 });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="item-modal"]')).toBeNull());
    expect(router.replace).toHaveBeenCalledWith("/", { scroll: false });
    await new Promise((r) => setTimeout(r, 40));
    mountItem("it_2");
    expect(await close).toMatchObject({ ok: false, result: { reason: "modal_still_open", drifted: true } });
  });

  it("revalidates apply_filters the same way: superseded, expired and drifted during the revision wait", async () => {
    ackOk();
    slowFrames(30);
    const router = routerTo({ onLand: mountSearchPage });
    const superseded = run({ type: "apply_filters", query: { q: "warm" } }, { router, getRevision: () => 1 }, "cmd_filters");
    await vi.waitFor(() => expect(here()).toBe("/search?q=warm"));
    await sleep(40);
    const newer = run({ type: "navigate", href: "/b/newer" }, { router, getRevision: () => 1 }, "cmd_newer");
    expect(await superseded).toMatchObject({ ok: false, result: { reason: "superseded", expected: "/search?q=warm" } });
    expect(await newer).toMatchObject({ ok: true });

    nextAt("/");
    const expired = await run(
      { type: "apply_filters", query: { q: "warm" } },
      { router, getRevision: () => 1, origin: meta({ expiresAt: Date.now() + 70 }) },
    );
    expect(here()).toBe("/search?q=warm");
    expect(expired).toMatchObject({ ok: false, result: { reason: "expired" } });

    nextAt("/");
    const drifted = run({ type: "apply_filters", query: { q: "warm" } }, { router, getRevision: () => 1 });
    await vi.waitFor(() => expect(here()).toBe("/search?q=warm"));
    await sleep(40);
    nextGo("/search?q=cold");
    expect(await drifted).toMatchObject({
      ok: false,
      result: { reason: "filters_mismatch", drifted: true, actualQuery: { q: "cold" }, expectedQuery: { q: "warm" } },
    });
  });

  it("still confirms in a hidden tab, where animation frames never run", async () => {
    ackOk();
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router: routerTo({ delayMs: 20 }), getRevision: () => 1 });
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/b/board-1" } });
  });
});

describe("apply_filters goes through the search route and is acknowledged only when it shows the requested query", () => {
  it("acks the verified search query", async () => {
    const f = ackOk();
    const router = routerTo({ delayMs: 30, onLand: mountSearchPage });
    const ack = await run({ type: "apply_filters", query: { q: "warm", kinds: ["video", "image"], favorite: true } }, { router });
    expect(router.push).toHaveBeenCalledWith("/search?q=warm&favorite=1&kinds=video%2Cimage");
    expect(ack).toMatchObject({
      ok: true,
      result: {
        href: "/search?q=warm&favorite=1&kinds=video%2Cimage",
        query: { favorite: "1", kinds: "video,image", q: "warm" },
        filters: { favorite: true, kinds: ["image", "video"], q: "warm" },
      },
    });
    expect(postedAcks(f)[0]).toMatchObject({ ok: true });
  });

  it("applies filters on a board page through search with the board kept, never on the board page that ignores them", async () => {
    ackOk();
    nextAt("/b/test");
    const router = routerTo({ onLand: mountSearchPage });
    const ack = await run({ type: "apply_filters", query: { favorite: true } }, { router });
    expect(router.push).toHaveBeenCalledWith("/search?favorite=1&board=test");
    expect(ack).toMatchObject({ ok: true, result: { query: { board: "test", favorite: "1" } } });

    // The old behaviour: the board page at /b/test?favorite=1 still lists the whole board.
    nextAt("/b/test");
    const boardPage = await run(
      { type: "apply_filters", query: { favorite: true } },
      { router: routerTo({ land: () => "/b/test?favorite=1" }), navigationWaitMs: 120 },
    );
    expect(boardPage).toMatchObject({
      ok: false,
      result: { reason: "filters_mismatch", expected: "/search?favorite=1&board=test", actual: "/b/test?favorite=1" },
    });
  });

  it("keeps the search page's board, and lets an explicit empty board clear it", async () => {
    ackOk();
    nextAt("/search?board=b1&q=old");
    const router = routerTo({ onLand: mountSearchPage });
    await run({ type: "apply_filters", query: { kind: "image" } }, { router });
    expect(router.push).toHaveBeenLastCalledWith("/search?board=b1&kind=image");
    nextAt("/b/test");
    await run({ type: "apply_filters", query: { board: "", q: "x" } }, { router });
    expect(router.push).toHaveBeenLastCalledWith("/search?q=x");
  });

  it("keeps the run's workspace prefix", async () => {
    const f = ackOk();
    nextAt("/w/ws1/b/test");
    const router = routerTo({ onLand: mountSearchPage });
    const ack = await run({ type: "apply_filters", query: { sort: "newest" } }, { router, origin: meta({ base: "/w/ws1", workspaceId: "ws1" }) });
    expect(router.push).toHaveBeenCalledWith("/w/ws1/search?board=test&sort=newest");
    expect(ack.ok).toBe(true);
    expect(f.find("POST", "/api/w/ws1/agent/client-ack")).toHaveLength(1);
  });

  it("refuses filters the search route does not read, or values it would drop, without navigating", async () => {
    ackOk();
    const router = routerTo({ onLand: mountSearchPage });
    const unsupported = await run({ type: "apply_filters", query: { match: "all", q: "warm" } }, { router });
    expect(unsupported).toMatchObject({ ok: false, result: { reason: "filters_mismatch", unsupported: ["match"], invalid: [] } });
    const invalid = await run({ type: "apply_filters", query: { kind: "nope", colors: "red", sort: { by: "x" } } }, { router });
    expect(invalid).toMatchObject({ ok: false, result: { reason: "filters_mismatch", unsupported: [], invalid: ["colors", "kind", "sort"] } });
    expect(router.push).not.toHaveBeenCalled();
  });

  it("refuses kinds the item query drops, and writes colours the way the route reads them", async () => {
    ackOk();
    const router = routerTo({ onLand: mountSearchPage });
    const kinds = await run({ type: "apply_filters", query: { kinds: ["image", "nope"] } }, { router });
    expect(kinds).toMatchObject({ ok: false, result: { reason: "filters_mismatch", unsupported: [], invalid: ["kinds"] } });
    expect(router.push).not.toHaveBeenCalled();
    const colors = await run({ type: "apply_filters", query: { colors: ["#FF8800", " #00aa11"] } }, { router });
    expect(router.push).toHaveBeenCalledWith("/search?colors=ff8800%2C00aa11");
    expect(colors).toMatchObject({ ok: true, result: { query: { colors: "ff8800,00aa11" } } });
  });

  it("applies a saved filter tab only if this workspace has it, and never navigates for one it does not", async () => {
    const pill = (slug: string) => ({ id: `p_${slug}`, slug, label: slug, source: "saved", filter: {}, hidden: false, position: "a0" });
    const f = mockFetch({
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "GET /api/pills": () => json({ pills: [pill("all"), pill("warm-tones")] }),
    });
    const router = routerTo({ onLand: mountSearchPage });
    const known = await run({ type: "apply_filters", query: { tab: "warm-tones" } }, { router });
    expect(known).toMatchObject({ ok: true, result: { query: { tab: "warm-tones" } } });
    expect(router.push).toHaveBeenCalledWith("/search?tab=warm-tones");
    const unknown = await run({ type: "apply_filters", query: { tab: "cold-tones" } }, { router });
    expect(unknown).toMatchObject({ ok: false, result: { reason: "filters_mismatch", invalid: ["tab"] } });
    expect(router.push).toHaveBeenCalledTimes(1);
    const all = await run({ type: "apply_filters", query: { tab: "all", q: "x" } }, { router });
    expect(all).toMatchObject({ ok: true });
    expect(f.find("GET", "/api/pills")).toHaveLength(2);

    mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }) });
    const lookupFailed = await run({ type: "apply_filters", query: { tab: "warm-tones" } }, { router });
    expect(lookupFailed).toMatchObject({ ok: false, result: { reason: "unavailable", tab: "warm-tones" } });
    expect(router.push).toHaveBeenCalledTimes(2);
  });

  it("lets the newer of two overlapping tab filters win, even when the older one's lookup returns first", async () => {
    const pill = (slug: string) => ({ id: `p_${slug}`, slug, label: slug, source: "saved", filter: {}, hidden: false, position: "a0" });
    const lookups: Array<ReturnType<typeof deferred<Response>>> = [];
    const f = mockFetch({
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "GET /api/pills": () => {
        const d = deferred<Response>();
        lookups.push(d);
        return d.promise;
      },
    });
    const pills = () => json({ pills: [pill("warm-tones"), pill("cold-tones")] });
    const router = routerTo({ onLand: mountSearchPage });
    const older = run({ type: "apply_filters", query: { tab: "warm-tones" } }, { router }, "cmd_older");
    const newer = run({ type: "apply_filters", query: { tab: "cold-tones" } }, { router }, "cmd_newer");
    await vi.waitFor(() => expect(lookups).toHaveLength(2));
    lookups[0]!.resolve(pills());
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
    lookups[1]!.resolve(pills());
    const [a, b] = await Promise.all([older, newer]);
    expect(router.push.mock.calls.map((c) => c[0])).toEqual(["/search?tab=warm-tones", "/search?tab=cold-tones"]);
    expect(a).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(b).toMatchObject({ ok: true, result: { query: { tab: "cold-tones" } } });
    expect(here()).toBe("/search?tab=cold-tones");
    expect(postedAcks(f).map((x) => [x.commandId, x.ok])).toEqual([
      ["cmd_older", false],
      ["cmd_newer", true],
    ]);
  });

  it("fails when the page drops a requested filter", async () => {
    ackOk();
    const ack = await run(
      { type: "apply_filters", query: { q: "warm", kinds: ["image"] } },
      { router: routerTo({ land: () => "/search?q=warm", onLand: mountSearchPage }), navigationWaitMs: 120 },
    );
    expect(ack).toMatchObject({
      ok: false,
      result: { reason: "filters_mismatch", expectedQuery: { kinds: "image", q: "warm" }, actualQuery: { q: "warm" }, searchPage: true },
    });
  });

  it("fails when the page applies a filter that was not requested", async () => {
    ackOk();
    const ack = await run(
      { type: "apply_filters", query: { q: "warm" } },
      { router: routerTo({ land: (h) => `${h}&sort=oldest`, onLand: mountSearchPage }), navigationWaitMs: 120 },
    );
    expect(ack).toMatchObject({ ok: false, result: { reason: "filters_mismatch", actualQuery: { q: "warm", sort: "oldest" } } });
  });

  it("waits for the search page to be mounted, and fails if it never is", async () => {
    ackOk();
    const later = routerTo({ onLand: () => setTimeout(mountSearchPage, 60) });
    expect(await run({ type: "apply_filters", query: { q: "warm" } }, { router: later })).toMatchObject({ ok: true });
    document.body.innerHTML = "";
    nextAt("/");
    const never = await run({ type: "apply_filters", query: { q: "warm" } }, { router: routerTo(), navigationWaitMs: 120 });
    expect(never).toMatchObject({ ok: false, result: { reason: "filters_mismatch", searchPage: false, actualQuery: { q: "warm" } } });
  });
});

describe("open_item and close_modal are verified", () => {
  it("acks open_item once the item modal shows that item, including encoded ids", async () => {
    ackOk();
    const ack = await run({ type: "open_item", id: "item 1" }, { router: routerTo({ delayMs: 20, onLand: () => mountItem("item 1") }) });
    expect(ack).toMatchObject({ ok: true, result: { id: "item 1", presentation: "modal", href: "/i/item%201" } });
  });

  it("fails open_item when the item never opens", async () => {
    ackOk();
    const ack = await run({ type: "open_item", id: "it_1" }, { router: routerTo({ land: () => null }), navigationWaitMs: 100 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "item_not_open", id: "it_1", expected: "/i/it_1", actual: "/" } });
  });

  it("fails open_item when the address changes but the item is not found", async () => {
    ackOk();
    const ack = await run({ type: "open_item", id: "missing" }, { router: routerTo(), navigationWaitMs: 100 });
    expect(here()).toBe("/i/missing");
    expect(ack).toMatchObject({ ok: false, result: { reason: "item_not_open", id: "missing", actual: "/i/missing", shown: null } });
    expect(ack.error).toMatch(/may not exist/);
  });

  it("fails open_item when another item, or the wrong presentation, is shown", async () => {
    ackOk();
    const other = await run({ type: "open_item", id: "it_1" }, { router: routerTo({ onLand: () => mountItem("it_9") }), navigationWaitMs: 100 });
    expect(other).toMatchObject({ ok: false, result: { reason: "item_not_open", shown: null } });
    nextAt("/");
    const page = await run({ type: "open_item", id: "it_1" }, { router: routerTo({ onLand: () => mountItem("it_1", "page") }), navigationWaitMs: 100 });
    expect(page).toMatchObject({ ok: false, result: { reason: "item_not_open", presentation: "modal", shown: "page" } });
  });

  it("does not report a full page it cannot open, and confirms one already shown", async () => {
    ackOk();
    const router = routerTo();
    const refused = await run({ type: "open_item", id: "it_1", modal: false }, { router });
    expect(router.push).not.toHaveBeenCalled();
    expect(refused).toMatchObject({ ok: false, result: { reason: "item_not_open", presentation: "page", shown: null } });
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    const shown = await run({ type: "open_item", id: "it_1", modal: false }, { router });
    expect(shown).toMatchObject({ ok: true, result: { id: "it_1", presentation: "page", href: "/i/it_1" } });
  });

  // With the Navigation API a close goes back to the entry the item view was opened from; without it, it shows the page
  // the item view was opened over, with a replace.
  it.each(["the Navigation API", "no Navigation API"])("acks close_modal only after the item view has closed (%s)", async (mode) => {
    ackOk();
    const api = mode === "the Navigation API" ? fakeNavigationApi(0) : null;
    nextGo("/i/it_1");
    const modal = mountItem("it_1");
    // Next unmounts the item view a moment after it has committed the page.
    fake.onRender = (route) => route === "/" && setTimeout(() => modal.remove(), 30);
    const router = routerTo();
    const ack = await run({ type: "close_modal" }, { router });
    if (api) expect(api.traverseTo).toHaveBeenCalledTimes(1);
    else expect(router.replace).toHaveBeenCalledWith("/", { scroll: false });
    expect(router.back).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: true, result: { closed: true } });
    expect(here()).toBe("/");
  });

  // In a real browser Next's popstate listener runs before the bridge's (listeners on window run in the order added) and
  // React 19 commits the restore inside it, so the restore's commit comes before the bridge sees the popstate.
  it("acks close_modal when Next commits the restore inside its own popstate listener (Navigation API)", async () => {
    ackOk();
    fake.syncTraversalRestore = true;
    const api = fakeNavigationApi(0);
    nextAt("/b/board-1");
    nextGo("/i/it_1");
    const modal = mountItem("it_1");
    fake.onRender = (route) => route === "/b/board-1" && modal.remove();
    const ack = await run({ type: "close_modal" }, { router: routerTo(), navigationWaitMs: 1000 });
    expect(api.traverseTo).toHaveBeenCalledTimes(1);
    expect(here()).toBe("/b/board-1");
    expect(ack).toMatchObject({ ok: true, result: { closed: true } });
  });

  it.each(["the Navigation API", "no Navigation API"])("fails close_modal when the item view stays open (%s)", async (mode) => {
    ackOk();
    const api = mode === "the Navigation API" ? fakeNavigationApi(0) : null;
    nextGo("/i/it_1");
    mountItem("it_1");
    const router = routerTo();
    const ack = await run({ type: "close_modal" }, { router, navigationWaitMs: 100 });
    if (api) expect(api.traverseTo).toHaveBeenCalledTimes(1);
    else expect(router.replace).toHaveBeenCalledTimes(1);
    expect(ack).toMatchObject({ ok: false, result: { reason: "modal_still_open" } });
  });

  it("does not go back when no item view is open, nor from a full item page", async () => {
    ackOk();
    const router = routerTo();
    const ack = await run({ type: "close_modal" }, { router });
    expect(router.back).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: true, result: { closed: false } });
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    expect(await run({ type: "close_modal" }, { router })).toMatchObject({ ok: true, result: { closed: false } });
    expect(router.back).not.toHaveBeenCalled();
  });

  it("a close after a pending open discards the open, so the late open cannot win and only the close succeeds", async () => {
    const f = ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 80, onLand: (dest) => dest.startsWith("/i/") && mountItem("it_1") });
    const open = run({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 1000 }, "cmd_open");
    const close = run({ type: "close_modal" }, { router, navigationWaitMs: 1000 }, "cmd_close");
    const [opened, closed] = await Promise.all([open, close]);
    expect(router.restores).toHaveBeenCalledWith(null, "", "/b/board-1");
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
    expect(opened).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(closed).toMatchObject({ ok: true, result: { closed: false, discarded: "/i/it_1" } });
    await new Promise((r) => setTimeout(r, 150));
    expect(here()).toBe("/b/board-1");
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    expect(postedAcks(f).map((x) => [x.commandId, x.ok])).toEqual(
      expect.arrayContaining([
        ["cmd_open", false],
        ["cmd_close", true],
      ]),
    );
  });

  it("a close leaves a pending page or filters navigation alone: both land and succeed", async () => {
    const f = ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 60, onLand: (dest) => dest.startsWith("/search") && mountSearchPage() });
    const nav = run({ type: "navigate", href: "/b/board-2" }, { router, navigationWaitMs: 1000 }, "cmd_nav");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("discarded");
    expect(await nav).toMatchObject({ ok: true, result: { navigated: "/b/board-2" } });

    const filters = run({ type: "apply_filters", query: { q: "warm" } }, { router, navigationWaitMs: 1000 }, "cmd_filters");
    expect(await run({ type: "close_modal" }, { router }, "cmd_close_2")).toMatchObject({ ok: true, result: { closed: false } });
    expect(await filters).toMatchObject({ ok: true, result: { query: { board: "board-2", q: "warm" } } });
    expect(router.restores).not.toHaveBeenCalled();
    expect(postedAcks(f).every((a) => a.ok)).toBe(true);
  });

  it("on a full item page, a close after a pending open discards it without showing the page's item as a modal", async () => {
    ackOk();
    nextAt("/i/it_9");
    mountItem("it_9", "page");
    // Any in-app navigation to an item route from here is intercepted and shows the item modal.
    const router = nextLikeRouter({ delayMs: 80, onLand: (dest) => mountItem(decodeURIComponent(dest.slice(3))) });
    const open = run({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 1000 }, "cmd_open");
    const close = run({ type: "close_modal" }, { router, navigationWaitMs: 1000 }, "cmd_close");
    const [opened, closed] = await Promise.all([open, close]);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.restores).toHaveBeenCalledWith(null, "", "/i/it_9");
    expect(opened).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(closed).toMatchObject({ ok: true, result: { closed: false, discarded: "/i/it_1" } });
    await sleep(150);
    expect(here()).toBe("/i/it_9");
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    expect(document.querySelector('[data-testid="item-page"][data-item-id="it_9"]')).not.toBeNull();
  });

  it("the discard is confirmed: an open that lands anyway during the revision wait fails the close, and neither succeeds", async () => {
    ackOk();
    slowFrames(30);
    nextAt("/b/board-1");
    // This navigation cannot be discarded any more (Next had already committed it): it commits whatever the discard does,
    // after the view the discard restored.
    const router = {
      push: vi.fn((href: string) =>
        later(() => {
          fake.commit(href, "push");
          mountItem("it_1");
        }, 50),
      ),
      back: vi.fn(),
    };
    const open = run({ type: "open_item", id: "it_1" }, { router, getRevision: () => 1, navigationWaitMs: 1000 }, "cmd_open");
    const close = run({ type: "close_modal" }, { router, getRevision: () => 1, navigationWaitMs: 1000 }, "cmd_close");
    const [opened, closed] = await Promise.all([open, close]);
    expect(opened).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(closed).toMatchObject({ ok: false, result: { reason: "modal_still_open" } });
  });

  it("a navigation acknowledged as failed cannot land afterwards: a timed-out open and an expired navigate are discarded", async () => {
    ackOk();
    nextAt("/b/board-1");
    // Next has no navigation timeout: these would still land after the command's wait or deadline.
    const router = nextLikeRouter({ delayMs: 300, onLand: (dest) => dest.startsWith("/i/") && mountItem("it_1") });
    const open = await run({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 100 }, "cmd_open");
    expect(open).toMatchObject({ ok: false, result: { reason: "item_not_open", actual: "/b/board-1" } });
    expect(router.restores).toHaveBeenCalledWith(null, "", "/b/board-1");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    const nav = await run({ type: "navigate", href: "/b/board-2" }, { router, origin: meta({ expiresAt: Date.now() + 80 }) }, "cmd_nav");
    expect(nav).toMatchObject({ ok: false, result: { reason: "expired" } });
    await sleep(400);
    expect(here()).toBe("/b/board-1");
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
  });

  it("leaves a failed push alone when the person has followed a link since, and says it may still land", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 300 });
    const pending = runPushed({ type: "navigate", href: "/b/board-2" }, { router, navigationWaitMs: 100 });
    // The person's link starts their own navigation, which Next now has pending in place of the command's.
    clickControl();
    router.push("/b/person");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(300);
    expect(here()).toBe("/b/person");

    // A request the bridge cannot tell from that one keeps the push the same way: it lands, as the ack warned.
    nextAt("/b/board-1");
    router.restores.mockClear();
    const kept = runPushed({ type: "navigate", href: "/b/board-2" }, { router, navigationWaitMs: 100 });
    otherNavigationRequest();
    expect(await kept).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(250);
    expect(here()).toBe("/b/board-2");
  });

  it("a close leaves a pending open alone once the person has started their own navigation, and never cancels theirs", async () => {
    const f = ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 220, onLand: (dest) => dest.startsWith("/i/") && mountItem("it_2") });
    const open = runPushed({ type: "open_item", id: "it_2" }, { router }, "cmd_open");
    // The person presses a link: their navigation replaces the open as the one Next has pending.
    clickControl();
    router.push("/b/person");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    // The close cannot promise the item stays closed, so it fails and says the open may still land.
    expect(close).toMatchObject({ ok: false, result: { reason: "modal_still_open", closed: false, pending: "/i/it_2", mayStillLand: true } });
    expect(close.result).not.toHaveProperty("discarded");
    await sleep(270);
    expect(here()).toBe("/b/person");
    expect(router.restores).not.toHaveBeenCalled();
    expect(await open).toMatchObject({ ok: false, result: { reason: "superseded", push: "dropped", actual: "/b/person" } });
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    expect(postedAcks(f).map((a) => [a.commandId, a.ok])).toEqual([
      ["cmd_close", false],
      ["cmd_open", false],
    ]);
  });

  it("a full item page asked for while the person's navigation is pending leaves it alone and fails", async () => {
    ackOk();
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    const router = nextLikeRouter({ delayMs: 220 });
    const open = runPushed({ type: "open_item", id: "it_2" }, { router }, "cmd_open");
    clickControl();
    router.push("/b/person");
    const page = await run({ type: "open_item", id: "it_1", modal: false }, { router }, "cmd_page");
    // The page shows it_1 for now, but the person's navigation is about to take it away: no success.
    expect(page).toMatchObject({
      ok: false,
      result: { reason: "item_not_open", id: "it_1", presentation: "page", shown: "page", pending: "/i/it_2", mayStillLand: true },
    });
    expect(page.result).not.toHaveProperty("discarded");
    await sleep(270);
    expect(here()).toBe("/b/person");
    expect(router.restores).not.toHaveBeenCalled();
    expect(await open).toMatchObject({ ok: false, result: { reason: "superseded", push: "dropped" } });
  });

  it("keys count only for the navigation they start: typing, Enter and Escape alone discard, a search or a back does not", async () => {
    ackOk();
    nextAt("/b/board-1");
    const field = document.createElement("textarea");
    document.body.appendChild(field);
    const router = nextLikeRouter({ delayMs: 300 });
    const typed = runPushed({ type: "navigate", href: "/b/board-2" }, { router, navigationWaitMs: 100 });
    for (const key of ["a", " ", "Enter", "Escape"]) field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    expect(await typed).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
    expect((await typed).result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(300);
    expect(here()).toBe("/b/board-1");

    // Enter in the search field searches: that navigation is the person's, and stays.
    const entered = runPushed({ type: "navigate", href: "/b/board-3" }, { router, navigationWaitMs: 100 });
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    router.push("/search?q=typed");
    expect(await entered).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(300);
    expect(here()).toBe("/search?q=typed");

    // Escape that closes the item modal goes back: a traversal is the person's too.
    const escaped = runPushed({ type: "navigate", href: "/b/board-4" }, { router, navigationWaitMs: 100 });
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
    expect(await escaped).toMatchObject({ ok: false, result: { mayStillLand: true } });
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(300);
  });

  it("the bridge's own preview input is not the person's: a failed push is still discarded", async () => {
    ackOk();
    nextAt("/b/board-1");
    const preview = document.createElement("div");
    preview.setAttribute("data-artifact-id", "a1");
    document.body.appendChild(preview);
    const keys: string[] = [];
    preview.addEventListener("keydown", (e) => keys.push(e.key));
    const router = nextLikeRouter({ delayMs: 300 });
    const nav = runPushed({ type: "navigate", href: "/b/board-2" }, { router, navigationWaitMs: 100 }, "cmd_nav");
    // interact_preview types on a preview element outside any text field, ending with a Space.
    const typed = run({ type: "interact_preview", action: "type", text: "a " }, { router, delegatedTimeoutMs: 200 }, "cmd_type");
    // The person presses Enter there, on a form that navigates.
    preview.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    router.push("/b/from-preview");
    // The preview got the bridge's typing first (its Space), then the person's Enter, while the push was pending.
    expect(keys).toEqual([" ", "Enter"]);
    expect(await typed).toMatchObject({ ok: true });
    const ack = await nav;
    expect(ack).toMatchObject({ ok: false, result: { mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(300);
    expect(here()).toBe("/b/from-preview");

    // Without the person's navigation, only the bridge's own events happened: the push is discarded.
    nextAt("/b/board-1");
    const quiet = runPushed({ type: "navigate", href: "/b/board-5" }, { router, navigationWaitMs: 100 });
    await run({ type: "interact_preview", action: "type", text: "a " }, { router, delegatedTimeoutMs: 200 });
    expect(await quiet).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
    expect((await quiet).result).not.toHaveProperty("mayStillLand");
    await sleep(350);
    expect(here()).toBe("/b/board-1");
  });

  it("keeps tracking a failed push the person may have replaced: a later close or page open says it may still land", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 300, onLand: (dest) => dest.startsWith("/i/") && mountItem(dest.slice(3)) });
    const open = runPushed({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 100 }, "cmd_open");
    otherNavigationRequest();
    expect(await open).toMatchObject({ ok: false, result: { reason: "item_not_open", mayStillLand: true } });
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: false, result: { reason: "modal_still_open", closed: false, pending: "/i/it_1", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    // Nothing replaced the open in the test router, so it does land, as both acks warned.
    await sleep(250);
    expect(here()).toBe("/i/it_1");
    expect(document.querySelector('[data-testid="item-modal"] [data-item-id="it_1"]')).not.toBeNull();
  });

  it("forgets a kept push once the page has moved, so a later close reports nothing pending", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 200 });
    const open = runPushed({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 60 }, "cmd_open");
    clickControl();
    router.push("/b/person");
    expect(await open).toMatchObject({ ok: false, result: { mayStillLand: true } });
    await sleep(250);
    expect(here()).toBe("/b/person");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("pending");
    expect(router.restores).not.toHaveBeenCalled();
  });

  it("a hotkey outside a text field counts as the person's navigation: a close then leaves the pending open alone", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 220, onLand: (dest) => dest.startsWith("/i/") && mountItem("it_2") });
    const open = runPushed({ type: "open_item", id: "it_2" }, { router }, "cmd_open");
    // The Nav hotkey "b" goes to the boards page.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    router.push("/boards");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: false, result: { reason: "modal_still_open", pending: "/i/it_2", mayStillLand: true } });
    await sleep(270);
    expect(here()).toBe("/boards");
    expect(router.restores).not.toHaveBeenCalled();
    await open;
  });

  it("with an item modal open, a close does not go back over the person's own pending navigation", async () => {
    ackOk();
    nextAt("/i/it_1");
    mountItem("it_1");
    const router = nextLikeRouter({ delayMs: 200, onLand: (dest) => dest.startsWith("/i/") && mountItem(dest.slice(3)) });
    const nav = runPushed({ type: "navigate", href: "/b/x" }, { router }, "cmd_nav");
    // The person presses the modal's "next" button.
    clickControl("button");
    router.push("/i/it_3");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(router.back).not.toHaveBeenCalled();
    expect(close).toMatchObject({ ok: false, result: { reason: "modal_still_open", pending: "/b/x", mayStillLand: true } });
    await sleep(250);
    expect(here()).toBe("/i/it_3");
    expect(document.querySelector('[data-testid="item-modal"] [data-item-id="it_3"]')).not.toBeNull();
    expect(await nav).toMatchObject({ ok: false });
  });

  it("a page open that leaves another navigation alone fails, and still supersedes an older filter whose lookup is pending", async () => {
    const pill = (slug: string) => ({ id: `p_${slug}`, slug, label: slug, source: "saved", filter: {}, hidden: false, position: "a0" });
    const lookup = deferred<Response>();
    mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), "GET /api/pills": () => lookup.promise });
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    const router = nextLikeRouter({ delayMs: 200 });
    const nav = runPushed({ type: "navigate", href: "/b/x" }, { router }, "cmd_nav");
    otherNavigationRequest();
    const filters = run({ type: "apply_filters", query: { tab: "warm-tones" } }, { router }, "cmd_filters");
    const page = await run({ type: "open_item", id: "it_1", modal: false }, { router }, "cmd_page");
    expect(page).toMatchObject({ ok: false, result: { reason: "item_not_open", presentation: "page", pending: "/b/x", mayStillLand: true } });
    lookup.resolve(json({ pills: [pill("warm-tones")] }));
    expect(await filters).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(router.push.mock.calls.map((c) => c[0])).toEqual(["/b/x"]);
    await nav;
  });

  it("stops tracking a kept push once it has landed, even when the page comes back to its address", async () => {
    ackOk();
    nextAt("/i/it_9");
    mountItem("it_9", "page");
    const router = nextLikeRouter({ delayMs: 150, onLand: () => mountItem("it_9") });
    const open = runPushed({ type: "open_item", id: "it_9" }, { router, navigationWaitMs: 60 }, "cmd_open");
    otherNavigationRequest();
    expect(await open).toMatchObject({ ok: false, result: { mayStillLand: true } });
    // The kept open lands and shows the modal; the person then closes it and is back on the full page.
    await vi.waitFor(() => expect(document.querySelector('[data-testid="item-modal"]')).not.toBeNull());
    await sleep(150);
    mountItem("it_9", "page");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("pending");
  });

  it("fails a push as soon as the person's own navigation lands in its place, not after the whole wait", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 100 });
    const started = Date.now();
    const nav = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 6000 }, "cmd_nav");
    clickControl();
    router.push("/b/person");
    const ack = await nav;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(here()).toBe("/b/person");
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded", push: "dropped", expected: "/b/x", actual: "/b/person" } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).not.toHaveBeenCalled();
  });

  it("a redirect of the push is not the person's: a request that starts after it commits leaves the slow answer", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = routerTo({ land: () => "/login", onLand: () => otherNavigationRequest("/b/other") });
    const ack = await runPushed({ type: "navigate", href: "/canvas/main" }, { router, navigationWaitMs: 300 });
    expect(rendered()).toBe("/login");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
  });

  it("a redirect Next follows with a request of its own, with no input from the person, is not the person's", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 40, land: () => "/login" });
    const pending = runPushed({ type: "navigate", href: "/canvas/main" }, { router, navigationWaitMs: 300 });
    // Next asks for the redirect's page before it commits there.
    otherNavigationRequest("/login");
    const ack = await pending;
    expect(rendered()).toBe("/login");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
  });

  it("once a command has expired, a replacement seen afterwards does not make it stale", async () => {
    ackOk();
    nextAt("/b/board-1");
    slowFrames(90);
    const router = nextLikeRouter({ delayMs: 250 });
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, origin: meta({ expiresAt: Date.now() + 40 }) });
    later(() => {
      clickControl();
      nextLikeRouter({ delayMs: 15 }).push("/b/person");
    }, 50);
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired" } });
  });

  // Review of 97cc558: only a navigation the person started by hand (a link or a form) is proof that theirs replaced the
  // push, the press may come before the push, and expiry outranks a newer command.
  it("(a) a click or key that starts no navigation, during Next's replay of the push's redirect, leaves the slow answer", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 65, land: () => "/login" });
    const pending = runPushed({ type: "navigate", href: "/canvas/main" }, { router, navigationWaitMs: 280 });
    nextNavigationRequest("/canvas/main");
    clickControl("button", undefined, "Copy image");
    document.body.dispatchEvent(__asPersonEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true })));
    // Next replays the redirect with a request of its own.
    otherNavigationRequest("/login");
    const ack = await pending;
    expect(rendered()).toBe("/login");
    // Until 9a43c3d this was navigation_mismatch. The click may have started a navigation the bridge cannot see, and a
    // navigation followed it, so the answer is superseded; never ok either way.
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("(b) the canvas's own preview typing is not the person's input: the push's redirect leaves the slow answer", async () => {
    ackOk();
    nextAt("/canvas/test");
    const host = document.createElement("div");
    host.setAttribute("data-testid", "canvas-host");
    host.innerHTML = '<div data-node-id="n1"><input /></div>';
    document.body.appendChild(host);
    const keys: string[] = [];
    host.addEventListener("keydown", (e) => keys.push(e.key));
    // As CanvasHost does: it takes interact_preview and runs it on the preview in the page.
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command: ClientCommand & { type: "interact_preview" }; commandId: string; respond: (r: unknown) => void }>).detail;
      if (detail?.command?.type !== "interact_preview") return;
      ev.preventDefault();
      void interactWithPreview(host, detail.command, { commandId: detail.commandId }).then(detail.respond);
    };
    window.addEventListener("stash:client-command", onCommand);
    cleanups.push(() => {
      window.removeEventListener("stash:client-command", onCommand);
      host.remove();
    });
    const router = routerTo({ delayMs: 65, land: () => "/login" });
    const pending = runPushed({ type: "navigate", href: "/canvas/main" }, { router, navigationWaitMs: 280 });
    nextNavigationRequest("/canvas/main");
    const typed = await run(
      { type: "interact_preview", action: "type", targetId: "n1", selector: "input", text: "z" },
      { router, delegatedTimeoutMs: 200 },
      "cmd_type",
    );
    expect(typed).toMatchObject({ ok: true });
    expect(keys).toContain("z");
    otherNavigationRequest("/login");
    const ack = await pending;
    expect(rendered()).toBe("/login");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
  });

  it("(c) a command whose deadline has passed answers expired even when a newer command has pushed since, which keeps its push", async () => {
    ackOk();
    nextAt("/b/board-1");
    slowFrames(110);
    const router = nextLikeRouter({ delayMs: 250 });
    const older = runPushed({ type: "navigate", href: "/b/x" }, { router, origin: meta({ expiresAt: Date.now() + 40 }) }, "cmd_older");
    let newer: Promise<ClientCommandOutcome> | null = null;
    later(() => {
      newer = run({ type: "navigate", href: "/b/newer" }, { router: nextLikeRouter({ delayMs: 10 }), navigationWaitMs: 2000 }, "cmd_newer");
    }, 55);
    const ack = await older;
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired" } });
    await vi.waitFor(() => expect(newer).not.toBeNull());
    expect(await newer!).toMatchObject({ ok: true });
    expect(rendered()).toBe("/b/newer");
  });

  it("(d) a link pressed before the push and released after it is the person's navigation: the push fails at once", async () => {
    ackOk();
    nextAt("/b/a");
    const link = document.createElement("a");
    link.href = "/b/person";
    document.body.appendChild(link);
    cleanups.push(() => link.remove());
    const router = nextLikeRouter({ delayMs: 40 });
    link.addEventListener("click", (e) => {
      e.preventDefault();
      router.push("/b/person");
    });
    link.dispatchEvent(__asPersonEvent(new Event("pointerdown", { bubbles: true })));
    const started = Date.now();
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 280 });
    link.dispatchEvent(__asPersonEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
    const ack = await pending;
    expect(rendered()).toBe("/b/person");
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(Date.now() - started).toBeLessThan(250);
  });

  it("a GET form the person submits is their navigation, whatever query its fields make: the push fails at once", async () => {
    ackOk();
    nextAt("/b/a");
    const form = document.createElement("form");
    form.action = "/search";
    document.body.appendChild(form);
    cleanups.push(() => form.remove());
    const router = nextLikeRouter({ delayMs: 40 });
    const started = Date.now();
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 1500 });
    // As Next's Form does: it keeps the browser from submitting and pushes the search with the fields' query.
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      router.push("/search?q=warm");
    });
    form.dispatchEvent(__asPersonEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const ack = await pending;
    expect(rendered()).toBe("/search?q=warm");
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // Browser recheck of 97cc558: a push the server redirects, or whose page rewrites its own address, has landed; and a
  // back of the person's drops a pending push at once.
  /** A page response the server redirected to `to` (Next's own request adds `_rsc`). */
  const redirectedTo = (to: string) => {
    const res = new Response("", { status: 200 });
    Object.defineProperty(res, "redirected", { value: true });
    Object.defineProperty(res, "url", { value: `${window.location.origin}${to}${to.includes("?") ? "&" : "?"}_rsc=t` });
    return res;
  };

  it("(e) a push the server redirects fails at once as redirected, with the address the page went to", async () => {
    mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), "GET /b/made": () => redirectedTo("/b/motion?from=redir") });
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 40, land: () => "/b/motion?from=redir" });
    const started = Date.now();
    const pending = runPushed({ type: "navigate", href: "/b/made?redir=1" }, { router, navigationWaitMs: 2000 });
    nextNavigationRequest("/b/made?redir=1");
    const ack = await pending;
    expect(rendered()).toBe("/b/motion?from=redir");
    expect(ack).toMatchObject({ ok: false, result: { reason: "redirected", expected: "/b/made?redir=1", location: "/b/motion?from=redir" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("(e) a push whose page rewrites its own address before the check passes fails at once as drifted, never ok", async () => {
    ackOk();
    nextAt("/b/board-1");
    // As the new-item page does: once it renders, it replaces its address with the kind it shows.
    const router = routerTo({ delayMs: 40, onLand: () => fake.navigate("/new?kind=recipe", "replace", 0) });
    const started = Date.now();
    const ack = await runPushed({ type: "navigate", href: "/new?slow=1" }, { router, navigationWaitMs: 2000 });
    expect(rendered()).toBe("/new?kind=recipe");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", drifted: true, actual: "/new?kind=recipe" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // Review of 2d841a9: a redirect or a rewrite never makes a command succeed.
  it("blocker 1: the person's link to where the push is redirected, clicked before it commits, is theirs: never the agent's success", async () => {
    const response = deferred<Response>();
    mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), "GET /b/x": () => response.promise });
    nextAt("/b/a");
    const router = nextLikeRouter({ delayMs: 90 });
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 450 });
    clickControl("a", "/b/person");
    router.push("/b/person");
    response.resolve(redirectedTo("/b/person"));
    const ack = await pending;
    expect(rendered()).toBe("/b/person");
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("blocker 2: a requested fragment the page drops, or a required modal that never shows, is never ok", async () => {
    ackOk();
    slowFrames(30);
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 20, onLand: () => fake.navigate("/new?kind=recipe", "replace", 15) });
    const lost = await runPushed({ type: "navigate", href: "/new?kind=recipe#title" }, { router, navigationWaitMs: 600 });
    expect(here()).toBe("/new?kind=recipe");
    expect(lost).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });

    // On the item's full page, a navigate to it needs the modal; a same-address replace does not stand in for it.
    nextGo("/i/it_1");
    mountItem("it_1", "page");
    const same = routerTo({ delayMs: 10, onLand: () => fake.navigate("/i/it_1", "replace", 5) });
    const noModal = await runPushed({ type: "navigate", href: "/i/it_1" }, { router: same, navigationWaitMs: 300 }, "cmd_item");
    expect(noModal).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
  });

  it("blocker 3: a late request of an earlier push to the same address never gives the newer one its redirect", async () => {
    let calls = 0;
    mockFetch({
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "GET /b/x": () => (++calls === 1 ? redirectedTo("/b/y") : new Response("", { status: 200 })),
    });
    nextAt("/b/a");
    const first = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 400, requestDelayMs: 25 }), navigationWaitMs: 400 }, "cmd_first");
    const second = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 400, requestDelayMs: 55 }), navigationWaitMs: 400 }, "cmd_second");
    later(() => nextLikeRouter({ delayMs: 20 }).push("/b/y"), 85);
    expect(await first).toMatchObject({ ok: false, result: { reason: "superseded" } });
    const ack = await second;
    expect(rendered()).toBe("/b/y");
    expect(ack.ok).toBe(false);
    expect(ack).not.toMatchObject({ result: { reason: "redirected" } });
  });

  it("warning 5: a redirect on Next's replay of a redirected request is followed to the address the page went to", async () => {
    mockFetch({
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "GET /canvas/main": () => redirectedTo("/auth/sign-in"),
      "GET /auth/sign-in": () => redirectedTo("/b/final"),
    });
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 60, land: () => "/b/final" });
    const started = Date.now();
    const pending = runPushed({ type: "navigate", href: "/canvas/main" }, { router, navigationWaitMs: 1500 });
    nextNavigationRequest("/canvas/main");
    // Next replays the request at the address it was redirected to, and that one is redirected again.
    later(() => nextNavigationRequest("/auth/sign-in"), 20);
    const ack = await pending;
    expect(rendered()).toBe("/b/final");
    expect(ack).toMatchObject({ ok: false, result: { reason: "redirected", location: "/b/final" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("warning 6: Space on a link, which does not follow it, is not the person's navigation", async () => {
    ackOk();
    nextAt("/b/a");
    const link = document.createElement("a");
    link.href = "/boards";
    document.body.appendChild(link);
    cleanups.push(() => link.remove());
    link.dispatchEvent(__asPersonEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 400 }), navigationWaitMs: 280 });
    later(() => nextLikeRouter({ delayMs: 10 }).push("/boards"), 55);
    const ack = await pending;
    expect(rendered()).toBe("/boards");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
  });

  // Review of 2fa60de: a command succeeds only on its own push's commit, in a window nothing else touched.
  it("review of 2fa60de, B1: the person's navigation to the push's own address is theirs, never the agent's success", async () => {
    ackOk();
    nextAt("/b/a");
    const own = vi.fn();
    const theirs = vi.fn();
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 900, onLand: own }), navigationWaitMs: 270 });
    clickControl("a", "/b/x");
    nextLikeRouter({ delayMs: 35, onLand: theirs }).push("/b/x");
    const ack = await pending;
    expect(theirs).toHaveBeenCalledTimes(1);
    expect(own).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("review of 2fa60de, B1: the person's navigation the server redirects to the push's address is theirs, never the agent's success", async () => {
    const response = deferred<Response>();
    let calls = 0;
    mockFetch({
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "GET /b/x": () => (++calls === 1 ? response.promise : new Response("", { status: 200 })),
      "GET /b/person": () => redirectedTo("/b/x"),
    });
    nextAt("/b/a");
    const own = vi.fn();
    const theirs = vi.fn();
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 900, onLand: own }), navigationWaitMs: 270 });
    clickControl("a", "/b/person");
    nextNavigationRequest("/b/person");
    await sleep(3);
    // Next replays the person's redirected request at the push's own address, and commits their page there.
    nextNavigationRequest("/b/x");
    fake.navigate("/b/x", "push", 35, theirs);
    const ack = await pending;
    response.resolve(new Response("", { status: 200 }));
    expect(theirs).toHaveBeenCalledTimes(1);
    expect(own).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  for (const type of ["open_item", "apply_filters"] as const) {
    it(`review of 2fa60de, B1: ${type} is never confirmed by the person's navigation to its address`, async () => {
      ackOk();
      nextAt("/");
      const own = vi.fn();
      const theirs = vi.fn(() => (type === "open_item" ? mountItem("it_1") : mountSearchPage()));
      const command: ClientCommand = type === "open_item" ? { type, id: "it_1" } : { type, query: { q: "warm" } };
      const pending = runPushed(command, { router: nextLikeRouter({ delayMs: 900, onLand: own }), navigationWaitMs: 300 });
      const target = fake.pending()!;
      clickControl("a", target);
      nextLikeRouter({ delayMs: 25, onLand: theirs }).push(target);
      const ack = await pending;
      expect(theirs).toHaveBeenCalledTimes(1);
      expect(own).not.toHaveBeenCalled();
      expect(ack.ok).toBe(false);
    });
  }

  for (const phase of ["before the check", "during the revision wait"]) {
    it(`review of 2fa60de, B2: a modal the person's later navigation shows never confirms a push that landed without it (${phase})`, async () => {
      ackOk();
      nextAt("/i/it_1");
      mountItem("it_1", "page");
      slowFrames(100);
      const revision = phase === "during the revision wait";
      const router = nextLikeRouter({ delayMs: 10, onLand: () => (revision ? mountItem("it_1") : undefined) });
      const pending = runPushed({ type: "navigate", href: "/i/it_1" }, { router, navigationWaitMs: 500, getRevision: () => 1 });
      await sleep(revision ? 120 : 25);
      clickControl("a", "/b/person");
      nextLikeRouter({ delayMs: 5, onLand: () => (document.body.innerHTML = "") }).push("/b/person");
      await sleep(15);
      clickControl("a", "/i/it_1");
      nextLikeRouter({ delayMs: 5, onLand: () => mountItem("it_1") }).push("/i/it_1");
      const ack = await pending;
      expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
    });
  }

  it("review of 2fa60de, B2: a parameter the person adds after the push landed never confirms it", async () => {
    ackOk();
    nextAt("/b/a");
    slowFrames(100);
    const router = nextLikeRouter({ delayMs: 10 });
    const pending = runPushed({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 320 });
    await sleep(25);
    expect(here()).toBe("/search?q=warm");
    clickControl("a", "/search?q=warm&kind=image");
    router.push("/search?q=warm&kind=image");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  for (const replay of [true, false]) {
    it(`review of 2fa60de, B3: the person's slow click to where the push was redirected is left to land${replay ? ", after Next's replay" : ""}`, async () => {
      mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), "GET /b/x": () => redirectedTo("/b/person") });
      nextAt("/b/a");
      const own = vi.fn();
      const theirs = vi.fn();
      const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 800, onLand: own }), navigationWaitMs: 120 });
      await sleep(10);
      if (replay) {
        nextNavigationRequest("/b/person");
        await sleep(12);
      }
      clickControl("a", "/b/person");
      const person = nextLikeRouter({ delayMs: 220, onLand: theirs });
      person.push("/b/person");
      const ack = await pending;
      await sleep(200);
      expect(ack.ok).toBe(false);
      expect(own).not.toHaveBeenCalled();
      expect(theirs).toHaveBeenCalledTimes(1);
      expect(person.restores).not.toHaveBeenCalled();
      expect(rendered()).toBe("/b/person");
    });
  }

  it("review of 2fa60de, B3: the person's slow click to the push's own address is left to land", async () => {
    ackOk();
    nextAt("/b/a");
    const own = vi.fn();
    const theirs = vi.fn();
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 800, onLand: own }), navigationWaitMs: 120 });
    await sleep(15);
    clickControl("a", "/b/x");
    const person = nextLikeRouter({ delayMs: 220, onLand: theirs });
    person.push("/b/x");
    const ack = await pending;
    await sleep(200);
    expect(ack.ok).toBe(false);
    expect(own).not.toHaveBeenCalled();
    expect(theirs).toHaveBeenCalledTimes(1);
    expect(person.restores).not.toHaveBeenCalled();
  });

  it("review of 2fa60de: a redirect failure names where the server sent the page, not where the person went after", async () => {
    mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }), "GET /b/x": () => redirectedTo("/b/dest") });
    nextAt("/b/a");
    slowFrames(100);
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: routerTo({ delayMs: 5, land: () => "/b/dest" }), navigationWaitMs: 600 });
    nextNavigationRequest("/b/x");
    await sleep(30);
    expect(rendered()).toBe("/b/dest");
    // An app navigation (no press of the person's) after the redirected page committed.
    fake.navigate("/b/other", "push", 5);
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "redirected", location: "/b/dest", actual: "/b/other" } });
  });

  // A navigation the bridge cannot see: a hotkey to a page Next has cached sends no request. Any key or press of the
  // person's in the push's window means the push is never ok and never discarded (follow-up to the review of 2fa60de).
  const pressKey = (key: string, on: EventTarget = document.body) =>
    on.dispatchEvent(__asPersonEvent(new KeyboardEvent("keydown", { key, bubbles: true, shiftKey: key === "Shift" })));

  it("a hotkey to a cached page at the push's own address, with no request, is never the push's success", async () => {
    ackOk();
    nextAt("/b/a");
    const own = vi.fn();
    const theirs = vi.fn();
    const router = nextLikeRouter({ delayMs: 900, onLand: own });
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 300 });
    pressKey("j");
    fake.navigate("/b/x", "push", 20, theirs);
    const ack = await pending;
    expect(theirs).toHaveBeenCalledTimes(1);
    expect(own).not.toHaveBeenCalled();
    expect(router.restores).not.toHaveBeenCalled();
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("a slow hotkey navigation to a cached page, with no request, is never cancelled with the push", async () => {
    ackOk();
    nextAt("/b/a");
    const own = vi.fn();
    const theirs = vi.fn();
    const router = nextLikeRouter({ delayMs: 800, onLand: own });
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 120 });
    await sleep(15);
    pressKey("ArrowRight");
    fake.navigate("/b/person", "push", 220, theirs);
    const ack = await pending;
    await sleep(200);
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
    expect(router.restores).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();
    expect(theirs).toHaveBeenCalledTimes(1);
    expect(rendered()).toBe("/b/person");
  });

  it("a hotkey that moves the page after the push landed, with no request, is the person's: superseded", async () => {
    ackOk();
    nextAt("/b/a");
    slowFrames(100);
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router: nextLikeRouter({ delayMs: 10 }), navigationWaitMs: 600 });
    await sleep(30);
    expect(rendered()).toBe("/b/x");
    pressKey("ArrowRight");
    fake.navigate("/b/next", "push", 5);
    const ack = await pending;
    expect(rendered()).toBe("/b/next");
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("a press in the page in the push's window, even one that starts nothing, means the push is never ok and never discarded", async () => {
    ackOk();
    nextAt("/b/a");
    const router = nextLikeRouter({ delayMs: 800 });
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 120 });
    clickControl("h1");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
    expect(router.restores).not.toHaveBeenCalled();
  });

  it("Shift alone, typing in a text field or contenteditable, and a press in the agent panel change nothing", async () => {
    ackOk();
    nextAt("/b/a");
    const field = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const dock = document.createElement("aside");
    dock.setAttribute("data-testid", "agent-dock");
    const send = document.createElement("button");
    dock.appendChild(send);
    document.body.append(field, editable, dock);
    cleanups.push(() => [field, editable, dock].forEach((el) => el.remove()));
    const router = routerTo({ delayMs: 30 });
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router });
    pressKey("Shift");
    pressKey("j", field);
    pressKey("Enter", field);
    pressKey("k", editable);
    pressKey("a", dock.appendChild(document.createElement("textarea")));
    send.dispatchEvent(__asPersonEvent(new Event("pointerdown", { bubbles: true })));
    send.dispatchEvent(__asPersonEvent(new MouseEvent("click", { bubbles: true, button: 0 })));
    const ack = await pending;
    expect(ack).toMatchObject({ ok: true });
    expect(here()).toBe("/b/x");
  });

  it("(g) a page that starts replacing its own address in the task its push commits in is never ok", async () => {
    ackOk();
    nextAt("/b/board-1");
    // As the new-item page does in the browser: its replace's request goes out as the push lands, and commits later.
    const router = routerTo({
      delayMs: 20,
      onLand: () => {
        nextNavigationRequest("/new?kind=recipe");
        fake.navigate("/new?kind=recipe", "replace", 40);
      },
    });
    const ack = await runPushed({ type: "navigate", href: "/new" }, { router, navigationWaitMs: 2000, getRevision: () => Date.now() });
    expect(rendered()).toBe("/new?kind=recipe");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", drifted: true, actual: "/new?kind=recipe" } });
  });

  it("(g) a replace with no request that commits in the quiet window after the check is never ok", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = routerTo({ delayMs: 20, onLand: () => later(() => fake.navigate("/new?kind=recipe", "replace", 0), 0) });
    const ack = await runPushed({ type: "navigate", href: "/new" }, { router, navigationWaitMs: 2000, getRevision: () => Date.now() });
    expect(rendered()).toBe("/new?kind=recipe");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", drifted: true } });
  });

  it("(h) the page must be at the requested address exactly: parameter order aside, nothing added", async () => {
    ackOk();
    nextAt("/b/board-1");
    const reordered = await runPushed({ type: "navigate", href: "/search?q=warm&kind=image" }, { router: routerTo({ delayMs: 10, land: () => "/search?kind=image&q=warm" }) });
    expect(reordered).toMatchObject({ ok: true });
    const added = await runPushed({ type: "navigate", href: "/new" }, { router: routerTo({ delayMs: 10, land: () => "/new?kind=recipe" }), navigationWaitMs: 200 }, "cmd_added");
    expect(added).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", actual: "/new?kind=recipe" } });
  });

  it("(f) the person's back while a push is pending fails it at once, though Next commits the restore only later", async () => {
    ackOk();
    nextAt("/b/board-1");
    nextGo("/b/board-2");
    // Next holds the restore until the pending push's request answers.
    fake.restoreDelayMs = 1500;
    const router = nextLikeRouter({ delayMs: 2500 });
    const started = Date.now();
    const pending = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 3000 });
    window.history.back();
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded", push: "dropped" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not report as pending an open whose page has since committed the person's navigation", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 100 });
    const open = runPushed({ type: "open_item", id: "it_2" }, { router }, "cmd_open");
    clickControl();
    router.push("/b/person");
    await sleep(150);
    expect(here()).toBe("/b/person");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("pending");
    expect(await open).toMatchObject({ ok: false, result: { reason: "superseded", push: "dropped", actual: "/b/person" } });
  });

  it("a push the person's navigation replaced stays gone when the page comes back to its address", async () => {
    ackOk();
    nextAt("/b/board-1");
    nextGo("/i/it_1");
    mountItem("it_1");
    const router = nextLikeRouter({ delayMs: 60, onLand: (dest) => dest.startsWith("/i/") && mountItem(dest.slice(3)) });
    // Next unmounts the item view when it renders a page that is not an item's.
    fake.onRender = (route) => !route.startsWith("/i/") && document.querySelector('[data-testid="item-modal"]')?.remove();
    const nav = runPushed({ type: "navigate", href: "/b/x" }, { router, navigationWaitMs: 300 }, "cmd_nav");
    // In the modal the person presses ArrowRight: the next item replaces the agent's push. Then ArrowLeft.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    router.push("/i/it_2");
    await vi.waitFor(() => expect(here()).toBe("/i/it_2"));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    router.push("/i/it_1");
    await vi.waitFor(() => expect(here()).toBe("/i/it_1"));
    const ack = await nav;
    // A hotkey is no proof of the person's navigation (only a link or form is: review of 97cc558, WARN 1), so the
    // command waits and reports the page. Its push is still known to be gone.
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", push: "dropped" } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).not.toHaveBeenCalled();
    // Nothing is pending, so a close shows the page the item views were opened over, and closes the modal.
    expect(await run({ type: "close_modal" }, { router }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
    expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
    expect(here()).toBe("/b/board-1");
  });

  it("an open the person replaced stays gone after they go back to where it was pushed", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 60, onLand: (dest) => dest.startsWith("/i/") && mountItem(dest.slice(3)) });
    const open = runPushed({ type: "open_item", id: "it_2" }, { router, navigationWaitMs: 300 }, "cmd_open");
    // The person opens another item, then presses Escape, which goes back.
    clickControl("a", "/i/it_5");
    router.push("/i/it_5");
    await vi.waitFor(() => expect(document.querySelector('[data-item-id="it_5"]')).not.toBeNull());
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    window.history.back();
    await vi.waitFor(() => expect(here()).toBe("/b/board-1"));
    document.querySelector('[data-testid="item-modal"]')?.remove();
    const ack = await open;
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded", push: "dropped" } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("pending");
    expect(router.restores).not.toHaveBeenCalled();
  });

  it("a kept push stays gone when another address was shown only between two checks", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({
      delayMs: 300,
      onLand: (dest) => {
        // workspace-context reports every history change with this event.
        window.dispatchEvent(new Event("stash:location-change"));
        // The person's next navigation, back to the board, commits straight after.
        if (dest === "/b/person") nextGo("/b/board-1");
      },
    });
    const open = runPushed({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 100 }, "cmd_open");
    otherNavigationRequest();
    expect(await open).toMatchObject({ ok: false, result: { reason: "item_not_open", mayStillLand: true } });
    // The person's link replaces the kept open.
    router.push("/b/person");
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledTimes(2));
    await sleep(350);
    expect(here()).toBe("/b/board-1");
    const close = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("pending");
    expect(router.restores).not.toHaveBeenCalled();
  });

  it.each([
    ["navigate", "/search?q=cold", { type: "navigate", href: "/search?q=warm" }],
    ["apply_filters", "/search?q=cold", { type: "apply_filters", query: { q: "warm" } }],
    ["navigate", "/b/board-1", { type: "navigate", href: "/search?q=warm" }],
  ] as const)("a failed %s from %s to /search?q=warm is discarded, so it cannot land after the negative ack", async (_, start, command) => {
    ackOk();
    nextAt(start);
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    const ack = await run(command, { router, navigationWaitMs: 100 });
    expect(ack).toMatchObject({ ok: false });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe(start);
  });

  it.each([
    ["navigate", { type: "navigate", href: "/search?q=warm" }],
    ["apply_filters", { type: "apply_filters", query: { q: "warm" } }],
  ] as const)("a failed query-only %s leaves the person's own search alone, and says it may still land", async (_, command) => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    const pending = runPushed(command, { router, navigationWaitMs: 100 });
    router.push("/search?q=mine");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(400);
    expect(here()).toBe("/search?q=mine");
  });

  it.each(["modal", "page"] as const)(
    "a failed navigate that only changes an item route's query is discarded with the item's %s already shown",
    async (shownAs) => {
      ackOk();
      nextAt("/i/it_1?q=cold");
      mountItem("it_1", shownAs);
      const router = nextLikeRouter({ delayMs: 350, onLand: () => mountItem("it_1") });
      const ack = await run({ type: "navigate", href: "/i/it_1?q=warm" }, { router, navigationWaitMs: 100 });
      expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
      expect(ack.result).not.toHaveProperty("mayStillLand");
      expect(router.restores).toHaveBeenCalledTimes(1);
      await sleep(400);
      expect(here()).toBe("/i/it_1?q=cold");
    },
  );

  it("a failed navigate that only changes the shown item modal's query leaves the person's own navigation alone", async () => {
    ackOk();
    nextAt("/i/it_1?q=cold");
    mountItem("it_1");
    const router = nextLikeRouter({ delayMs: 350, onLand: (dest) => mountItem(dest.slice(3).split("?")[0]!) });
    const pending = runPushed({ type: "navigate", href: "/i/it_1?q=warm" }, { router, navigationWaitMs: 100 });
    // The person presses the modal's "next" button.
    clickControl("button");
    router.push("/i/it_2?q=cold");
    expect(await pending).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(400);
    expect(here()).toBe("/i/it_2?q=cold");
  });

  it.each([
    ["/search?q=cold&kind=image", "/search?q=cold"],
    ["/b/board-1?colors=ff0000", "/b/board-1"],
    ["/i/it_1?q=cold", "/i/it_1"],
  ] as const)("navigate from %s to %s does not take the unchanged page, which only includes the query, as arrival", async (start, href) => {
    ackOk();
    nextAt(start);
    if (start.startsWith("/i/")) mountItem("it_1");
    const router = nextLikeRouter({ delayMs: 350, onLand: (dest) => dest.startsWith("/i/") && mountItem("it_1") });
    const ack = await run({ type: "navigate", href }, { router, navigationWaitMs: 100 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", actual: start } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe(start);
  });

  it("navigate that drops a query parameter is acknowledged once the requested address lands", async () => {
    ackOk();
    nextAt("/search?q=cold&kind=image");
    const router = nextLikeRouter({ delayMs: 150 });
    const ack = await run({ type: "navigate", href: "/search?q=cold" }, { router, navigationWaitMs: 400 });
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/search?q=cold", location: "/search?q=cold" } });
    expect(router.restores).not.toHaveBeenCalled();
  });

  it("a query-only push the person's own search replaced stays gone when they search the first query again", async () => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const field = document.createElement("input");
    document.body.appendChild(field);
    const router = nextLikeRouter({ delayMs: 60, onLand: mountSearchPage });
    const nav = runPushed({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 300 });
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    router.push("/search?q=mine");
    await vi.waitFor(() => expect(here()).toBe("/search?q=mine"));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    router.push("/search?q=cold");
    await vi.waitFor(() => expect(here()).toBe("/search?q=cold"));
    const ack = await nav;
    expect(ack).toMatchObject({ ok: false });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(100);
    expect(here()).toBe("/search?q=cold");
  });

  const keydownOnBody = (key: string, mods: KeyboardEventInit = {}) => () =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...mods }));
  /** A plain button that copies and starts no navigation. */
  const copyImageButton = () => clickControl("button", undefined, "Copy image");

  it.each([
    ["navigate", "bare Shift", keydownOnBody("Shift", { shiftKey: true })],
    ["navigate", "bare Control", keydownOnBody("Control", { ctrlKey: true })],
    ["navigate", "Tab", keydownOnBody("Tab")],
    ["apply_filters", "bare Shift", keydownOnBody("Shift", { shiftKey: true })],
    ["apply_filters", "bare Control", keydownOnBody("Control", { ctrlKey: true })],
    ["apply_filters", "Tab", keydownOnBody("Tab")],
  ] as const)("a failed query-only %s is still discarded after %s, which starts no navigation", async (type, _, input) => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    const command: ClientCommand = type === "navigate" ? { type, href: "/search?q=warm" } : { type, query: { q: "warm" } };
    const pending = runPushed(command, { router, navigationWaitMs: 100 });
    input();
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: type === "navigate" ? "navigation_mismatch" : "filters_mismatch", actual: "/search?q=cold" } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe("/search?q=cold");
  });

  // Until 9a43c3d a press that starts no navigation left the push to be discarded. A press of the person's may start a
  // navigation the bridge cannot see (a hotkey to a cached page sends no request), so the push is now kept for Next.
  it.each(["navigate", "apply_filters"] as const)("a failed query-only %s is kept, not discarded, after a click on a Copy image button", async (type) => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    const command: ClientCommand = type === "navigate" ? { type, href: "/search?q=warm" } : { type, query: { q: "warm" } };
    const pending = runPushed(command, { router, navigationWaitMs: 100 });
    copyImageButton();
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: type === "navigate" ? "navigation_mismatch" : "filters_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["a link prefetch", () => nextRequest("/b/person", { headers: { "next-router-prefetch": "1", "next-router-segment-prefetch": "/_tree" }, priority: "low" })],
    ["a full prefetch, sent at low priority", () => nextRequest("/b/person", { priority: "low" })],
    ["a server action", () => nextRequest("/b/person", { method: "POST", headers: { "next-action": "abc" } })],
    ["an HMR refresh", () => nextRequest("/b/person", { headers: { "next-hmr-refresh": "1" } })],
    ["the app refreshing the page it shows", () => nextNavigationRequest("/search?q=cold")],
    ["Next's connectivity check", () => nextRequest("/search?q=cold", { method: "HEAD" })],
    ["a HEAD request for another page", () => nextRequest("/b/person", { method: "HEAD" })],
    ["a plain request for the page", () => void Promise.resolve(fetch("/b/person")).catch(() => undefined)],
    ["a request with the same headers to another site", () => nextRequest("https://elsewhere.example/b/person")],
  ])("%s is no navigation: a failed push is still discarded", async (_, request) => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    const pending = runPushed({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 100 });
    request();
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe("/search?q=cold");
  });

  it.each([
    ["a link to a board", "/b/person", () => clickControl("a", "/b/person")],
    ["the boards hotkey", "/boards", keydownOnBody("b")],
    ["Shift+click on a link", "/b/person", () => {
      keydownOnBody("Shift", { shiftKey: true })();
      clickControl("a", "/b/person");
    }],
    ["an arrow key that changes the Kind select", "/search?q=cold&kind=image", () => {
      const select = document.createElement("select");
      select.innerHTML = '<option value="">Any</option><option value="image">Image</option>';
      document.body.appendChild(select);
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      select.value = "image";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }],
  ] as const)("%s during a failed query-only push is the person's navigation: it is left alone and lands", async (_, dest, input) => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    const pending = runPushed({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 100 });
    input();
    router.push(dest);
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(400);
    expect(here()).toBe(dest);
  });

  it("a navigation the person started with a click before the push, once a request returns, is left alone", async () => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 350, onLand: mountSearchPage });
    // The person presses Create canvas: the app creates it, and only then navigates to it, here once the command has pushed.
    clickControl("button", undefined, "Create canvas");
    let requestReturns!: () => void;
    const created = new Promise<void>((resolve) => (requestReturns = resolve)).then(() => router.push("/canvas/new-canvas"));
    await sleep(10);
    const pending = runPushed({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 100 });
    requestReturns();
    await created;
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(400);
    expect(here()).toBe("/canvas/new-canvas");
  });

  it("a command's own request is its own even once a newer command has pushed: the newer push is still discarded", async () => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    // Next sends each push's request a moment later: here, after both commands have pushed.
    const router = nextLikeRouter({ delayMs: 350, requestDelayMs: 15, onLand: mountSearchPage });
    const first = run({ type: "navigate", href: "/search?q=first" }, { router, navigationWaitMs: 100 }, "cmd_first");
    const second = run({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 100 }, "cmd_second");
    expect(await first).toMatchObject({ ok: false, result: { reason: "superseded" } });
    const ack = await second;
    expect(router.push.mock.calls.map((c) => c[0])).toEqual(["/search?q=first", "/search?q=warm"]);
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch" } });
    expect(ack.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe("/search?q=cold");
  });

  // Until 9a43c3d the push was discarded here. A press may start a navigation the bridge cannot see, so the bridge never
  // cancels after one: the failed push is kept, says it may still land, and Next decides.
  it("after a click on a heading, a failed push is kept for Next, not discarded", async () => {
    ackOk();
    nextAt("/search?q=cold");
    mountSearchPage();
    const router = nextLikeRouter({ delayMs: 300, onLand: mountSearchPage });
    const nav = runPushed({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 100 });
    clickControl("h1");
    const ack = await nav;
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", mayStillLand: true } });
    expect(router.restores).not.toHaveBeenCalled();
    await sleep(350);
    expect(here()).toBe("/search?q=warm");
  });

  // Until 9a43c3d a close discarded the pending open after a click, and an expired open was discarded. A press may start
  // a navigation the bridge cannot see, so neither is touched now: the close fails, and the open is left to Next.
  it("after a click on the page, a close leaves a pending open alone, and an expired open is not discarded", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 220, onLand: (dest) => dest.startsWith("/i/") && mountItem(dest.slice(3)) });
    const open = runPushed({ type: "open_item", id: "it_2" }, { router }, "cmd_open");
    clickControl("h1");
    expect(await run({ type: "close_modal" }, { router }, "cmd_close")).toMatchObject({
      ok: false,
      result: { reason: "modal_still_open", closed: false, pending: "/i/it_2", mayStillLand: true },
    });
    // Never ok: the open's page came after the person's click.
    expect(await open).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(here()).toBe("/i/it_2");

    const expiring = runPushed({ type: "open_item", id: "it_3" }, { router, origin: meta({ expiresAt: Date.now() + 80 }) }, "cmd_expiring");
    clickControl("h1");
    const ack = await expiring;
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired", mayStillLand: true } });
    await sleep(300);
    expect(router.restores).not.toHaveBeenCalled();
    expect(here()).toBe("/i/it_3");
  });


  it("compares a repeated key's values in order, and waits for that order to land", async () => {
    ackOk();
    nextAt("/search?q=Synthetic&q=Warm");
    const router = nextLikeRouter({ delayMs: 150 });
    const ack = await run({ type: "navigate", href: "/search?q=Warm&q=Synthetic" }, { router, navigationWaitMs: 400 });
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/search?q=Warm&q=Synthetic", location: "/search?q=Warm&q=Synthetic" } });
  });

  it("a navigate that only reorders a repeated key's values and never lands fails and is discarded", async () => {
    ackOk();
    nextAt("/search?q=Synthetic&q=Warm");
    const router = nextLikeRouter({ delayMs: 350 });
    const ack = await run({ type: "navigate", href: "/search?q=Warm&q=Synthetic" }, { router, navigationWaitMs: 100 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", actual: "/search?q=Synthetic&q=Warm" } });
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe("/search?q=Synthetic&q=Warm");
  });

  it("navigating to a missing item's address from its not-found page is confirmed by the address", async () => {
    ackOk();
    nextAt("/i/gone");
    const ack = await run({ type: "navigate", href: "/i/gone" }, { router: routerTo(), navigationWaitMs: 200 });
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/i/gone" } });
  });

  it("navigating to an item's address from that item's full page waits for the modal it shows", async () => {
    ackOk();
    nextAt("/i/it_9");
    mountItem("it_9", "page");
    const router = nextLikeRouter({ delayMs: 200, onLand: () => mountItem("it_9") });
    const ack = await run({ type: "navigate", href: "/i/it_9" }, { router, navigationWaitMs: 1000 });
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/i/it_9" } });
    expect(document.querySelector('[data-testid="item-modal"] [data-item-id="it_9"]')).not.toBeNull();
  });

  it("on a full item page, a close discards a pending open of that same item", async () => {
    ackOk();
    nextAt("/i/it_9");
    mountItem("it_9", "page");
    const router = nextLikeRouter({ delayMs: 80, onLand: () => mountItem("it_9") });
    const open = run({ type: "open_item", id: "it_9" }, { router, navigationWaitMs: 1000 }, "cmd_open");
    const close = run({ type: "close_modal" }, { router, navigationWaitMs: 1000 }, "cmd_close");
    const [opened, closed] = await Promise.all([open, close]);
    expect(router.restores).toHaveBeenCalledWith(null, "", "/i/it_9");
    expect(opened).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(closed).toMatchObject({ ok: true, result: { closed: false, discarded: "/i/it_9" } });
    await sleep(150);
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    expect(document.querySelector('[data-testid="item-page"][data-item-id="it_9"]')).not.toBeNull();
  });

  it("a failed open leaves nothing pending, so a later close with nothing open does nothing", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = routerTo({ land: () => null });
    expect(await run({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 60 })).toMatchObject({
      ok: false,
      result: { reason: "item_not_open" },
    });
    const restores = vi.spyOn(window.history, "replaceState");
    const close = await run({ type: "close_modal" }, { router });
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(close.result).not.toHaveProperty("discarded");
    expect(restores).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it("a full item page shown on request discards an older pending navigation, which then cannot take it away", async () => {
    const f = ackOk();
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    const router = nextLikeRouter({ delayMs: 80, onLand: mountSearchPage });
    const nav = run({ type: "navigate", href: "/search?q=warm" }, { router, navigationWaitMs: 1000 }, "cmd_nav");
    const page = run({ type: "open_item", id: "it_1", modal: false }, { router }, "cmd_page");
    const [navigated, shown] = await Promise.all([nav, page]);
    expect(router.restores).toHaveBeenCalledWith(null, "", "/i/it_1");
    expect(navigated).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(shown).toMatchObject({ ok: true, result: { id: "it_1", presentation: "page", href: "/i/it_1", discarded: "/search?q=warm" } });
    await sleep(150);
    expect(here()).toBe("/i/it_1");
    expect(postedAcks(f).map((a) => [a.commandId, a.ok])).toEqual(
      expect.arrayContaining([
        ["cmd_nav", false],
        ["cmd_page", true],
      ]),
    );
  });

  it("a close with nothing to close does not supersede a navigation that has already landed", async () => {
    ackOk();
    slowFrames(20);
    const nav = run({ type: "navigate", href: "/b/board-1" }, { router: routerTo(), getRevision: () => 1 }, "cmd_nav");
    await vi.waitFor(() => expect(here()).toBe("/b/board-1"));
    const close = await run({ type: "close_modal" }, { router: routerTo() }, "cmd_close");
    expect(close).toMatchObject({ ok: true, result: { closed: false } });
    expect(await nav).toMatchObject({ ok: true, result: { navigated: "/b/board-1" } });
  });

  /**
   * From the Warm search, the item opened over it. A close goes back with the Navigation API: the traversal reaches Warm
   * `backDelayMs` later (39 ms in the browser), and Next drops a pending push then. `traverseTo` records the closes' backs.
   */
  async function itemOpenedFromWarmSearch(backDelayMs = 39) {
    ackOk();
    const api = fakeNavigationApi(backDelayMs);
    nextAt("/b/board-1");
    nextGo("/search?q=Warm");
    mountSearchPage();
    const router = nextLikeRouter({
      delayMs: 60,
      onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : mountSearchPage()),
      onTraverse: () => {
        if (!here().startsWith("/i/")) document.querySelector('[data-testid="item-modal"]')?.remove();
      },
    });
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    return Object.assign(router, { traverseTo: api.traverseTo });
  }

  it("a navigate delivered right after a close waits for the close's back, so the back cannot drop it", async () => {
    const router = await itemOpenedFromWarmSearch();
    const close = run({ type: "close_modal" }, { router }, "cmd_close");
    const nav = run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav");
    expect(await close).toMatchObject({ ok: true, result: { closed: true } });
    expect(await nav).toMatchObject({ ok: true, result: { navigated: "/search?q=Last", location: "/search?q=Last" } });
    expect(router.traverseTo).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
    await sleep(100);
    expect(here()).toBe("/search?q=Last");
  });

  it("two closes in a row go back once: the second finds the item closed", async () => {
    const router = await itemOpenedFromWarmSearch();
    const first = run({ type: "close_modal" }, { router }, "cmd_close_1");
    const second = run({ type: "close_modal" }, { router }, "cmd_close_2");
    expect(await first).toMatchObject({ ok: true, result: { closed: true } });
    expect(await second).toMatchObject({ ok: true, result: { closed: false } });
    expect(router.traverseTo).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
    await sleep(100);
    expect(here()).toBe("/search?q=Warm");
  });

  it("filters and an open delivered right after a close also wait for its back", async () => {
    const router = await itemOpenedFromWarmSearch();
    const close = run({ type: "close_modal" }, { router }, "cmd_close");
    const filters = run({ type: "apply_filters", query: { q: "Last" } }, { router }, "cmd_filters");
    expect(await close).toMatchObject({ ok: true, result: { closed: true } });
    expect(await filters).toMatchObject({ ok: true });
    expect(here()).toBe("/search?q=Last");
    const reclose = run({ type: "close_modal" }, { router }, "cmd_close_none");
    const open = run({ type: "open_item", id: "it_2" }, { router }, "cmd_open_2");
    expect(await reclose).toMatchObject({ ok: true, result: { closed: false } });
    expect(await open).toMatchObject({ ok: true, result: { id: "it_2", presentation: "modal" } });
    expect(router.traverseTo).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
  });

  it("a back that commits only after 2,150 ms still holds a navigate delivered after the close, which then lands", async () => {
    const router = await itemOpenedFromWarmSearch(2150);
    const close = run({ type: "close_modal" }, { router, navigationWaitMs: 8000 }, "cmd_close");
    const nav = run({ type: "navigate", href: "/search?q=Last" }, { router, navigationWaitMs: 8000 }, "cmd_nav");
    expect(await close).toMatchObject({ ok: true, result: { closed: true } });
    expect(await nav).toMatchObject({ ok: true, result: { navigated: "/search?q=Last", location: "/search?q=Last" } });
    expect(router.traverseTo).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
    await sleep(100);
    expect(here()).toBe("/search?q=Last");
  });

  it("two closes under a 2,150 ms back still go back once", async () => {
    const router = await itemOpenedFromWarmSearch(2150);
    const first = run({ type: "close_modal" }, { router, navigationWaitMs: 8000 }, "cmd_close_1");
    const second = run({ type: "close_modal" }, { router, navigationWaitMs: 8000 }, "cmd_close_2");
    expect(await first).toMatchObject({ ok: true, result: { closed: true } });
    expect(await second).toMatchObject({ ok: true, result: { closed: false } });
    expect(router.traverseTo).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
    await sleep(100);
    expect(here()).toBe("/search?q=Warm");
  });

  it("while a close's back has not happened, a command that would navigate or close is refused within its own wait and pushes nothing", async () => {
    const router = await itemOpenedFromWarmSearch(700);
    const close = run({ type: "close_modal" }, { router, navigationWaitMs: 300 }, "cmd_close");
    const waiting = [
      run({ type: "navigate", href: "/search?q=Last" }, { router, navigationWaitMs: 300 }, "cmd_nav"),
      run({ type: "apply_filters", query: { q: "Last" } }, { router, navigationWaitMs: 300 }, "cmd_filters"),
      run({ type: "open_item", id: "it_2" }, { router, navigationWaitMs: 300 }, "cmd_open_2"),
      run({ type: "close_modal" }, { router, navigationWaitMs: 300 }, "cmd_close_2"),
    ];
    expect(await close).toMatchObject({ ok: false, result: { reason: "modal_still_open", backPending: true } });
    for (const refused of await Promise.all(waiting)) {
      expect(refused).toMatchObject({ ok: false, result: { reason: "unavailable", backPending: true } });
    }
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.traverseTo).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();
    await sleep(500);
    expect(here()).toBe("/search?q=Warm");
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    // Once the back has happened, commands run again.
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav_after")).toMatchObject({ ok: true });
  });

  it("a close, a navigate and filters delivered together: the filters, received last, win", async () => {
    const router = await itemOpenedFromWarmSearch();
    const close = run({ type: "close_modal" }, { router }, "cmd_close");
    const nav = run({ type: "navigate", href: "/search?q=Older" }, { router }, "cmd_nav");
    const filters = run({ type: "apply_filters", query: { q: "Newest" } }, { router }, "cmd_filters");
    expect(await close).toMatchObject({ ok: true, result: { closed: true } });
    expect(await nav).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(await filters).toMatchObject({ ok: true, result: { query: { q: "Newest" } } });
    await sleep(100);
    expect(here()).toBe("/search?q=Newest");
  });

  it("filters delivered right after a close are planned on the page the close goes back to, keeping its board", async () => {
    ackOk();
    const api = fakeNavigationApi(39);
    nextAt("/b/board-1");
    const router = nextLikeRouter({
      delayMs: 60,
      onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : mountSearchPage()),
      onTraverse: () => {
        if (!here().startsWith("/i/")) document.querySelector('[data-testid="item-modal"]')?.remove();
      },
    });
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    const close = run({ type: "close_modal" }, { router }, "cmd_close");
    const filters = run({ type: "apply_filters", query: { q: "Warm" } }, { router }, "cmd_filters");
    expect(await close).toMatchObject({ ok: true, result: { closed: true } });
    expect(api.traverseTo).toHaveBeenCalledTimes(1);
    expect(await filters).toMatchObject({ ok: true, result: { query: { board: "board-1", q: "Warm" } } });
    expect(new URLSearchParams(window.location.search).get("board")).toBe("board-1");
  });

  it("a navigate waiting for a close's back does not run if Follow is turned off meanwhile", async () => {
    const router = await itemOpenedFromWarmSearch();
    const close = run({ type: "close_modal" }, { router }, "cmd_close");
    const nav = run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav");
    setFollowAgent(false);
    expect(await close).toMatchObject({ ok: true, result: { closed: true } });
    expect(await nav).toMatchObject({ ok: true, result: { skipped: true, reason: "follow_off" } });
    expect(router.push).toHaveBeenCalledTimes(1);
    await sleep(100);
    expect(here()).toBe("/search?q=Warm");
  });

  it.each(["the Navigation API", "no Navigation API"])("a close after an open that has landed closes it (%s)", async (mode) => {
    ackOk();
    const api = mode === "the Navigation API" ? fakeNavigationApi(10) : null;
    const router = routerTo({ onLand: (dest) => dest.startsWith("/i/") && mountItem("it_1") });
    // Next unmounts the item view when it renders a page that is not an item's.
    fake.onRender = (route) => !route.startsWith("/i/") && document.querySelector('[data-testid="item-modal"]')?.remove();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    expect(await run({ type: "close_modal" }, { router }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
    if (api) expect(api.traverseTo).toHaveBeenCalledTimes(1);
    else expect(router.replace).toHaveBeenCalledWith("/", { scroll: false });
    expect(router.back).not.toHaveBeenCalled();
    expect(here()).toBe("/");
  });
});

/**
 * The parts of the Navigation API the bridge uses, over jsdom's history (which has none): entries by key, the current
 * one, currententrychange, and traverseTo, which goes to its entry `delayMs` later and commits when it reaches it. As
 * in the browser, the current entry changes (currententrychange fires, and a traversal there commits) before any
 * popstate listener of the page's runs, so a traversal commits even when the page stops its popstate. Installed before
 * the test's own entries; the entry it starts on is k0. history.back, forward and go move between entries; any other
 * popstate is a fragment link followed, which adds one.
 */
function fakeNavigationApi(delayMs: number) {
  type Entry = { key: string; index: number; url: string | null; sameDocument: boolean };
  let keys = 0;
  const entries: Entry[] = [{ key: `k${keys++}`, index: 0, url: window.location.href, sameDocument: true }];
  let current = 0;
  // Replaces change the current entry's address; read it from the tab, as the browser does.
  const fresh = () => {
    entries[current] = { ...entries[current]!, url: window.location.href };
  };
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  const push = window.history.pushState.bind(window.history);
  vi.spyOn(window.history, "pushState").mockImplementation((data, unused, url) => {
    fresh();
    push(data, unused, url);
    entries.splice(current + 1);
    entries.push({ key: `k${keys++}`, index: current + 1, url: window.location.href, sameDocument: true });
    current += 1;
    changed();
  });
  // The traversals the page starts itself, so their popstates are not taken for fragment links.
  let moving: number | null = null;
  // The traversal traverseTo started, which commits once it reaches its entry.
  let arriving: { index: number; commit: () => void } | null = null;
  const go = window.history.go.bind(window.history);
  vi.spyOn(window.history, "go").mockImplementation((delta?: number) => {
    moving = Math.max(0, Math.min(entries.length - 1, current + (delta ?? 0)));
    go(delta);
  });
  vi.spyOn(window.history, "back").mockImplementation(() => window.history.go(-1));
  vi.spyOn(window.history, "forward").mockImplementation(() => window.history.go(1));
  fake.beforePopstate = () => {
    if (moving === null) {
      // Not a traversal: a fragment link followed, which adds an entry after the current one.
      entries.splice(current + 1);
      entries.push({ key: `k${keys++}`, index: current + 1, url: window.location.href, sameDocument: true });
      current += 1;
    } else {
      current = moving;
      moving = null;
      fresh();
    }
    changed();
    if (arriving !== null && arriving.index === current) {
      const reached = arriving;
      arriving = null;
      reached.commit();
    }
  };
  cleanups.push(() => (fake.beforePopstate = null));
  const traverseTo = vi.fn((key: string) => {
    let commit!: () => void;
    let fail!: (err: unknown) => void;
    const committed = new Promise<void>((resolve, reject) => {
      commit = resolve;
      fail = reject;
    });
    setTimeout(() => {
      fresh();
      const target = entries.find((e) => e.key === key);
      if (!target) return fail(new DOMException("The entry is gone.", "InvalidStateError"));
      arriving = { index: target.index, commit };
      window.history.go(target.index - current);
    }, delayMs);
    return { committed, finished: committed };
  });
  const api = {
    get currentEntry() {
      fresh();
      return entries[current] ?? null;
    },
    entries: () => {
      fresh();
      return entries.slice();
    },
    traverseTo,
    addEventListener: (type: string, listener: () => void) => type === "currententrychange" && listeners.add(listener),
    removeEventListener: (type: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal("navigation", api);
  return api;
}

describe("a close's back is matched to the history entry it goes to", () => {
  const removeModal = () => document.querySelector('[data-testid="item-modal"]')?.remove();

  it("a stopped run's navigation is discarded at Stop even when it was pushed in the same millisecond as a close's back", async () => {
    ackOk();
    fakeNavigationApi(100);
    nextAt("/b/board-1");
    nextGo("/i/it_1");
    mountItem("it_1");
    // The clock stands still from the back's popstate until the next push, as when both fall in one millisecond.
    const realNow = Date.now.bind(Date);
    let frozenAt: number | null = null;
    vi.spyOn(Date, "now").mockImplementation(() => frozenAt ?? realNow());
    const onPop = () => (frozenAt = realNow());
    window.addEventListener("popstate", onPop, { capture: true });
    cleanups.push(() => window.removeEventListener("popstate", onPop, { capture: true }));
    const next = nextLikeRouter({ delayMs: 300, onTraverse: () => !here().startsWith("/i/") && removeModal() });
    const router = {
      push: vi.fn((href: string) => {
        frozenAt = null;
        next.push(href);
      }),
      back: vi.fn(),
    };
    // The person stops the close while its back is pending, then a new run navigates to a slow route.
    const stopClose = new AbortController();
    const close = run({ type: "close_modal" }, { router, origin: meta({ signal: stopClose.signal }) }, "cmd_close");
    await sleep(20);
    stopClose.abort();
    expect(await close).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    const stopNav = new AbortController();
    const nav = run({ type: "navigate", href: "/b/slow" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stopNav.signal }) }, "cmd_slow");
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/b/slow"));
    // The person stops that run too, before the route answers.
    stopNav.abort();
    expect(await nav).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    expect(next.restores).toHaveBeenCalledTimes(1);
    await sleep(400);
    expect(here()).toBe("/b/board-1");
  });

  it.each(["no Navigation API", "the Navigation API"])(
    "a fragment change while a close's 2,150 ms back is pending is not taken for it, and the back never undoes a later navigation (%s)",
    async (mode) => {
      ackOk();
      nextAt("/b/board-1");
      const api = mode === "the Navigation API" ? fakeNavigationApi(2150) : null;
      // Like Next, a traversal shows the route of the entry it reaches: an item route shows the item view again.
      const router = nextLikeRouter({
        delayMs: 60,
        backDelayMs: 2150,
        onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()),
        onTraverse: () => (here().startsWith("/i/") ? mountItem(window.location.pathname.slice(3)) : removeModal()),
      });
      expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
      const closeAt = Date.now();
      const close = run({ type: "close_modal" }, { router, navigationWaitMs: 8000, origin: stoppedAtEnd() }, "cmd_close");
      await sleep(30);
      // The person follows a link to a fragment of the item view: a new entry, and a popstate without state.
      // jsdom fires the hashchange's popstate a task later (real browsers fire it synchronously before the next command).
      window.location.hash = "manual";
      await vi.waitFor(() => expect(window.location.hash).toBe("#manual"));
      await sleep(10);
      const nav = run({ type: "navigate", href: "/slow" }, { router, navigationWaitMs: 8000, origin: stoppedAtEnd() }, "cmd_nav");
      const closed = await close;
      expect(await nav).toMatchObject({ ok: true, result: { navigated: "/slow", location: "/slow" } });
      if (api) {
        // Gone to the board's entry by its key, past the fragment's: the item view closed.
        expect(api.traverseTo).toHaveBeenCalledWith("k0");
        expect(router.back).not.toHaveBeenCalled();
        expect(closed).toMatchObject({ ok: true, result: { closed: true } });
      } else {
        // Without the API there is no back: the close shows the board the item view was opened over, with a replace,
        // and the navigate received after it takes its place before Next commits it (the newest request wins).
        expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
        expect(router.back).not.toHaveBeenCalled();
        expect(closed).toMatchObject({ ok: false, result: { reason: "superseded" } });
      }
      // Past the time the back comes, whatever happened first.
      await sleep(Math.max(300, closeAt + 2600 - Date.now()));
      expect(here()).toBe("/slow");
      expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    },
    10_000,
  );

  it("a back that comes only after 61 s still holds every command until then, so it never reverses one acknowledged meanwhile", async () => {
    vi.useFakeTimers();
    try {
      ackOk();
      fakeNavigationApi(61_000);
      nextAt("/b/board-1");
      const router = nextLikeRouter({
        delayMs: 60,
        onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()),
        onTraverse: () => !here().startsWith("/i/") && removeModal(),
      });
      const open = run({ type: "open_item", id: "it_1" }, { router }, "cmd_open");
      await vi.advanceTimersByTimeAsync(300);
      expect(await open).toMatchObject({ ok: true });
      const close = run({ type: "close_modal" }, { router }, "cmd_close");
      await vi.advanceTimersByTimeAsync(600);
      expect(await close).toMatchObject({ ok: false, result: { reason: "modal_still_open", backPending: true } });
      await vi.advanceTimersByTimeAsync(59_900);
      // 60.8 s after the close: its back has still not happened.
      const nav = run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav");
      await vi.advanceTimersByTimeAsync(600);
      expect(await nav).toMatchObject({ ok: false, result: { reason: "unavailable", backPending: true } });
      expect(router.push).toHaveBeenCalledTimes(1);
      // The back comes at 61.3 s and closes the item view; then commands run again.
      await vi.advanceTimersByTimeAsync(1500);
      expect(here()).toBe("/b/board-1");
      expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
      const after = run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav_after");
      await vi.advanceTimersByTimeAsync(300);
      expect(await after).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second close, after the first was stopped, waits for the item view to unmount and does not go back past the board", async () => {
    ackOk();
    const api = fakeNavigationApi(39);
    nextAt("/earlier");
    nextGo("/b/board-1");
    // The item view takes 150 ms to unmount after the back.
    const router = nextLikeRouter({
      delayMs: 60,
      onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()),
      onTraverse: () => !here().startsWith("/i/") && later(removeModal, 150),
    });
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    const stop = new AbortController();
    const first = run({ type: "close_modal" }, { router, origin: meta({ signal: stop.signal }) }, "cmd_close_1");
    await sleep(10);
    stop.abort();
    expect(await first).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    const second = run({ type: "close_modal" }, { router }, "cmd_close_2");
    expect(await second).toMatchObject({ ok: true, result: { closed: false } });
    expect(api.traverseTo).toHaveBeenCalledTimes(1);
    await sleep(300);
    expect(here()).toBe("/b/board-1");
  });

  it("a fragment link followed while a navigation loads is not a competing navigation: Stop still discards the push", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 650, backDelayMs: 39 });
    const stop = new AbortController();
    const nav = run({ type: "navigate", href: "/slow" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_slow");
    await sleep(70);
    // The person follows a link to a fragment of the board: a popstate without state, which Next ignores.
    window.location.hash = "person";
    await vi.waitFor(() => expect(window.location.hash).toBe("#person"));
    await sleep(60);
    stop.abort();
    const out = await nav;
    expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    expect(out.result).not.toHaveProperty("mayStillLand");
    expect(router.restores).toHaveBeenCalledTimes(1);
    await sleep(700);
    expect(here()).toBe("/b/board-1");
    expect(window.location.hash).toBe("#person");
  });

  it("a stale item view that takes 1,400 ms to unmount never lets a later close go back again", async () => {
    ackOk();
    const api = fakeNavigationApi(39);
    nextAt("/earlier");
    nextGo("/b/board-1");
    const router = nextLikeRouter({
      delayMs: 60,
      onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()),
      onTraverse: () => !here().startsWith("/i/") && later(removeModal, 1400),
    });
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    const stop = new AbortController();
    const first = run({ type: "close_modal" }, { router, origin: meta({ signal: stop.signal }) }, "cmd_close_1");
    await sleep(10);
    stop.abort();
    expect(await first).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    // One close with a short wait fails while the view is going away; one with a long wait finds it gone.
    // Both stop when the test ends, so one still waiting cannot act in the next test.
    const short = run({ type: "close_modal" }, { router, navigationWaitMs: 400, origin: stoppedAtEnd() }, "cmd_close_2");
    const long = run({ type: "close_modal" }, { router, navigationWaitMs: 3000, origin: stoppedAtEnd() }, "cmd_close_3");
    expect(await short).toMatchObject({ ok: false, result: { reason: "modal_still_open", unmounting: true } });
    expect(await long).toMatchObject({ ok: true, result: { closed: false } });
    expect(api.traverseTo).toHaveBeenCalledTimes(1);
    await sleep(100);
    expect(here()).toBe("/b/board-1");
  }, 10_000);

  it.each(["opened over the board", "loaded at the item's address"])(
    "without the Navigation API, a close never goes back once fragment links have been followed: it could not see that back happen (%s)",
    async (how) => {
      ackOk();
      nextAt(how === "opened over the board" ? "/b/board-1" : "/i/it_1");
      const router = nextLikeRouter({
        delayMs: 60,
        backDelayMs: 39,
        onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()),
        onTraverse: () => (here().startsWith("/i/") ? mountItem(window.location.pathname.slice(3)) : removeModal()),
      });
      if (how === "opened over the board") expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
      else mountItem("it_1");
      window.location.hash = "one";
      window.location.hash = "two";
      // jsdom fires a fragment link's popstate a task later; a browser fires it at once.
      await sleep(10);
      // One entry back is #one, an entry a fragment link made on the same item: its popstate would look like a link
      // followed, so the close never goes back there. It shows the page the item view was opened over, when that is
      // known; when it is not, it changes nothing.
      const close = await run({ type: "close_modal" }, { router }, "cmd_close");
      expect(router.back).not.toHaveBeenCalled();
      if (how === "opened over the board") {
        expect(close).toMatchObject({ ok: true, result: { closed: true } });
        expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
        expect(here()).toBe("/b/board-1");
      } else {
        expect(close).toMatchObject({ ok: false, result: { reason: "modal_still_open", backUnverifiable: true, actual: "/i/it_1" } });
        expect(router.replace).not.toHaveBeenCalled();
        expect(window.location.hash).toBe("#two");
        expect(router.restores).not.toHaveBeenCalled();
      }
      // Nothing is owned, so commands run.
      expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
      expect(await run({ type: "close_modal" }, { router }, "cmd_close_2")).toMatchObject({ ok: true, result: { closed: false } });
      expect(router.back).not.toHaveBeenCalled();
    },
  );

  it.each(["router.replace() without the Navigation API", "the Navigation API"])(
    "a back or replace that throws owns nothing: the close fails and later commands run (%s)",
    async (mode) => {
      ackOk();
      nextAt("/b/board-1");
      const api = mode === "the Navigation API" ? fakeNavigationApi(39) : null;
      const router = nextLikeRouter({ delayMs: 60, onLand: (dest) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()) });
      router.replace.mockImplementation(() => {
        throw new Error("No router here.");
      });
      api?.traverseTo.mockImplementation(() => {
        throw new DOMException("No history here.", "InvalidStateError");
      });
      expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
      const close = await run({ type: "close_modal" }, { router }, "cmd_close");
      if (api) expect(close).toMatchObject({ ok: false, result: { reason: "modal_still_open", backNotApplied: true } });
      // The replace pushed nothing: a client_error, acknowledged, never a rejection.
      else expect(close).toMatchObject({ ok: false, delivery: "delivered", result: { reason: "client_error" }, error: "No router here." });
      expect(document.querySelector('[data-testid="item-modal"]')).not.toBeNull();
      expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
    },
  );
});

/**
 * Entries a fragment link made have no history state, and Next ignores a traversal to one: it neither shows that
 * entry's page nor drops the navigation it has pending. Real browsers fire the fragment link's popstate at once; jsdom
 * fires it a task later, so these tests wait a moment after each fragment change.
 */
describe("a traversal to an entry a fragment link made, which Next ignores", () => {
  const removeModal = () => document.querySelector('[data-testid="item-modal"]')?.remove();
  const itemShown = (id: string) => document.querySelector(`[data-testid="item-modal"] [data-item-id="${id}"]`) !== null;
  const showRoute = {
    onLand: (dest: string) => (dest.startsWith("/i/") ? mountItem(dest.slice(3)) : removeModal()),
    onTraverse: () => (here().startsWith("/i/") ? mountItem(window.location.pathname.slice(3)) : removeModal()),
  };

  it("Stop after the person goes back to a fragment entry on another route still discards the push Next has pending, and a close then shows that page", async () => {
    ackOk();
    nextAt("/b/board-1");
    window.location.hash = "anchor";
    await sleep(10);
    expect(await run({ type: "open_item", id: "it_1" }, { router: routerTo({ onLand: () => mountItem("it_1") }) }, "cmd_open")).toMatchObject({ ok: true });
    const router = nextLikeRouter({ delayMs: 650, backDelayMs: 39, onLand: (dest) => !dest.startsWith("/i/") && removeModal() });
    const stop = new AbortController();
    cleanups.push(() => stop.abort());
    const nav = run({ type: "navigate", href: "/slow" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_slow");
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/slow"));
    // The person goes back to the board's fragment entry. Next ignores it: the item view and the push both stay.
    window.history.back();
    await vi.waitFor(() => expect(here()).toBe("/b/board-1"));
    await sleep(30);
    expect(itemShown("it_1")).toBe(true);
    stop.abort();
    const out = await nav;
    expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    expect(out.result).not.toHaveProperty("mayStillLand");
    // Discarded in place: the entry the person went back to keeps its address and fragment.
    expect(router.restores).toHaveBeenCalledWith(null, "", "/b/board-1#anchor");
    await sleep(700);
    expect(here()).toBe("/b/board-1");
    expect(window.location.hash).toBe("#anchor");
    // Next still shows the item view over the board's address, which it now has committed. A close shows the board
    // there rather than going back. Stopped before the board shows (this router takes 650 ms), its replace is
    // discarded like any push, and the item view stays.
    expect(itemShown("it_1")).toBe(true);
    const stopClose = new AbortController();
    cleanups.push(() => stopClose.abort());
    const stopped = run({ type: "close_modal" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stopClose.signal }) }, "cmd_close_stopped");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledTimes(1));
    router.restores.mockClear();
    stopClose.abort();
    expect(await stopped).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    expect(router.restores).toHaveBeenCalledWith(null, "", "/b/board-1#anchor");
    await sleep(700);
    expect(itemShown("it_1")).toBe(true);
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 2000, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({
      ok: true,
      result: { closed: true },
    });
    expect(router.back).not.toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith("/b/board-1#anchor", { scroll: false });
    expect(itemShown("it_1")).toBe(false);
    expect(here()).toBe("/b/board-1");
  }, 10_000);

  it("without the Navigation API, a close after the person's own back to an item view does not go back: it shows the page that view's entry was opened over; a fragment link and a navigate after it stay", async () => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 60, backDelayMs: 1300, ...showRoute });
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open_1")).toMatchObject({ ok: true });
    expect(await run({ type: "open_item", id: "it_2" }, { router }, "cmd_open_2")).toMatchObject({ ok: true });
    // The person goes back to it_1's view, an entry Next made, which was pushed over the board.
    window.history.back();
    await vi.waitFor(() => expect(itemShown("it_1")).toBe(true));
    expect(here()).toBe("/i/it_1");
    expect(await run({ type: "close_modal" }, { router, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
    expect(router.back).not.toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
    expect(here()).toBe("/b/board-1");
    expect(itemShown("it_1")).toBe(false);
    // The person follows a link to a fragment of the board; a navigate after it lands and stays.
    window.location.hash = "person";
    await sleep(10);
    expect(await run({ type: "navigate", href: "/final" }, { router, origin: stoppedAtEnd() }, "cmd_final")).toMatchObject({ ok: true, result: { location: "/final" } });
    await sleep(1500);
    expect(here()).toBe("/final");
    expect(router.back).not.toHaveBeenCalled();
  }, 10_000);

  it.each(["location.replace", "a fragment link"])(
    "without the Navigation API, a fragment change by %s while a close is pending is never taken for anything: a navigate issued then takes the close's place, and nothing reverses it",
    async (how) => {
      ackOk();
      nextAt("/b/board-1");
      // Each navigation takes 600 ms, so the close's replace is still pending after the fragment change, even when the
      // test's timers run late.
      const router = nextLikeRouter({ delayMs: 600, backDelayMs: 1300, ...showRoute });
      expect(await run({ type: "open_item", id: "it_1" }, { router, navigationWaitMs: 2000 }, "cmd_open")).toMatchObject({ ok: true });
      const close = run({ type: "close_modal" }, { router, navigationWaitMs: 8000, origin: stoppedAtEnd() }, "cmd_close");
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false }));
      // location.replace changes the entry the item view is on, keeping the number of entries; a link adds one.
      if (how === "location.replace") window.location.replace("#person");
      else window.location.hash = "person";
      await sleep(10);
      expect(window.location.hash).toBe("#person");
      // The next navigation, issued while the close's replace to the board is still pending: no back, so nothing waits,
      // and the navigate's push takes the place of that replace.
      const nav = run({ type: "navigate", href: "/final" }, { router, navigationWaitMs: 8000, origin: stoppedAtEnd() }, "cmd_final");
      expect(await close).toMatchObject({ ok: false, result: { reason: "superseded" } });
      expect(await nav).toMatchObject({ ok: true, result: { location: "/final" } });
      expect(router.back).not.toHaveBeenCalled();
      expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
      expect(here()).toBe("/final");
      await sleep(1500);
      expect(here()).toBe("/final");
      expect(rendered()).toBe("/final");
      expect(router.back).not.toHaveBeenCalled();
    },
    10_000,
  );

  it("without the Navigation API, after the person goes back to a fragment entry with nothing before it, a close shows that page instead of going back, and owns nothing", async () => {
    ackOk();
    nextAt("/b/board-1");
    // The entry the tab is on becomes one a fragment link made: no state.
    window.location.replace("#anchor");
    await sleep(10);
    // Going back from that entry finds nothing before it: back() does nothing and fires nothing.
    const router = nextLikeRouter({ delayMs: 60, onLand: showRoute.onLand });
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    window.history.back();
    await vi.waitFor(() => expect(here()).toBe("/b/board-1"));
    await sleep(30);
    // Next ignored that entry: the item view is still shown, over the board's address.
    expect(itemShown("it_1")).toBe(true);
    // A router that cannot replace cannot show the board there: the close fails and changes nothing.
    const noReplace = { push: vi.fn(), back: vi.fn() };
    expect(await run({ type: "close_modal" }, { router: noReplace }, "cmd_close_0")).toMatchObject({
      ok: false,
      result: { reason: "modal_still_open", viewBehindAddress: true },
    });
    expect(noReplace.back).not.toHaveBeenCalled();
    expect(noReplace.push).not.toHaveBeenCalled();
    expect(await run({ type: "close_modal" }, { router, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
    expect(router.back).not.toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith("/b/board-1#anchor", { scroll: false });
    expect(here()).toBe("/b/board-1");
    expect(window.location.hash).toBe("#anchor");
    expect(itemShown("it_1")).toBe(false);
    // The person navigates, and commands run: nothing is owned.
    router.push("/manual");
    await vi.waitFor(() => expect(here()).toBe("/manual"));
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  });

  it.each(["no Navigation API", "the Navigation API"])(
    "a close whose back reaches a fragment entry, which Next ignores, shows the page there: the item view closes, and a later close finds nothing open (%s)",
    async (mode) => {
      ackOk();
      nextAt("/b/board-1");
      const api = mode === "the Navigation API" ? fakeNavigationApi(39) : null;
      window.location.hash = "anchor";
      await sleep(10);
      const router = nextLikeRouter({ delayMs: 60, backDelayMs: 39, ...showRoute });
      expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
      expect(await run({ type: "close_modal" }, { router, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
      // The fragment entry is the nearest one at another address. Without the API there is no back: the close shows the
      // page the item view was opened from, that same fragment entry's address.
      if (api) expect(api.traverseTo).toHaveBeenCalledWith("k1");
      expect(router.back).not.toHaveBeenCalled();
      expect(router.replace).toHaveBeenCalledWith("/b/board-1#anchor", { scroll: false });
      expect(here()).toBe("/b/board-1");
      expect(window.location.hash).toBe("#anchor");
      expect(itemShown("it_1")).toBe(false);
      expect(await run({ type: "close_modal" }, { router }, "cmd_close_2")).toMatchObject({ ok: true, result: { closed: false } });
      expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
    },
  );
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
            { type: "start", conversationId: "c_" + "9".repeat(32), runId: "r_replay", model: "claude-opus-5-6" },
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
  stream.push(JSON.stringify({ type: "start", conversationId: LIVE_CONV, runId: "r_live", model: "claude-opus-5-6" }));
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

  it("a run stopped during a saved-filter lookup does not change the page, and nothing is acknowledged", async () => {
    const lookup = deferred<Response>();
    const chat = liveChat({ routes: { "GET /api/pills": () => lookup.promise } });
    nextAt("/search?q=cold");
    mountSearchPage();
    navState.push.mockImplementation((href: string) => {
      nextGo(href);
      mountSearchPage();
    });
    render(<ClientCommandBridge />);
    chat.command("cmd_tab", { type: "apply_filters", query: { tab: "image", q: "Warm" } }, fresh(13_000));
    await chat.flush();
    await vi.waitFor(() => expect(chat.f.find("GET", "/api/pills")).toHaveLength(1));
    // The person presses Stop while the lookup is out; it answers 2 s later.
    stopChat(LIBRARY);
    await chat.end();
    await sleep(50);
    lookup.resolve(json({ pills: [{ id: "p_image", slug: "image", label: "image", source: "saved", filter: {}, hidden: false, position: "a0" }] }));
    await sleep(150);
    expect(navState.push).not.toHaveBeenCalled();
    expect(here()).toBe("/search?q=cold");
    expect(postedAcks(chat.f).filter((a) => a.commandId === "cmd_tab")).toEqual([]);
  });

  it("a run stopped while its navigation loads discards it, and nothing is acknowledged", async () => {
    const chat = liveChat();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs: 300 });
    navState.push.mockImplementation((href: string) => router.push(href));
    render(<ClientCommandBridge />);
    chat.command("cmd_slow", { type: "navigate", href: "/b/slow" }, fresh(13_000));
    await chat.flush();
    await vi.waitFor(() => expect(navState.push).toHaveBeenCalledWith("/b/slow"));
    stopChat(LIBRARY);
    await chat.end();
    await sleep(400);
    expect(router.restores).toHaveBeenCalledTimes(1);
    expect(here()).toBe("/b/board-1");
    expect(postedAcks(chat.f).filter((a) => a.commandId === "cmd_slow")).toEqual([]);
  });

  it("a stop discards a pushed navigation in the same call, before its route answer 12 ms later can commit it", async () => {
    const chat = liveChat();
    nextAt("/b/board-1");
    // Stop at 253 ms; the route answers at 265 ms and Next would commit at 271 ms.
    const router = nextLikeRouter({ delayMs: 271 });
    let discardedByStop: boolean | null = null;
    navState.push.mockImplementation((href: string) => {
      router.push(href);
      setTimeout(() => {
        stopChat(LIBRARY);
        discardedByStop = router.restores.mock.calls.length === 1;
      }, 253);
    });
    render(<ClientCommandBridge />);
    chat.command("cmd_slow", { type: "navigate", href: "/b/slow" }, fresh(13_000));
    await chat.flush();
    await vi.waitFor(() => expect(discardedByStop).not.toBeNull());
    await chat.end();
    await sleep(100);
    expect(discardedByStop).toBe(true);
    expect(here()).toBe("/b/board-1");
    expect(postedAcks(chat.f).filter((a) => a.commandId === "cmd_slow")).toEqual([]);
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
describe("a navigation is owned until Next commits it or its discard", () => {
  const removeModal = () => document.querySelector('[data-testid="item-modal"]')?.remove();
  const itemShown = (id: string) => document.querySelector(`[data-testid="item-modal"] [data-item-id="${id}"]`) !== null;
  /** Every address Next commits from here on. */
  const commitsFromNow = () => {
    const hrefs: string[] = [];
    fake.onRender = (_route, href) => hrefs.push(href);
    return hrefs;
  };
  // A cold route answers in 650 ms; a warm one (prefetched, or visited before) in 150 ms. React may render the view a
  // discard restores a moment later.
  const timings = [
    { route: "cold", delayMs: 650, restoreDelayMs: 0 },
    { route: "warm", delayMs: 150, restoreDelayMs: 0 },
    { route: "warm", delayMs: 150, restoreDelayMs: 40 },
  ];

  it.each(timings)(
    "Stop after the person goes back to a stateless fragment entry restores the view Next had committed: the slow route never renders there ($route, restore rendered after $restoreDelayMs ms)",
    async ({ delayMs, restoreDelayMs }) => {
      ackOk();
      fake.restoreDelayMs = restoreDelayMs;
      nextAt("/slow?warmup=1");
      nextGo("/board");
      // A fragment link: the entry it makes has no state.
      window.location.hash = "frag";
      await sleep(10);
      expect(await run({ type: "open_item", id: "it_1" }, { router: routerTo({ onLand: () => mountItem("it_1") }) }, "cmd_open")).toMatchObject({ ok: true });
      const router = nextLikeRouter({ delayMs, onLand: (dest) => !dest.startsWith("/i/") && removeModal() });
      const stop = new AbortController();
      cleanups.push(() => stop.abort());
      const nav = run({ type: "navigate", href: "/slow?new=1" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_slow");
      await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/slow?new=1"));
      // The person goes back to the fragment entry. Next ignores it: the item view stays, and so does the push.
      window.history.back();
      await vi.waitFor(() => expect(here()).toBe("/board"));
      await sleep(10);
      expect(fake.pending()).toBe("/slow?new=1");
      stop.abort();
      const out = await nav;
      expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
      expect(out.result).not.toHaveProperty("mayStillLand");
      expect(router.restores).toHaveBeenCalledWith(null, "", "/board#frag");
      await sleep(delayMs + 200);
      // What Next shows is the view it had committed, the item's, at the entry the person is on; never the slow route.
      expect(fake.pending()).toBeNull();
      expect(rendered()).toBe("/i/it_1");
      expect(itemShown("it_1")).toBe(true);
      expect(here()).toBe("/board");
      expect(window.location.hash).toBe("#frag");
    },
  );

  it.each(timings)(
    "the same from a search's stateless fragment entry: Stop keeps the Warm results Next had committed, never the Slow ones ($route, restore rendered after $restoreDelayMs ms)",
    async ({ delayMs, restoreDelayMs }) => {
      ackOk();
      fake.restoreDelayMs = restoreDelayMs;
      nextAt("/search?q=cold");
      mountSearchPage();
      window.location.hash = "q";
      await sleep(10);
      expect(await run({ type: "navigate", href: "/search?q=warm" }, { router: routerTo() }, "cmd_warm")).toMatchObject({ ok: true });
      const router = nextLikeRouter({ delayMs });
      const stop = new AbortController();
      cleanups.push(() => stop.abort());
      const nav = run({ type: "navigate", href: "/search?q=slow" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_slow");
      await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/search?q=slow"));
      window.history.back();
      await vi.waitFor(() => expect(here()).toBe("/search?q=cold"));
      await sleep(10);
      expect(fake.pending()).toBe("/search?q=slow");
      stop.abort();
      const out = await nav;
      expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
      expect(out.result).not.toHaveProperty("mayStillLand");
      await sleep(delayMs + 200);
      expect(fake.pending()).toBeNull();
      expect(rendered()).toBe("/search?q=warm");
      expect(here()).toBe("/search?q=cold");
      expect(window.location.hash).toBe("#q");
    },
  );

  /** /board#bar, then the agent's /slow?k=again, then the person's Back: Next ignores it and keeps the slow view. */
  async function slowViewKeptOverFragment() {
    ackOk();
    nextAt("/board");
    window.location.hash = "bar";
    await sleep(10);
    expect(await run({ type: "navigate", href: "/slow?k=again" }, { router: routerTo() }, "cmd_first")).toMatchObject({ ok: true });
    window.history.back();
    await vi.waitFor(() => expect(window.location.hash).toBe("#bar"));
    await sleep(10);
    expect(here()).toBe("/board");
    expect(rendered()).toBe("/slow?k=again");
  }

  it("a navigate to the view Next kept while the tab shows a fragment entry is not there until Next commits the new push", async () => {
    await slowViewKeptOverFragment();
    const router = nextLikeRouter({ delayMs: 300 });
    const commits = commitsFromNow();
    const started = Date.now();
    const ack = await run({ type: "navigate", href: "/slow?k=again" }, { router, navigationWaitMs: 2000 }, "cmd_again");
    // Acknowledged only once the browser shows it: the push's own commit, 300 ms later.
    expect(ack).toMatchObject({ ok: true, result: { navigated: "/slow?k=again", location: "/slow?k=again" } });
    expect(here()).toBe("/slow?k=again");
    expect(commits).toEqual(["/slow?k=again"]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });

  it("Stop right after that navigate discards it: it says so, and the page never lands", async () => {
    await slowViewKeptOverFragment();
    const router = nextLikeRouter({ delayMs: 300 });
    const commits = commitsFromNow();
    const stop = new AbortController();
    cleanups.push(() => stop.abort());
    const nav = run({ type: "navigate", href: "/slow?k=again" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_again");
    stop.abort();
    const out = await nav;
    expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    expect(out.result).not.toHaveProperty("mayStillLand");
    await sleep(500);
    expect(fake.pending()).toBeNull();
    expect(commits).not.toContain("/slow?k=again");
    expect(here()).toBe("/board");
    expect(window.location.hash).toBe("#bar");
  });

  /** An item view Next still shows over /b/board-1#anchor, a stateless fragment entry the person went back to. */
  async function itemViewOverFragmentEntry() {
    ackOk();
    nextAt("/b/board-1");
    window.location.hash = "anchor";
    await sleep(10);
    expect(await run({ type: "open_item", id: "it_1" }, { router: routerTo({ onLand: () => mountItem("it_1") }) }, "cmd_open")).toMatchObject({ ok: true });
    window.history.back();
    await vi.waitFor(() => expect(here()).toBe("/b/board-1"));
    await sleep(10);
    expect(itemShown("it_1")).toBe(true);
  }

  it("Stop during a close that shows the page at the address discards its replace at once, before the close's first check", async () => {
    await itemViewOverFragmentEntry();
    // A busy tab: the close's first check waits for a frame (100 ms at most); the page there answers in 80 ms.
    slowFrames(300);
    const router = nextLikeRouter({ delayMs: 80, onLand: (dest) => !dest.startsWith("/i/") && removeModal() });
    const stop = new AbortController();
    cleanups.push(() => stop.abort());
    const close = run({ type: "close_modal" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_close");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/b/board-1#anchor", { scroll: false }));
    await sleep(40);
    stop.abort();
    const out = await close;
    await sleep(300);
    // The board never showed: the item view is still the one Next renders.
    expect(fake.pending()).toBeNull();
    expect(itemShown("it_1")).toBe(true);
    expect(rendered()).toBe("/i/it_1");
    expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    expect(router.restores).toHaveBeenCalledWith(null, "", "/b/board-1#anchor");
  });

  it("a close whose router.replace throws answers client_error, acknowledged, and changes nothing", async () => {
    const f = await (async () => {
      await itemViewOverFragmentEntry();
      return mockFetch({ "POST /api/agent/client-ack": () => json({ acked: true }) });
    })();
    const router = nextLikeRouter({ delayMs: 60 });
    router.replace.mockImplementation(() => {
      throw new Error("No router here.");
    });
    const out = await run({ type: "close_modal" }, { router }, "cmd_close");
    expect(out).toMatchObject({ ok: false, delivery: "delivered", error: "No router here.", result: { reason: "client_error" } });
    expect(postedAcks(f)).toEqual([expect.objectContaining({ commandId: "cmd_close", ok: false, reason: "client_error" })]);
    expect(itemShown("it_1")).toBe(true);
    // Nothing is owned: commands run.
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  });

  it.each(["opened over the board", "loaded at the item's address"])(
    "without the Navigation API, a close after a fragment link never leaves a slow navigation unowned: Stop still discards it (%s)",
    async (how) => {
      ackOk();
      if (how === "opened over the board") {
        nextAt("/b/board-1");
        nextGo("/i/it_1");
      } else nextAt("/i/it_1");
      mountItem("it_1");
      window.location.hash = "frag";
      await sleep(10);
      const router = nextLikeRouter({ delayMs: 650, backDelayMs: 39, onLand: (dest) => !dest.startsWith("/i/") && removeModal() });
      const stop = new AbortController();
      cleanups.push(() => stop.abort());
      const origin = meta({ signal: stop.signal });
      const nav = run({ type: "navigate", href: "/slow" }, { router, navigationWaitMs: 2000, origin }, "cmd_slow");
      await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/slow"));
      const close = run({ type: "close_modal" }, { router, navigationWaitMs: 2000, origin }, "cmd_close");
      await sleep(100);
      stop.abort();
      const [navOut, closeOut] = await Promise.all([nav, close]);
      await sleep(900);
      // Nothing the run pushed has landed: the item view and its fragment entry are as the person left them.
      expect(fake.pending()).toBeNull();
      expect(here()).toBe("/i/it_1");
      expect(window.location.hash).toBe("#frag");
      expect(itemShown("it_1")).toBe(true);
      expect(rendered()).toBe("/i/it_1");
      if (how === "opened over the board") {
        // The close shows the board with a replace, which takes the navigate's place; Stop discards that replace.
        expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
        expect(navOut).toMatchObject({ ok: false, result: { reason: "superseded" } });
        expect(closeOut).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
      } else {
        // The close cannot know the page behind, so it did not act: the navigate stays its command's, and Stop discards it.
        expect(router.replace).not.toHaveBeenCalled();
        expect(closeOut).toMatchObject({ ok: false, delivery: "delivered", result: { reason: "modal_still_open", backUnverifiable: true } });
        expect(navOut).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
        expect(navOut.result).not.toHaveProperty("mayStillLand");
      }
      expect(router.back).not.toHaveBeenCalled();
    },
  );

  it.each(["no Navigation API", "the Navigation API"])(
    "fragment links followed while a close is pending never leave later commands waiting on it (%s)",
    async (mode) => {
      ackOk();
      // The close's back or replace takes a second, so the fragment links come while it is pending, even when the
      // test's timers run late.
      const api = mode === "the Navigation API" ? fakeNavigationApi(1000) : null;
      nextAt("/b/board-1");
      nextGo("/i/it_1");
      mountItem("it_1");
      fake.onRender = (route) => !route.startsWith("/i/") && removeModal();
      const router = nextLikeRouter({ delayMs: 1000, backDelayMs: 1000 });
      const close = run({ type: "close_modal" }, { router, navigationWaitMs: 4000, origin: stoppedAtEnd() }, "cmd_close");
      await vi.waitFor(() => expect(api ? api.traverseTo : router.replace).toHaveBeenCalled());
      window.location.hash = "one";
      window.location.hash = "two";
      await sleep(10);
      if (api) {
        expect(await close).toMatchObject({ ok: true, result: { closed: true } });
        expect(api.traverseTo).toHaveBeenCalledWith("k0");
      } else {
        // Without the Navigation API, close uses router.replace (an own push); trusted fragment changes during it
        // touch its window so it fails conservatively as superseded, while still never blocking later commands.
        expect(await close).toMatchObject({ ok: false, result: { reason: "superseded" } });
        expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
      }
      expect(router.back).not.toHaveBeenCalled();
      expect(here()).toBe("/b/board-1");
      expect(itemShown("it_1")).toBe(false);
      expect(await run({ type: "navigate", href: "/search?q=Last" }, { router, navigationWaitMs: 3000 }, "cmd_nav")).toMatchObject({
        ok: true,
        result: { location: "/search?q=Last" },
      });
    },
    10_000,
  );
});

describe("a view Next restores is known by what restored it, and a push is there only once it commits", () => {
  const removeModal = () => document.querySelector('[data-testid="item-modal"]')?.remove();
  const itemShown = (id: string) => document.querySelector(`[data-testid="item-modal"] [data-item-id="${id}"]`) !== null;
  const modalOpen = () => document.querySelector('[data-testid="item-modal"]') !== null;
  /**
   * Next renders what each commit's tree shows: the item view on an item route, the page (and no item view) on any
   * other. Returns every address Next commits from here on.
   */
  const renderTrees = () => {
    const hrefs: string[] = [];
    fake.onRender = (route, href) => {
      hrefs.push(href);
      if (route.startsWith("/i/")) return void mountItem(route.split("?")[0]!.slice(3));
      removeModal();
      if (route.startsWith("/search")) mountSearchPage();
    };
    return hrefs;
  };
  /**
   * A router over the stand-in whose pages answer at their own pace, as the server would: /slow in 700 ms, a page with
   * ?delay=<ms> in that time, any other in 60 ms. Each push requests its page as Next does.
   */
  function pacedRouter() {
    const pace = (href: string) => {
      const url = new URL(href, window.location.href);
      if (url.pathname.startsWith("/slow")) return 700;
      const delay = Number(url.searchParams.get("delay"));
      return Number.isFinite(delay) && delay > 0 ? delay : 60;
    };
    const go = (href: string, kind: "push" | "replace") => {
      nextNavigationRequest(href.replace(/#.*$/, ""));
      fake.navigate(href, kind, pace(href));
    };
    fake.restores.mockClear();
    return {
      push: vi.fn((href: string, _options?: { scroll?: boolean }) => go(href, "push")),
      replace: vi.fn((href: string, _options?: { scroll?: boolean }) => go(href, "replace")),
      back: vi.fn(),
      restores: fake.restores,
    };
  }

  /**
   * /slow?warmup=1, then `board`, its #frag (a fragment link: an entry without state), and the item opened over it. Then
   * the agent's /slow?new=1, the person's Back to #frag (Next ignores it: the item view and the push both stay), and
   * Stop, whose discard restores the item view Next had committed, there: the fragment entry now holds the item's state.
   */
  async function itemRestoredAtFragment(board: string, withApi: boolean) {
    nextAt("/slow?warmup=1");
    const api = withApi ? fakeNavigationApi(39) : null;
    renderTrees();
    nextGo(board);
    window.location.hash = "frag";
    await sleep(10);
    const router = pacedRouter();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    const stop = new AbortController();
    cleanups.push(() => stop.abort());
    const slow = run({ type: "navigate", href: "/slow?new=1" }, { router, navigationWaitMs: 4000, origin: meta({ signal: stop.signal }) }, "cmd_slow");
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/slow?new=1"));
    window.history.back();
    await vi.waitFor(() => expect(window.location.hash).toBe("#frag"));
    await sleep(10);
    expect(fake.pending()).toBe("/slow?new=1");
    expect(itemShown("it_1")).toBe(true);
    stop.abort();
    expect(await slow).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended" } });
    await sleep(800);
    expect(fake.pending()).toBeNull();
    expect(rendered()).toBe("/i/it_1");
    expect(itemShown("it_1")).toBe(true);
    expect(here()).toBe(board);
    expect(window.location.hash).toBe("#frag");
    return { router, api };
  }

  it("Forward to the item, then a close: the back reaches the fragment entry, where Next restores the item view again, so the close shows the page there, once", async () => {
    ackOk();
    const { router, api } = await itemRestoredAtFragment("/board", true);
    window.history.forward();
    await vi.waitFor(() => expect(here()).toBe("/i/it_1"));
    await sleep(10);
    expect(rendered()).toBe("/i/it_1");
    const started = Date.now();
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 3000, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({
      ok: true,
      result: { closed: true },
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(api!.traverseTo).toHaveBeenCalledWith("k2");
    expect(router.replace).toHaveBeenCalledWith("/board#frag", { scroll: false });
    expect(itemShown("it_1")).toBe(false);
    expect(rendered()).toBe("/board");
    expect(here()).toBe("/board");
    expect(window.location.hash).toBe("#frag");
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 3000 }, "cmd_close_again")).toMatchObject({ ok: true, result: { closed: false } });
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  }, 15_000);

  it.each(["no Navigation API", "the Navigation API"])(
    "a navigate to the fragment entry's own address, where Next restored the item view, is there only once its push commits, with the item view gone (%s)",
    async (mode) => {
      const modalAtAck: boolean[] = [];
      mockFetch({
        "POST /api/agent/client-ack": () => {
          modalAtAck.push(modalOpen());
          return json({ acked: true });
        },
      });
      const { router } = await itemRestoredAtFragment("/board?delay=1100", mode === "the Navigation API");
      modalAtAck.length = 0;
      const started = Date.now();
      const out = await run({ type: "navigate", href: "/board?delay=1100#frag" }, { router, navigationWaitMs: 4000 }, "cmd_board");
      expect(out).toMatchObject({ ok: true, result: { navigated: "/board?delay=1100#frag", location: "/board?delay=1100#frag" } });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      expect(modalAtAck).toEqual([false]);
      expect(rendered()).toBe("/board?delay=1100");
    },
    15_000,
  );

  it("a push to the address already shown is disqualified when a trusted fragment traversal happens meanwhile (B3)", async () => {
    ackOk();
    const commits = renderTrees();
    nextAt("/slow?k=a#one");
    commits.length = 0;
    const router = pacedRouter();
    const started = Date.now();
    const nav = run({ type: "navigate", href: "/slow?k=a#one" }, { router, navigationWaitMs: 2000 }, "cmd_same");
    // After the bridge's first look at the page (a frame), while the push is pending for 700 ms.
    await sleep(20);
    window.location.hash = "mine";
    await sleep(10);
    const out = await nav;
    expect(out).toMatchObject({ ok: false, result: { reason: "superseded" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(680);
    expect(commits).toEqual(["/slow?k=a#one"]);
    expect(window.location.hash).toBe("#one");
  });

  it("a push to the address already shown that does not commit in time is discarded: a fragment link followed meanwhile stays, and the ack says so", async () => {
    ackOk();
    const commits = renderTrees();
    nextAt("/slow?k=a#one");
    const router = pacedRouter();
    const nav = runPushed({ type: "navigate", href: "/slow?k=a#one" }, { router, navigationWaitMs: 300 }, "cmd_same");
    window.location.hash = "mine";
    await sleep(10);
    commits.length = 0;
    const out = await nav;
    expect(out).toMatchObject({ ok: false, delivery: "delivered", result: { reason: "navigation_mismatch", push: "discarded" } });
    expect(out.result).not.toHaveProperty("mayStillLand");
    expect(out.error).toMatch(/discarded/);
    await sleep(900);
    expect(fake.pending()).toBeNull();
    expect(commits).not.toContain("/slow?k=a#one");
    expect(here()).toBe("/slow?k=a");
    expect(window.location.hash).toBe("#mine");
  });

  it.each([
    ["navigate that only reorders the query", "/search?kind=image&q=cold", { type: "navigate", href: "/search?q=cold&kind=image" }, "/search?q=cold&kind=image"],
    ["apply_filters that drops a parameter the search route does not read", "/search?q=cold&zz=1", { type: "apply_filters", query: { q: "cold" } }, "/search?q=cold"],
    ["open_item that drops the item route's query", "/i/it_1?q=cold", { type: "open_item", id: "it_1" }, "/i/it_1"],
  ] as const)("%s is there only once its push commits, never at once", async (_, start, command, landsAt) => {
    ackOk();
    const commits = renderTrees();
    nextAt(start);
    commits.length = 0;
    const router = nextLikeRouter({ delayMs: 500 });
    const started = Date.now();
    const out = await run(command, { router, navigationWaitMs: 2000 }, "cmd_again");
    expect(out).toMatchObject({ ok: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(480);
    expect(commits).toEqual([landsAt]);
    expect(here()).toBe(landsAt);
  });

  it("a push that never commits is not there, even to the address already shown", async () => {
    ackOk();
    nextAt("/b/board-1");
    const ack = await run({ type: "navigate", href: "/b/board-1" }, { router: routerTo({ land: () => null }), navigationWaitMs: 150 });
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", expected: "/b/board-1", actual: "/b/board-1", push: "discarded" } });
  });

  it.each([
    {
      fate: "committed",
      // Next commits the push at 50 ms; the check waits for a frame that comes only at 300 ms.
      before: async (router: ReturnType<typeof nextLikeRouter>) => {
        slowFrames(300);
        await vi.waitFor(() => expect(here()).toBe("/other"));
        await sleep(20);
        expect(router.restores).not.toHaveBeenCalled();
      },
      delayMs: 50,
      says: /has landed/,
      lands: true,
    },
    {
      fate: "discarded",
      before: async () => {
        await sleep(20);
      },
      delayMs: 400,
      says: /was discarded/,
      lands: false,
    },
    {
      fate: "uncertain",
      // The person's own navigation has started since: what Next has pending may be theirs, so nothing is discarded.
      before: async () => {
        await sleep(10);
        otherNavigationRequest("/b/person");
        await sleep(10);
      },
      delayMs: 400,
      says: /may still land/,
      lands: true,
    },
  ])("Stop reports what became of the push: $fate", async ({ fate, before, delayMs, says, lands }) => {
    ackOk();
    nextAt("/b/board-1");
    const router = nextLikeRouter({ delayMs });
    const stop = new AbortController();
    cleanups.push(() => stop.abort());
    const nav = run({ type: "navigate", href: "/other" }, { router, navigationWaitMs: 2000, origin: meta({ signal: stop.signal }) }, "cmd_other");
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/other"));
    await before(router);
    stop.abort();
    const out = await nav;
    expect(out).toMatchObject({ ok: false, delivery: "not_sent", result: { reason: "run_ended", push: fate } });
    expect(out.error).toMatch(says);
    if (fate === "uncertain") expect(out.result).toMatchObject({ mayStillLand: true });
    else expect(out.result).not.toHaveProperty("mayStillLand");
    await sleep(delayMs + 100);
    expect(here()).toBe(lands ? "/other" : "/b/board-1");
  });

  it("a close whose back reaches an entry the page rewrites on currententrychange, before popstate, completes by the entry's key, and commands after it run", async () => {
    ackOk();
    const api = fakeNavigationApi(39);
    renderTrees();
    nextAt("/b/board-1");
    const router = pacedRouter();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    api.addEventListener("currententrychange", () => {
      if (window.location.pathname === "/b/board-1" && window.location.search === "") {
        window.history.replaceState(window.history.state, "", "/b/board-1?view=grid");
      }
    });
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 3000, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({
      ok: true,
      result: { closed: true },
    });
    expect(api.traverseTo).toHaveBeenCalledWith("k0");
    expect(here()).toBe("/b/board-1?view=grid");
    expect(itemShown("it_1")).toBe(false);
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  });

  it("a close whose back's popstate the page stops completes by the entry's key a second after it commits, and shows the page there", async () => {
    ackOk();
    const api = fakeNavigationApi(39);
    renderTrees();
    nextAt("/b/board-1");
    const router = pacedRouter();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    // A listener of the page's that stops the next popstate: neither Next nor the bridge sees the back's.
    const hub = fake.beforePopstate;
    fake.beforePopstate = (event) => {
      hub?.(event);
      event.stopImmediatePropagation();
      fake.beforePopstate = hub;
    };
    const started = Date.now();
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 4000, origin: stoppedAtEnd() }, "cmd_close")).toMatchObject({
      ok: true,
      result: { closed: true },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(api.traverseTo).toHaveBeenCalledWith("k0");
    // Next never restored the board: the close shows it with a replace.
    expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
    expect(itemShown("it_1")).toBe(false);
    expect(rendered()).toBe("/b/board-1");
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  });

  it("without the Navigation API, a close replaces the item's entry with the board it was opened over: Back reaches the board before it, Forward the closed board, and commands keep working", async () => {
    ackOk();
    renderTrees();
    nextAt("/b/board-1");
    const router = pacedRouter();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 3000 }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
    expect(router.replace).toHaveBeenCalledWith("/b/board-1", { scroll: false });
    for (const move of ["back", "forward"] as const) {
      await traverseToNextEntry(move);
      expect(here()).toBe("/b/board-1");
      expect(rendered()).toBe("/b/board-1");
      expect(itemShown("it_1")).toBe(false);
      expect(await run({ type: "close_modal" }, { router }, `cmd_close_${move}`)).toMatchObject({ ok: true, result: { closed: false } });
    }
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  });

  it("without the Navigation API, after fragment links on the item view a close replaces only the last entry: Back shows the board under an item fragment address, Back again reopens the item, and a close then shows the board again", async () => {
    ackOk();
    renderTrees();
    nextAt("/b/board-1");
    const router = pacedRouter();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_open")).toMatchObject({ ok: true });
    window.location.hash = "a";
    await sleep(10);
    window.location.hash = "b";
    await sleep(10);
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 3000 }, "cmd_close")).toMatchObject({ ok: true, result: { closed: true } });
    expect(router.replace).toHaveBeenLastCalledWith("/b/board-1", { scroll: false });
    expect(here()).toBe("/b/board-1");
    // Back reaches the item's #a entry, which a fragment link made: Next ignores it and keeps the board.
    window.history.back();
    await vi.waitFor(() => expect(window.location.hash).toBe("#a"));
    await sleep(10);
    expect(here()).toBe("/i/it_1");
    expect(rendered()).toBe("/b/board-1");
    expect(itemShown("it_1")).toBe(false);
    // Nothing is open, whatever the address says.
    expect(await run({ type: "close_modal" }, { router }, "cmd_close_at_a")).toMatchObject({ ok: true, result: { closed: false } });
    // Back again reaches the item's own entry: Next restores the item view there, and a close shows the board again.
    window.history.back();
    await vi.waitFor(() => expect(itemShown("it_1")).toBe(true));
    expect(here()).toBe("/i/it_1");
    expect(window.location.hash).toBe("");
    expect(rendered()).toBe("/i/it_1");
    expect(await run({ type: "close_modal" }, { router, navigationWaitMs: 3000 }, "cmd_close_reopened")).toMatchObject({ ok: true, result: { closed: true } });
    expect(router.replace).toHaveBeenLastCalledWith("/b/board-1", { scroll: false });
    expect(here()).toBe("/b/board-1");
    expect(itemShown("it_1")).toBe(false);
    // Forward reaches #a again, still showing the board.
    window.history.forward();
    await vi.waitFor(() => expect(window.location.hash).toBe("#a"));
    await sleep(10);
    expect(rendered()).toBe("/b/board-1");
    expect(itemShown("it_1")).toBe(false);
    expect(await run({ type: "navigate", href: "/search?q=Last" }, { router }, "cmd_nav")).toMatchObject({ ok: true, result: { location: "/search?q=Last" } });
  });

  // --- PR #13 / #15 review (726a8b3) regressions: B1–B6, W1–W3 ---

  it("B1a: ResultCard Open button inside the dock cannot supply success, even after a fragment-only push", async () => {
    ackOk();
    nextAt("/boards");
    const dock = document.createElement("div");
    dock.setAttribute("data-testid", "agent-dock");
    const card = document.createElement("article");
    card.setAttribute("data-testid", "agent-result-card");
    card.setAttribute("data-item-id", "it_1");
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.setAttribute("data-testid", "agent-result-open");
    openBtn.textContent = "Open";
    card.appendChild(openBtn);
    dock.appendChild(card);
    document.body.appendChild(dock);

    const fastRouter = nextLikeRouter({ delayMs: 10 });
    expect(await run({ type: "navigate", href: "/i/it_1" }, { router: fastRouter }, "cmd_b1a_1")).toMatchObject({ ok: true });
    // Fragment-only push commits without sending an RSC request; its expected-request record must retire on settle.
    const fragRouter: CommandRouterLike = {
      push: (href) => fake.navigate(href, "push", 5),
      replace: (href) => fake.navigate(href, "replace", 5),
      back: () => window.history.back(),
    };
    expect(await run({ type: "navigate", href: "/i/it_1#abc" }, { router: fragRouter }, "cmd_b1a_2")).toMatchObject({ ok: true });
    expect(await run({ type: "navigate", href: "/boards" }, { router: fastRouter }, "cmd_b1a_3")).toMatchObject({ ok: true });

    const slowAgent = nextLikeRouter({ delayMs: 600 });
    const pending = runPushed({ type: "navigate", href: "/i/it_1" }, { router: slowAgent, navigationWaitMs: 1200 }, "cmd_b1a_4");
    await sleep(30);
    // Person clicks the dock ResultCard Open button, which pushes /i/it_1 faster than the agent's slow request.
    openBtn.dispatchEvent(__asPersonEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })));
    openBtn.dispatchEvent(__asPersonEvent(new MouseEvent("click", { bubbles: true, button: 0 })));
    nextLikeRouter({ delayMs: 40 }).push("/i/it_1");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("B1b: ResultCard Open button inside the dock is not cancelled on expiry, even after a fragment-only push", async () => {
    ackOk();
    nextAt("/boards");
    const dock = document.createElement("div");
    dock.setAttribute("data-testid", "agent-dock");
    const card = document.createElement("article");
    card.setAttribute("data-testid", "agent-result-card");
    card.setAttribute("data-item-id", "it_1");
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.setAttribute("data-testid", "agent-result-open");
    openBtn.textContent = "Open";
    card.appendChild(openBtn);
    dock.appendChild(card);
    document.body.appendChild(dock);

    const fastRouter = nextLikeRouter({ delayMs: 10 });
    expect(await run({ type: "navigate", href: "/i/it_1" }, { router: fastRouter }, "cmd_b1b_1")).toMatchObject({ ok: true });
    const fragRouter: CommandRouterLike = {
      push: (href) => fake.navigate(href, "push", 5),
      replace: (href) => fake.navigate(href, "replace", 5),
      back: () => window.history.back(),
    };
    expect(await run({ type: "navigate", href: "/i/it_1#abc" }, { router: fragRouter }, "cmd_b1b_2")).toMatchObject({ ok: true });
    expect(await run({ type: "navigate", href: "/boards" }, { router: fastRouter }, "cmd_b1b_3")).toMatchObject({ ok: true });

    const slowAgent = nextLikeRouter({ delayMs: 700 });
    const pending = runPushed(
      { type: "navigate", href: "/search?q=card" },
      { router: slowAgent, navigationWaitMs: 2000, origin: meta({ expiresAt: Date.now() + 200 }) },
      "cmd_b1b_4",
    );
    await sleep(40);
    openBtn.dispatchEvent(__asPersonEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })));
    openBtn.dispatchEvent(__asPersonEvent(new MouseEvent("click", { bubbles: true, button: 0 })));
    nextLikeRouter({ delayMs: 320 }).push("/i/it_1");
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "expired", push: "uncertain", mayStillLand: true } });
    expect(slowAgent.restores).not.toHaveBeenCalled();
    await sleep(400);
    expect(rendered()).toBe("/i/it_1");
  });

  it("B2: a stale fragment-only push record does not hide a mount-effect replace starting during the quiet window", async () => {
    ackOk();
    nextAt("/boards");
    const fastRouter = nextLikeRouter({ delayMs: 10 });
    expect(await run({ type: "navigate", href: "/new?kind=recipe" }, { router: fastRouter }, "cmd_b2_1")).toMatchObject({ ok: true });
    const fragRouter: CommandRouterLike = {
      push: (href) => fake.navigate(href, "push", 5),
      replace: (href) => fake.navigate(href, "replace", 5),
      back: () => window.history.back(),
    };
    expect(await run({ type: "navigate", href: "/new?kind=recipe#abc" }, { router: fragRouter }, "cmd_b2_2")).toMatchObject({ ok: true });
    expect(await run({ type: "navigate", href: "/boards" }, { router: fastRouter }, "cmd_b2_3")).toMatchObject({ ok: true });

    // Mount effect on /new replaces to /new?kind=recipe with a slow RSC request starting right after landing.
    const router = nextLikeRouter({
      delayMs: 30,
      onLand: (dest) => {
        if (dest === "/new?slow=1200" || dest === "/new") {
          setTimeout(() => {
            nextNavigationRequest("/new?kind=recipe");
            fake.navigate("/new?kind=recipe", "replace", 300);
          }, 5);
        }
      },
    });
    const ack = await run({ type: "navigate", href: "/new?slow=1200" }, { router, navigationWaitMs: 1500 }, "cmd_b2_4");
    expect(ack).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", drifted: true } });
    await sleep(350);
    expect(rendered()).toBe("/new?kind=recipe");
  });

  it("B3: a trusted Back to a fragment entry (popstate with state === null) disqualifies a pending push", async () => {
    ackOk();
    nextAt("/boards");
    const router = nextLikeRouter({ delayMs: 220 });
    const pending = runPushed({ type: "navigate", href: "/search?q=abc" }, { router, navigationWaitMs: 1200 }, "cmd_b3");
    await sleep(40);
    // Real browser Back to a fragment entry dispatches a trusted popstate with state === null.
    window.dispatchEvent(__asPersonEvent(new PopStateEvent("popstate", { state: null })));
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });

  it("B4: encoded slash redirect (/b%2Fmade -> /b/made) and trailing slash (/boards/ -> /boards) fail exact-match proof", async () => {
    const redirectedRes = (to: string) => {
      const res = new Response("", { status: 200 });
      Object.defineProperty(res, "redirected", { value: true });
      Object.defineProperty(res, "url", { value: `${window.location.origin}${to}${to.includes("?") ? "&" : "?"}_rsc=t` });
      return res;
    };
    mockFetch({
      "POST /api/agent/client-ack": () => json({ acked: true }),
      "GET /b%2Fmade": () => redirectedRes("/b/made"),
    });
    nextAt("/boards");
    const redirRouter: CommandRouterLike = {
      push: (href) => {
        nextNavigationRequest(href);
        setTimeout(() => fake.navigate("/b/made", "push", 0), 40);
      },
      back: () => window.history.back(),
    };
    const redirAck = await run({ type: "navigate", href: "/b%2Fmade" }, { router: redirRouter, navigationWaitMs: 500 }, "cmd_b4_slash");
    expect(redirAck).toMatchObject({ ok: false, result: { reason: "redirected", location: "/b/made" } });

    ackOk();
    nextAt("/");
    const trailingRouter = routerTo({
      delayMs: 30,
      land: () => {
        fake.navigate("/boards", "push", 0);
        return "/boards";
      },
    });
    const trailingAck = await run({ type: "navigate", href: "/boards/" }, { router: trailingRouter, navigationWaitMs: 300 }, "cmd_b4_trailing");
    expect(trailingAck).toMatchObject({ ok: false, result: { reason: "navigation_mismatch", expected: "/boards/", actual: "/boards" } });
  });

  it("B5: a follow-up command refuses to preempt a person's known pending navigation (after expired/uncertain and between commands)", async () => {
    ackOk();
    nextAt("/");
    const slowAgent = nextLikeRouter({ delayMs: 600 });
    const first = runPushed(
      { type: "navigate", href: "/search?q=one" },
      { router: slowAgent, navigationWaitMs: 2000, origin: meta({ expiresAt: Date.now() + 180 }) },
      "cmd_b5_1",
    );
    await sleep(40);
    // Person clicks Boards link (slow 450 ms navigation).
    clickControl("a", "/boards");
    nextLikeRouter({ delayMs: 450 }).push("/boards");
    const firstAck = await first;
    expect(firstAck).toMatchObject({ ok: false, result: { reason: "expired", push: "uncertain", mayStillLand: true } });

    // Follow-up command arrives while the person's Boards navigation is still pending: must NOT push over it.
    const secondRouter = nextLikeRouter({ delayMs: 20 });
    const secondAck = await run({ type: "navigate", href: "/b/made" }, { router: secondRouter, navigationWaitMs: 600 }, "cmd_b5_2");
    expect(secondAck).toMatchObject({ ok: false, result: { reason: "superseded", personNavigationPending: true, mayStillLand: true } });
    expect(secondRouter.push).not.toHaveBeenCalled();

    // Person's Boards navigation lands untouched.
    await sleep(450);
    expect(rendered()).toBe("/boards");

    // Case 2: person clicks a slow link BETWEEN commands (no lingering agent push).
    clickControl("a", "/b/person");
    nextLikeRouter({ delayMs: 350 }).push("/b/person");
    await sleep(30);
    const thirdRouter = nextLikeRouter({ delayMs: 20 });
    const thirdAck = await run({ type: "navigate", href: "/b/made" }, { router: thirdRouter, navigationWaitMs: 600 }, "cmd_b5_3");
    expect(thirdAck).toMatchObject({ ok: false, result: { reason: "superseded", personNavigationPending: true, mayStillLand: true } });
    expect(thirdRouter.push).not.toHaveBeenCalled();
    await sleep(380);
    expect(rendered()).toBe("/b/person");

    // Once settled, a subsequent command works normally.
    const fourthRouter = nextLikeRouter({ delayMs: 20 });
    expect(await run({ type: "navigate", href: "/b/made" }, { router: fourthRouter, navigationWaitMs: 600 }, "cmd_b5_4")).toMatchObject({ ok: true });
    expect(rendered()).toBe("/b/made");
  });

  it("review13 a later same-address commit cannot provide the modal", async () => {
    ackOk();
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    slowFrames(90);
    const href = "/i/it_1";
    const pending = runPushed({ type: "navigate", href }, {
      router: nextLikeRouter({ delayMs: 10 }), navigationWaitMs: 520,
    });
    await sleep(30);
    expect(rendered()).toBe(href);
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    nextNavigationRequest(href);
    fake.navigate(href, "replace", 10, () => mountItem("it_1"));
    expect((await pending).ok).toBe(false);
  });

  it.each([
    ["navigate without second RSC request", { type: "navigate", href: "/i/it_1" } as const, false],
    ["open_item with second RSC request", { type: "open_item", id: "it_1" } as const, true],
    ["open_item without second RSC request", { type: "open_item", id: "it_1" } as const, false],
  ] as const)("B6: a later same-address commit cannot provide the modal (%s)", async (_, command, withRsc) => {
    ackOk();
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    slowFrames(90);
    const href = "/i/it_1";
    const pending = runPushed(command, { router: nextLikeRouter({ delayMs: 10 }), navigationWaitMs: 520 });
    await sleep(30);
    expect(rendered()).toBe(href);
    expect(document.querySelector('[data-testid="item-modal"]')).toBeNull();
    if (withRsc) nextNavigationRequest(href);
    fake.navigate(href, "replace", 10, () => mountItem("it_1"));
    const ack = await pending;
    expect(ack).toMatchObject({ ok: false, result: { drifted: true } });
  });

  it("B6 control: a delayed React modal mount within the SAME commit still succeeds", async () => {
    ackOk();
    nextAt("/i/it_1");
    mountItem("it_1", "page");
    const pending = runPushed(
      { type: "open_item", id: "it_1" },
      {
        router: nextLikeRouter({
          delayMs: 10,
          onLand: () => {
            setTimeout(() => mountItem("it_1"), 40);
          },
        }),
        navigationWaitMs: 600,
      },
    );
    expect(await pending).toMatchObject({ ok: true, result: { id: "it_1", presentation: "modal" } });
  });

  it("W1: _rsc on committed URL query is ignored in both directions while preserving repeated-key order", async () => {
    ackOk();
    nextAt("/");
    const landsWithRsc = routerTo({
      delayMs: 20,
      land: () => {
        fake.navigate("/boards?_rsc=abc123", "push", 0);
        return "/boards?_rsc=abc123";
      },
    });
    expect(await run({ type: "navigate", href: "/boards" }, { router: landsWithRsc, navigationWaitMs: 400 }, "cmd_w1_1")).toMatchObject({ ok: true });

    nextAt("/");
    const landsWithoutRsc = routerTo({
      delayMs: 20,
      land: () => {
        fake.navigate("/boards", "push", 0);
        return "/boards";
      },
    });
    expect(await run({ type: "navigate", href: "/boards?_rsc=abc123" }, { router: landsWithoutRsc, navigationWaitMs: 400 }, "cmd_w1_2")).toMatchObject({ ok: true });

    nextAt("/");
    const repeatedSameOrder = routerTo({
      delayMs: 20,
      land: () => {
        fake.navigate("/search?q=first&q=second&_rsc=x", "push", 0);
        return "/search?q=first&q=second&_rsc=x";
      },
    });
    expect(await run({ type: "navigate", href: "/search?q=first&q=second" }, { router: repeatedSameOrder, navigationWaitMs: 400 }, "cmd_w1_3")).toMatchObject({ ok: true });

    nextAt("/");
    const repeatedReversed = routerTo({
      delayMs: 20,
      land: () => {
        fake.navigate("/search?q=second&q=first", "push", 0);
        return "/search?q=second&q=first";
      },
    });
    expect(await run({ type: "navigate", href: "/search?q=first&q=second" }, { router: repeatedReversed, navigationWaitMs: 250 }, "cmd_w1_4")).toMatchObject({
      ok: false,
      result: { reason: "navigation_mismatch" },
    });
  });

  it("W2: runtime proof gate blocks missing, unlanded, touched, failed-check, raw handled, reused, and wrong-commandId ok:true deliveries", async () => {
    const f = ackOk();
    nextAt("/b/test");

    for (const kind of ["missing", "unlanded", "touched", "failed_check", "raw_handled"] as const) {
      const id = `cmd_w2_${kind}`;
      const payload = __testSuccessProofGate(id, kind);
      await deliverClientAck(id, payload);
      await postClientAck(id, payload);
    }
    // Direct raw object bypassing succeed() altogether.
    await deliverClientAck("cmd_w2_direct", { ok: true, result: { navigated: "/b/mutation" } });
    await postClientAck("cmd_w2_direct_post", { ok: true, result: { navigated: "/b/mutation" } });

    const badAcks = postedAcks(f);
    expect(badAcks.length).toBeGreaterThanOrEqual(12);
    for (const ack of badAcks) {
      expect(ack.ok, `${ack.commandId} must not post ok:true`).toBe(false);
    }

    // Positive control: a valid one-use proof delivers ok:true ONCE, and only for its bound commandId.
    const wrongIdProof = __testSuccessProofGate("cmd_w2_bound", "valid");
    await deliverClientAck("cmd_w2_other", wrongIdProof);
    expect(postedAcks(f).at(-1)).toMatchObject({ commandId: "cmd_w2_other", ok: false, reason: "client_error" });

    const validProof = __testSuccessProofGate("cmd_w2_valid", "valid");
    await deliverClientAck("cmd_w2_valid", validProof);
    expect(postedAcks(f).at(-1)).toMatchObject({ commandId: "cmd_w2_valid", ok: true });

    // Reusing the same proof a second time must fail.
    await deliverClientAck("cmd_w2_valid", validProof);
    expect(postedAcks(f).at(-1)).toMatchObject({ commandId: "cmd_w2_valid", ok: false, reason: "client_error" });
  });

  it("W3: Back-based close_modal does not confirm success if the person acts during the traversal", async () => {
    ackOk();
    fakeNavigationApi(70);
    renderTrees();
    nextAt("/b/board-1");
    const router = pacedRouter();
    expect(await run({ type: "open_item", id: "it_1" }, { router }, "cmd_w3_open")).toMatchObject({ ok: true });
    const heading = document.createElement("h1");
    heading.textContent = "Heading";
    document.body.appendChild(heading);

    const closing = run({ type: "close_modal" }, { router, navigationWaitMs: 3000 }, "cmd_w3_close");
    await sleep(15);
    heading.dispatchEvent(__asPersonEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })));
    heading.dispatchEvent(__asPersonEvent(new MouseEvent("click", { bubbles: true, button: 0 })));
    const ack = await closing;
    expect(ack).toMatchObject({ ok: false, result: { reason: "superseded" } });
  });
});

// Review of 2fa60de: one helper decides every success. These read the bridge's source so that a new ack path that
// skips the helper fails here, and finish() turns any success the helper did not make into a failure at run time.
describe("every success goes through succeed()", () => {
  const source = readFileSync(resolve(__dirname, "../../src/agent-ui/client-bridge-ui.tsx"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  /** The text each call to `name(` passes, from just after its parenthesis, with leading space dropped. */
  const argumentsOf = (name: string) =>
    [...code.matchAll(new RegExp(`(?<![\\w.]|function )${name}\\(`, "g"))]
      .map((m) => code.slice(m.index! + m[0].length, m.index! + m[0].length + 600).trimStart())
      .filter((rest) => !rest.startsWith("proposed:"));

  it("writes `ok: true` only in succeed(), in handled() (normalized through succeed) and in planFilters's own type", () => {
    const lines = code.split("\n").filter((line) => /ok:\s*true/.test(line)).map((line) => line.trim());
    expect(lines).toEqual([
      "const payload: ClientCommandAckPayload = { ok: true, ...(result !== undefined ? { result } : {}), ...extra };",
      "const handled = (result: unknown): CommandResponse => ({ ok: true, result });",
      "| { ok: true; href: string; query: Record<string, string> }",
      "return { ok: true, href: searchHref(parseSearchParams(params)), query: expected };",
    ]);
    // Nor is `ok` ever computed: it is written as a literal, or typed.
    expect(code).not.toMatch(/\bok:\s*(?!false\b|true\b|boolean\b)[\w!(]/);
  });

  it("acknowledges only what succeed() or a failure made", () => {
    const calls = argumentsOf("finish");
    expect(calls.length).toBeGreaterThan(70);
    for (const arg of calls) {
      expect(arg, arg.slice(0, 120)).toMatch(/^(succeed\(|failure\(|\w+Failure\(|resolved\.refused\b|response\))/);
    }
    expect(code).toMatch(/if \(answer\.ok && !provenSuccesses\.has\(answer\)\) answer = failure\(/);
    expect(code).toMatch(/if \(wire\.ok && !consumeSuccessProof\(commandId, wire\)\)/);
  });

  it("proves each command's success by its own push, or names the command as one that pushes nothing", () => {
    const proofs = argumentsOf("succeed").map((arg) => /\{\s*kind: "(own_push|no_push)"(?:,\s*nav(?:: (\w+))?,\s*check: (\w+))?/.exec(arg)?.slice(1).filter(Boolean).join(" "));
    // Each entry is one success path. A new one must be added here.
    expect(proofs).toEqual([
      "no_push", // a delegated or preview answer, normalized
      "own_push", // __testSuccessProofGate (test-only proof-gate harness)
      "own_push there", // close by replace
      "no_push", // navigate skipped (follow off)
      "own_push pushed atTarget", // navigate
      "own_push pushed applied", // apply_filters
      "no_push", // select_items
      "no_push", // open_item already shown as a page
      "own_push pushed shown", // open_item as a modal
      "no_push", // close_modal: nothing open
      "no_push", // close_modal: a pending push discarded
      "no_push", // close_modal: closed by back traversal
      "no_push", // activate_action "chat:new": the new chat starts when the reply has finished
    ]);
  });
});
