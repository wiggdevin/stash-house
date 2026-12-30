// @vitest-environment jsdom
import { createCanvasDoc } from "@stash/doc";
import type { Save } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navState = vi.hoisted(() => ({
  pathname: "/",
  push: vi.fn<(href: string, opts?: { scroll?: boolean }) => void>(),
  back: vi.fn<() => void>(),
  refresh: vi.fn<() => void>(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navState.pathname,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: navState.push, back: navState.back, refresh: navState.refresh }),
}));

import * as Y from "yjs";
import { AGENT_RUN_EVENT, createAgentUndo, type AgentRunNotice } from "@/canvas/agent-undo";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetClientBridge, ClientCommandBridge, executeClientCommand } from "@/agent-ui/client-bridge-ui";
import { GlobalAgentDock, WorkspaceAgentProvider } from "@/agent-ui/GlobalAgentDock";
import {
  __resetAgentStores,
  getAgentAutonomy,
  registerClientCommandExecutor,
  sendChat,
  setAgentAutonomy,
  toggleAgentAutonomy,
} from "@/agent-ui/store";
import { savedSteps, TOOL_LABELS } from "@/agent-ui/thread";
import { useWorkspaceContext, type WorkspaceContextSnapshot } from "@/agent-ui/workspace-context";
import { selectSaves } from "@/library/boards/board-saves";
import { clearSelection } from "@/library/stores";
import { addPick, clearPicks, getPicks, getPicksSyncError, hydratePicks, parseServerPicks, removePick, setPickRole, usePicks } from "@/maker/picks";
import { controlledBody, json, mockFetch, ndjson } from "../agent/ui/helpers";

const CONV_ID = "c_0123456789abcdef0123456789abcdef";

beforeEach(() => {
  navState.pathname = "/";
  navState.push.mockReset();
  navState.back.mockReset();
  navState.refresh.mockReset();
  window.history.replaceState({}, "", "/");
  localStorage.clear();
  __resetAgentStores();
  __resetClientBridge();
  clearSelection();
  vi.stubGlobal("fetch", vi.fn(async () => json({ picks: [] })));
  clearPicks("canvas-picks");
  clearPicks("main");
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetClientBridge();
  clearSelection();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("1. Shared Autonomy toggle on Library & Canvas docks", () => {
  it("persists autonomy in localStorage, defaults to true for owner sessions, and returns false for non-owner authority", () => {
    expect(getAgentAutonomy(null)).toBe(true);
    expect(getAgentAutonomy("user:abc")).toBe(false);

    toggleAgentAutonomy();
    expect(getAgentAutonomy(null)).toBe(false);
    expect(localStorage.getItem("stash:agent-autonomy")).toBe("0");

    // Re-hydrating after authority reset reads persisted value from localStorage
    __resetAgentStores();
    expect(getAgentAutonomy(null)).toBe(false);

    setAgentAutonomy(true);
    expect(localStorage.getItem("stash:agent-autonomy")).toBe("1");
    expect(getAgentAutonomy(null)).toBe(true);
  });

  it("wires the shared autonomy toggle into CanvasAgentLayer and GlobalAgentDock and sends autonomous flag cleanly", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "GET /api/agent/models": () => json({ models: [] }),
      "POST /api/agent/chat": () =>
        ndjson(
          `${JSON.stringify({ type: "start", conversationId: CONV_ID, runId: "r1", model: "claude-opus-5-6" })}\n` +
            `${JSON.stringify({ type: "done", conversationId: CONV_ID, answer: "ok" })}\n`,
        ),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
          <CanvasAgentLayer
            canvasId="main"
            doc={createCanvasDoc()}
            selectedNodeIds={[]}
            nodes={[]}
            viewport={{ x: 0, y: 0, zoom: 1 }}
          />
        </AgentCapabilityProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.click(screen.getByTestId("agent-expand"));

    fireEvent.click(await screen.findByTestId("agent-more"));
    const toggle = await screen.findByTestId("agent-autonomy");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    // Send with autonomy ON
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "First canvas prompt" } });
    fireEvent.click(screen.getByTestId("agent-send"));
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f.find("POST", "/api/agent/chat")[0]!.body as { autonomous?: boolean }).autonomous).toBe(true);
    await waitFor(() => expect(screen.queryByTestId("agent-stop")).toBeNull());

    // Toggle autonomy OFF — persists and updates shared store
    if (!screen.queryByTestId("agent-autonomy")) fireEvent.click(screen.getByTestId("agent-more"));
    fireEvent.click(screen.getByTestId("agent-autonomy"));
    expect(screen.getByTestId("agent-autonomy").getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("stash:agent-autonomy")).toBe("0");

    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "Second canvas prompt" } });
    fireEvent.click(screen.getByTestId("agent-send"));
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(2));
    expect((f.find("POST", "/api/agent/chat")[1]!.body as { autonomous?: boolean }).autonomous).toBe(false);
    await waitFor(() => expect(screen.queryByTestId("agent-stop")).toBeNull());

    // Switching to GlobalAgentDock sees the exact same toggled-off shared state
    cleanup();
    render(
      <QueryClientProvider client={qc}>
        <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
          <GlobalAgentDock />
        </AgentCapabilityProvider>
      </QueryClientProvider>,
    );
    fireEvent.keyDown(document, { key: "a" });
    fireEvent.click(await screen.findByTestId("agent-more"));
    expect((await screen.findByTestId("agent-autonomy")).getAttribute("aria-pressed")).toBe("false");
  });
});

describe("2. Auto-refresh on workspace mutations & keeping GlobalAgentDock mounted while busy", () => {
  it("dispatches stash:workspace-mutated for mutating workspace tools and skips read-only tools", async () => {
    const events: string[] = [];
    const onMutated = (ev: Event) => {
      const tool = (ev as CustomEvent<{ tool?: string }>).detail?.tool;
      if (tool) events.push(tool);
    };
    window.addEventListener("stash:workspace-mutated", onMutated);

    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () =>
        ndjson(
          [
            { type: "start", conversationId: CONV_ID, runId: "r1", model: "claude-opus-5-6" },
            { type: "tool_result", callId: "c1", name: "list_boards", ok: true, summary: "3 boards", error: null },
            { type: "tool_result", callId: "c2", name: "list_components", ok: true, summary: "2 components", error: null },
            { type: "tool_result", callId: "c3", name: "create_board", ok: true, summary: "created board", error: null },
            { type: "tool_result", callId: "c4", name: "manage_saves", ok: true, summary: "saved 2 items", error: null },
            { type: "tool_result", callId: "c5", name: "create_canvas", ok: true, summary: "created canvas", error: null },
            { type: "tool_result", callId: "c6", name: "undo_run", ok: true, summary: "reverted", error: null },
            { type: "done", conversationId: CONV_ID, answer: "done" },
          ]
            .map((e) => JSON.stringify(e))
            .join("\n") + "\n",
        ),
    });

    await sendChat({ type: "library" }, "Organize boards", { surface: "library", selectedNodeIds: [], itemIds: [] });
    window.removeEventListener("stash:workspace-mutated", onMutated);

    expect(events).toEqual(["create_board", "manage_saves", "create_canvas", "undo_run"]);
  });

  it("offers no earlier run to Cmd-Z once a later one changed the canvas with nothing to undo it by", async () => {
    const um = new Y.UndoManager(createCanvasDoc().getMap("artboards")), undo = createAgentUndo(um);
    const onRun = (ev: Event) => {
      const n = (ev as CustomEvent<AgentRunNotice>).detail;
      if (n.phase === "receipt") undo.receipt(n.run, n.canvas === n.canvasId ? n.receiptId : null); else undo[n.phase](n.run);
    };
    window.addEventListener(AGENT_RUN_EVENT, onRun);
    const reply = (...events: object[]) => mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () => ndjson([
        { type: "start", conversationId: CONV_ID, runId: "r1", model: "claude-opus-5-6" }, ...events, { type: "done", conversationId: CONV_ID, answer: "done" },
      ].map((e) => `${JSON.stringify(e)}\n`).join("")),
    });
    const send = () => sendChat({ type: "canvas", canvasId: "main" }, "Change it", { surface: "canvas", selectedNodeIds: [], itemIds: [] });
    const receipt = (receiptId: string) => ({ type: "receipt", receiptId, summary: "Moved 1 node", undoable: true, changeCount: 1, canvas: "main" });
    try {
      reply({ type: "tool_result", callId: "c1", name: "move_nodes", ok: true, summary: "moved", error: null }, receipt("rec_1"));
      await send();
      expect(undo.next()).toBe("rec_1");
      reply({ type: "tool_result", callId: "c2", name: "build_site", ok: true, summary: "built", error: null, noUndo: true });
      await send();
      expect(undo.next()).toBeNull();
      // a later run that can be undone is offered again
      reply(receipt("rec_3"));
      await send();
      expect(undo.next()).toBe("rec_3");
    } finally { window.removeEventListener(AGENT_RUN_EVENT, onRun); }
  });

  it("refreshes router and invalidates React Query on stash:workspace-mutated, and guards safely without QueryClientProvider", async () => {
    // Without QueryClientProvider (unit test safety)
    render(
      <WorkspaceAgentProvider>
        <div>bare child</div>
      </WorkspaceAgentProvider>,
    );
    await waitFor(() => expect(screen.getByText("bare child")).toBeTruthy());
    act(() => {
      window.dispatchEvent(new CustomEvent("stash:workspace-mutated", { detail: { tool: "create_board" } }));
    });
    expect(navState.refresh).toHaveBeenCalledTimes(1);

    // With QueryClientProvider
    cleanup();
    navState.refresh.mockReset();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    render(
      <QueryClientProvider client={qc}>
        <WorkspaceAgentProvider>
          <div>wrapped child</div>
        </WorkspaceAgentProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("wrapped child")).toBeTruthy());
    act(() => {
      window.dispatchEvent(new CustomEvent("stash:workspace-mutated", { detail: { tool: "update_item" } }));
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(navState.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps GlobalAgentDock mounted while the library session is busy even after navigating onto a canvas", async () => {
    const stream = controlledBody();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "GET /api/agent/models": () => json({ models: [] }),
      "POST /api/agent/chat": () => ndjson(stream.body),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
          <GlobalAgentDock />
        </AgentCapabilityProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("searchbox")).toBeTruthy();

    // Start an in-flight library agent run
    const chatDone = sendChat({ type: "library" }, "Open canvas main", { surface: "library", selectedNodeIds: [], itemIds: [] });
    await act(async () => {
      stream.push(JSON.stringify({ type: "start", conversationId: CONV_ID, runId: "r_nav", model: "claude-opus-5-6" }));
    });

    // Navigate to a canvas route mid-stream — GlobalAgentDock MUST remain mounted while busy
    navState.pathname = "/canvas/main";
    view.rerender(
      <QueryClientProvider client={qc}>
        <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
          <GlobalAgentDock />
        </AgentCapabilityProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("agent-pill")).toBeTruthy();

    // Once the stream completes, GlobalAgentDock yields to CanvasAgentLayer
    await act(async () => {
      stream.push(JSON.stringify({ type: "done", conversationId: CONV_ID, answer: "Navigated!" }));
      stream.close();
      await chatDone;
    });
    await waitFor(() => expect(screen.queryByTestId("agent-pill")).toBeNull());
  });
});

describe("3. useWorkspaceContext query staleness & selectedSaveIds", () => {
  it("updates query on same-route pushState/replaceState and forwards selectedSaveIds in AgentContext", async () => {
    navState.pathname = "/b/board-1";
    window.history.replaceState({}, "", "/b/board-1?q=warm");
    let snap!: WorkspaceContextSnapshot;

    function Probe() {
      snap = useWorkspaceContext();
      return <div data-testid="probe">{snap.query?.q ?? "none"}|{snap.selectedSaveIds.join(",")}</div>;
    }

    render(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("warm|");
    const revBefore = snap.revision;

    // Same-route query change via pushState (pathname unchanged!)
    await act(async () => {
      window.history.pushState({}, "", "/b/board-1?q=editorial&favorite=1");
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("editorial|"));
    expect(snap.query).toEqual({ q: "editorial", favorite: true });
    expect(snap.revision).toBeGreaterThan(revBefore);

    // Same-route query change via replaceState
    await act(async () => {
      window.history.replaceState({}, "", "/b/board-1?q=minimal&colors=red,blue");
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("minimal|"));
    expect(snap.query).toEqual({ q: "minimal", colors: ["red", "blue"] });

    // Select board saves and verify selectedSaveIds is forwarded in AgentContext
    const fakeSaves: Save[] = [
      { id: "sv_1", boardId: "board-1", itemId: "it_1", part: null, order: "a0", note: null, savedAt: "2026-12-01T00:00:00Z" },
      { id: "sv_2", boardId: "board-1", itemId: "it_2", part: null, order: "a1", note: null, savedAt: "2026-12-01T00:00:00Z" },
    ];
    act(() => {
      selectSaves(fakeSaves);
    });
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("minimal|sv_1,sv_2"));

    const ctx = snap.buildAgentContext();
    expect(ctx.selectedSaveIds).toEqual(["sv_1", "sv_2"]);
    expect(ctx.itemIds).toEqual(["it_1", "it_2"]);
    expect(ctx.query).toEqual({ q: "minimal", colors: ["red", "blue"] });

    // Excluding an item also excludes its save from selectedSaveIds
    const filtered = snap.buildAgentContext({ excluded: new Set(["it_1"]) });
    expect(filtered.selectedSaveIds).toEqual(["sv_2"]);
    expect(filtered.itemIds).toEqual(["it_2"]);
  });
});

describe("4. client-bridge-ui post-navigation revision & non-canvas fallback", () => {
  it("waits for navigation settle and acks with post-action workspace revision", async () => {
    const f = mockFetch({
      "POST /api/agent/client-ack": () => json({ ok: true }),
    });
    let rev = 10;
    const router = {
      push: vi.fn((href: string) => {
        setTimeout(() => {
          window.history.pushState({}, "", href);
          rev = 11;
        }, 30);
      }),
      back: vi.fn(),
    };

    const ack = await executeClientCommand(
      "cmd_nav_1",
      { type: "navigate", href: "/canvas/main" },
      { router, pathname: "/", getRevision: () => rev },
    );

    expect(ack.ok).toBe(true);
    expect(ack.revision).toBe(11);
    const posted = f.find("POST", "/api/agent/client-ack")[0]!.body as { revision?: number; ok?: boolean };
    expect(posted).toMatchObject({ ok: true, revision: 11 });
  });

  it("handles chrome:refresh and interact_preview fallback on non-canvas pages", async () => {
    mockFetch({ "POST /api/agent/client-ack": () => json({ ok: true }) });
    const router = { push: vi.fn(), back: vi.fn() };

    // 1. chrome:refresh dispatches stash:chrome-updated and acks ok: true
    let chromeRefreshed = false;
    const onChrome = () => {
      chromeRefreshed = true;
    };
    window.addEventListener("stash:chrome-updated", onChrome);
    const chromeAck = await executeClientCommand(
      "cmd_chrome",
      { type: "activate_action", actionId: "chrome:refresh" },
      { router, pathname: "/b/board-1", delegatedTimeoutMs: 200 },
    );
    window.removeEventListener("stash:chrome-updated", onChrome);
    expect(chromeRefreshed).toBe(true);
    expect(chromeAck.ok).toBe(true);

    // 2. interact_preview returns explicit ok: false when no preview is mounted (including bare unrelated <iframe>!)
    const bareIframe = document.createElement("iframe");
    document.body.appendChild(bareIframe);
    try {
      const missingAck = await executeClientCommand(
        "cmd_no_preview",
        { type: "interact_preview", action: "click", selector: "button" },
        { router, pathname: "/b/board-1", delegatedTimeoutMs: 200 },
      );
      expect(missingAck.ok).toBe(false);
      expect(missingAck.error).toMatch(/no active preview/i);
    } finally {
      bareIframe.remove();
    }

    // 3. interact_preview finds visible widget iframe, posts stash:preview-interact with channelId,
    //    rejects spoofed acks (missing source, wrong source, missing/wrong commandId), and awaits matching preview-interact-ack
    const hostDiv = document.createElement("div");
    hostDiv.setAttribute("data-testid", "component-widget-frame");
    hostDiv.setAttribute("data-artifact-id", "cmp_demo");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-testid", "widget-iframe");
    iframe.setAttribute("data-stash-preview", "widget");
    iframe.setAttribute("data-stash-channel", "ch_demo_123");
    hostDiv.appendChild(iframe);
    document.body.appendChild(hostDiv);

    const targetWin = iframe.contentWindow!;
    const receivedMessages: unknown[] = [];
    vi.spyOn(targetWin, "postMessage").mockImplementation((msg: { commandId?: string }) => {
      receivedMessages.push(msg);
      // Spoofed acks that MUST be ignored:
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "preview-interact-ack", commandId: msg.commandId, ok: true, result: { spoof: "no-source" } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: window,
          data: { type: "preview-interact-ack", commandId: msg.commandId, ok: true, result: { spoof: "wrong-source" } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: targetWin,
          data: { type: "preview-interact-ack", ok: true, result: { spoof: "missing-commandId" } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: targetWin,
          data: { type: "preview-interact-ack", commandId: "wrong_cmd", ok: true, result: { spoof: "wrong-commandId" } },
        }),
      );
      // Legitimate ack from targetWin with matching commandId:
      window.dispatchEvent(
        new MessageEvent("message", {
          source: targetWin,
          data: { type: "preview-interact-ack", commandId: msg.commandId, ok: true, result: { clicked: "button.go" } },
        }),
      );
    });

    const previewAck = await executeClientCommand(
      "cmd_preview_ok",
      { type: "interact_preview", targetId: "cmp_demo", action: "click", selector: "button.go" },
      { router, pathname: "/b/board-1", delegatedTimeoutMs: 500, previewAckTimeoutMs: 300 },
    );
    expect(receivedMessages).toHaveLength(1);
    expect(receivedMessages[0]).toMatchObject({
      type: "stash:preview-interact",
      commandId: "cmd_preview_ok",
      channelId: "ch_demo_123",
      action: "click",
      selector: "button.go",
    });
    expect(previewAck.ok).toBe(true);
    expect(previewAck.result).toEqual({ clicked: "button.go" });

    // 4. ClientCommandBridge also handles direct stash:client-command events when CanvasHost is not mounted
    render(<ClientCommandBridge />);
    let directChrome = false;
    const onDirectChrome = () => {
      directChrome = true;
    };
    window.addEventListener("stash:chrome-updated", onDirectChrome);
    const directRes = await new Promise<{ ok: boolean }>((resolve) => {
      window.dispatchEvent(
        new CustomEvent("stash:client-command", {
          cancelable: true,
          detail: {
            commandId: "cmd_direct",
            command: { type: "activate_action", actionId: "chrome:refresh" },
            respond: resolve,
          },
        }),
      );
    });
    window.removeEventListener("stash:chrome-updated", onDirectChrome);
    expect(directChrome).toBe(true);
    expect(directRes.ok).toBe(true);

    hostDiv.remove();
  });

  it("rejects open redirects via navigate on both raw input and final resolved target", async () => {
    mockFetch({ "POST /api/agent/client-ack": () => json({ ok: true }) });
    const router = { push: vi.fn((href: string) => window.history.pushState({}, "", href)), back: vi.fn() };

    const badHrefs = [
      "/w/x//evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "/\r/evil.com",
      "/\x00/evil.com",
      "//evil.com",
      "/\\evil.com",
      "https://evil.com/phish",
      "javascript:alert(1)",
    ];
    for (const href of badHrefs) {
      const ack = await executeClientCommand("cmd_bad_nav", { type: "navigate", href }, { router, pathname: "/" });
      expect(ack, `href=${JSON.stringify(href)}`).toMatchObject({ ok: false, error: "Only in-app paths are allowed" });
    }
    expect(router.push).not.toHaveBeenCalled();

    // Legitimate in-app workspace path succeeds
    const goodAck = await executeClientCommand(
      "cmd_good_nav",
      { type: "navigate", href: "/w/ws1/b/board-1?q=warm" },
      { router, pathname: "/", navigationWaitMs: 0 },
    );
    expect(goodAck.ok).toBe(true);
    expect(router.push).toHaveBeenCalledWith("/b/board-1?q=warm");
  });

  it("buffers client_command events arriving before bridge mounts (capped at 16) and drains on registration", async () => {
    // Ensure no executor is registered
    const unregisterNone = registerClientCommandExecutor(null);
    unregisterNone();

    const commands = Array.from({ length: 18 }, (_, i) => ({
      type: "client_command" as const,
      commandId: `cmd_early_${i}`,
      command: { type: "close_modal" as const },
    }));

    // The run stays live while the bridge mounts: a finished run's queued commands are dropped instead (the server has
    // already settled them), which client-bridge-verify.test.tsx covers.
    const stream = controlledBody();
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/agent/chat": () => ndjson(stream.body),
    });
    let received = false;
    const onMarker = () => {
      received = true;
    };
    window.addEventListener("stash:workspace-mutated", onMarker);
    const sent = sendChat({ type: "library" }, "Run early commands", { surface: "library", selectedNodeIds: [], itemIds: [] });
    stream.push(JSON.stringify({ type: "start", conversationId: CONV_ID, runId: "r_early", model: "claude-opus-5-6" }));
    for (const c of commands) stream.push(JSON.stringify(c));
    // A later event with a visible side effect: once it has fired, every command before it has been received.
    stream.push(JSON.stringify({ type: "tool_result", callId: "call_marker", name: "create_board", ok: true, summary: "Created", error: null }));
    await vi.waitFor(() => expect(received).toBe(true));
    window.removeEventListener("stash:workspace-mutated", onMarker);

    const seen: string[] = [];
    const off = registerClientCommandExecutor((commandId) => {
      seen.push(commandId);
    });
    try {
      // Capped at 16: the oldest 2 (0, 1) were evicted, remaining 16 (2..17) drained in order
      expect(seen).toHaveLength(16);
      expect(seen[0]).toBe("cmd_early_2");
      expect(seen.at(-1)).toBe("cmd_early_17");
    } finally {
      off();
      stream.push(JSON.stringify({ type: "done", conversationId: CONV_ID, answer: "done" }));
      stream.close();
      await sent;
    }
  });
});

describe("5. maker/picks.ts role normalization & sync error visibility", () => {
  it("normalizes non-background server pick roles to component instead of silently dropping them", async () => {
    const parsed = parseServerPicks({
      picks: [
        { canvasId: "canvas-picks", itemId: "item-bg", part: null, role: "background", ord: 0, createdAt: "2026-12-01T00:00:00Z" },
        { canvasId: "canvas-picks", itemId: "item-pal", part: null, role: "palette", ord: 1, createdAt: "2026-12-01T00:00:00Z" },
        { canvasId: "canvas-picks", itemId: "item-lay", part: "hero", role: "layout", ord: 2, createdAt: "2026-12-01T00:00:00Z" },
        { canvasId: "canvas-picks", itemId: "item-mot", part: null, role: "motion", ord: 3, createdAt: "2026-12-01T00:00:00Z" },
      ],
    });
    expect(parsed).toEqual([
      { itemId: "item-bg", role: "background" },
      { itemId: "item-pal", role: "component" },
      { itemId: "item-lay", part: "hero", role: "component" },
      { itemId: "item-mot", role: "component" },
    ]);

    mockFetch({
      "GET /api/picks": () =>
        json({
          picks: [
            { canvasId: "canvas-picks", itemId: "item-1", part: null, role: "palette", ord: 0, createdAt: "2026-12-01T00:00:00Z" },
          ],
        }),
    });
    const hydrated = await hydratePicks("canvas-picks");
    expect(hydrated).toEqual([{ itemId: "item-1", role: "component" }]);
    expect(getPicks("canvas-picks")).toEqual([{ itemId: "item-1", role: "component" }]);
  });

  it("logs and surfaces failed server sync errors and clears them on subsequent success", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const syncErrors: Array<{ canvasId: string; operation: string; message: string }> = [];
    const onSyncErr = (ev: Event) => {
      syncErrors.push((ev as CustomEvent<{ canvasId: string; operation: string; message: string }>).detail);
    };
    window.addEventListener("stash:picks-sync-error", onSyncErr);

    mockFetch({
      "POST /api/picks": () => json({ error: "server error" }, 500),
      "GET /api/picks": () => json({ picks: [{ canvasId: "canvas-picks", itemId: "item-ok", part: null, role: "layout", ord: 0, createdAt: "2026-12-01T00:00:00Z" }] }),
    });

    addPick("canvas-picks", { itemId: "item-a", role: "component" });
    await waitFor(() => expect(getPicksSyncError("canvas-picks")).toContain("HTTP 500"));
    expect(warnSpy).toHaveBeenCalled();
    expect(syncErrors.at(-1)).toMatchObject({ canvasId: "canvas-picks", operation: "POST", message: "HTTP 500" });
    // Failed POST rolled back local state to previous snapshot
    expect(getPicks("canvas-picks")).toEqual([]);

    // Successful hydration clears the error
    await hydratePicks("canvas-picks");
    expect(getPicksSyncError("canvas-picks")).toBeNull();
    window.removeEventListener("stash:picks-sync-error", onSyncErr);
  });

  it("rolls back optimistic pick writes on !res.ok or fetch rejection and notifies listeners, without clobbering newer writes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    function PicksProbe() {
      const list = usePicks("canvas-picks");
      return <div data-testid="picks-probe">{list.map((p) => `${p.itemId}:${p.role}`).join(",")}</div>;
    }

    // Seed initial server-confirmed pick
    mockFetch({
      "POST /api/picks": () =>
        json({ picks: [{ canvasId: "canvas-picks", itemId: "item-1", part: null, role: "component", ord: 0, createdAt: "2026-12-01T00:00:00Z" }] }),
    });
    render(<PicksProbe />);
    act(() => {
      addPick("canvas-picks", { itemId: "item-1", role: "component" });
    });
    await waitFor(() => expect(screen.getByTestId("picks-probe").textContent).toBe("item-1:component"));

    // 1. Failed PATCH (fetch throws) rolls back role change and notifies usePicks listener
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network offline");
      }),
    );
    act(() => {
      setPickRole("canvas-picks", { itemId: "item-1", role: "component" }, "background");
    });
    await waitFor(() => expect(screen.getByTestId("picks-probe").textContent).toBe("item-1:component"));
    expect(getPicks("canvas-picks")).toEqual([{ itemId: "item-1", role: "component" }]);

    // 2. Failed DELETE (HTTP 500) rolls back removal and restores item-1
    mockFetch({ "DELETE /api/picks": () => json({ error: "boom" }, 500) });
    act(() => {
      removePick("canvas-picks", { itemId: "item-1", role: "component" });
    });
    await waitFor(() => expect(screen.getByTestId("picks-probe").textContent).toBe("item-1:component"));

    // 3. Concurrent newer write is NOT clobbered when an older write fails later
    let rejectFirst!: (err: Error) => void;
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        call += 1;
        if (call === 1) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve(
          json({
            picks: [
              { canvasId: "canvas-picks", itemId: "item-1", part: null, role: "component", ord: 0, createdAt: "2026-12-01T00:00:00Z" },
              { canvasId: "canvas-picks", itemId: "item-2", part: null, role: "component", ord: 1, createdAt: "2026-12-01T00:00:00Z" },
              { canvasId: "canvas-picks", itemId: "item-3", part: null, role: "background", ord: 2, createdAt: "2026-12-01T00:00:00Z" },
            ],
          }),
        );
      }),
    );
    act(() => {
      addPick("canvas-picks", { itemId: "item-2", role: "component" });
      addPick("canvas-picks", { itemId: "item-3", role: "background" });
    });
    await waitFor(() => expect(screen.getByTestId("picks-probe").textContent).toBe("item-1:component,item-2:component,item-3:background"));
    act(() => {
      rejectFirst(new Error("late failure"));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(getPicks("canvas-picks")).toHaveLength(3);
  });
});

describe("6. TOOL_LABELS & READ_ONLY_TOOLS in thread.ts", () => {
  it("defines labels for list_components and get_component, marks them read-only, and never uses the word nodes", () => {
    expect(TOOL_LABELS.list_components).toBe("List components");
    expect(TOOL_LABELS.get_component).toBe("Inspect component");
    expect(Object.values(TOOL_LABELS).join(" ")).not.toMatch(/\bnodes\b/);

    const steps = savedSteps({
      parts: [
        { kind: "tool", callId: "1", name: "list_components", status: "ok", summary: "3 components", error: null },
        { kind: "tool", callId: "2", name: "get_component", status: "ok", summary: "cmp_1", error: null },
        { kind: "tool", callId: "3", name: "create_component", status: "ok", summary: "cmp_2", error: null },
      ],
    });
    expect(steps).toEqual(["Create component: cmp_2"]);
  });
});

it("appends Ask text to the existing draft, carries it across a canvas visit and never sends on transfer", async () => {
  const { askWith } = await import("@/agent-ui/dock/Pictures");
  const f = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "GET /api/agent/models": () => json({ models: [] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => <QueryClientProvider client={client}>
    <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: null }}>
      <GlobalAgentDock />
    </AgentCapabilityProvider>
  </QueryClientProvider>;
  const view = render(tree());
  fireEvent.keyDown(document, { key: "a" });
  fireEvent.change(await screen.findByTestId("agent-composer"), { target: { value: "Previous draft" } });
  act(() => { expect(askWith({ text: "Iris", files: [] })).toBe(true); });
  expect(screen.getByTestId<HTMLTextAreaElement>("agent-composer").value).toBe("Previous draft\nIris");
  navState.pathname = "/motion/project-1";
  view.rerender(tree());
  expect(screen.queryByTestId("agent-composer")).toBeNull();
  expect(screen.queryByTestId("agent-pill")).toBeNull();
  navState.pathname = "/canvas/main";
  view.rerender(tree());
  expect(screen.queryByTestId("agent-pill")).toBeNull();
  navState.pathname = "/search";
  view.rerender(tree());
  expect((await screen.findByTestId<HTMLTextAreaElement>("agent-composer")).value).toBe("Previous draft\nIris");
  expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
});
