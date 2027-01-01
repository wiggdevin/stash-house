import { createCanvasDoc, listCards } from "@stash/doc";
import {
  DEFAULT_CANVAS_TOOLS as SCHEMA_DEFAULT_CANVAS_TOOLS,
  DEFAULT_CHROME_CONFIG as SCHEMA_DEFAULT_CHROME_CONFIG,
  isBuiltInToolDef as schemaIsBuiltInToolDef,
  normalizeBuiltInRef as schemaNormalizeBuiltInRef,
  resolveChromeConfig as schemaResolveChromeConfig,
  type CanvasChromeConfig,
  type ClientCommand,
} from "@stash/schema";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_COMMAND_EVENT,
  DEFAULT_CANVAS_TOOLS,
  DEFAULT_CHROME_CONFIG,
  isBuiltInToolDef,
  matchesToolShortcut,
  normalizeBuiltInRef,
  resolveChromeConfig,
  useCanvasChrome,
  type ClientCommandEventDetail,
  type ClientCommandResponse,
} from "@/canvas/chrome-config";
import { interactWithPreview } from "@/canvas/client-command";
import { renderHost, stubFetch } from "./helpers";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({
  CanvasAgentLayer: () => null,
}));

function dispatchClientCommand(command: ClientCommand, commandId = "cmd_test_1"): Promise<ClientCommandResponse> {
  return new Promise((resolve) => {
    const detail: ClientCommandEventDetail = { commandId, command, respond: resolve };
    window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, { detail }));
  });
}

beforeEach(() => {
  stubFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("interactWithPreview verified postMessage ack", () => {
  it("returns ok: false with 'No matching preview mounted' when no preview exists or only bare unrelated iframes exist", async () => {
    const host = document.createElement("div");
    const bareIframe = document.createElement("iframe");
    host.appendChild(bareIframe);
    document.body.appendChild(host);
    try {
      const res = await interactWithPreview(host, {
        type: "interact_preview",
        action: "click",
        selector: "button",
      });
      expect(res).toEqual({ ok: false, error: "No matching preview mounted" });

      const missingTarget = await interactWithPreview(host, {
        type: "interact_preview",
        targetId: "lp_missing",
        action: "resize",
        width: 400,
        height: 300,
      });
      expect(missingTarget).toEqual({ ok: false, error: "No matching preview mounted" });
    } finally {
      host.remove();
    }
  });

  it("posts stash:preview-interact with unique commandId & channelId and resolves ok: true only on matching ev.source preview-interact-ack", async () => {
    const host = document.createElement("div");
    const panel = document.createElement("div");
    panel.setAttribute("data-live-panel-id", "lp_1");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("data-stash-preview", "widget");
    iframe.setAttribute("data-stash-channel", "ch_canvas_1");
    panel.appendChild(iframe);
    host.appendChild(panel);
    document.body.appendChild(host);

    const targetWin = iframe.contentWindow!;
    const posted: Array<Record<string, unknown>> = [];
    vi.spyOn(targetWin, "postMessage").mockImplementation((data: Record<string, unknown>) => {
      posted.push(data);
      queueMicrotask(() => {
        // Spoofed ack with null source must be ignored
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              source: "stash-widget",
              type: "preview-interact-ack",
              commandId: data.commandId,
              ok: false,
              error: "spoofed",
            },
          }),
        );
        // Legitimate ack from targetWin
        window.dispatchEvent(
          new MessageEvent("message", {
            source: targetWin,
            data: {
              source: "stash-widget",
              type: "preview-interact-ack",
              commandId: data.commandId,
              ok: true,
              tagName: "BUTTON",
            },
          }),
        );
      });
    });

    try {
      const res = await interactWithPreview(host, {
        type: "interact_preview",
        targetId: "lp_1",
        action: "click",
        selector: "#cta",
      });
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({
        type: "stash:preview-interact",
        channelId: "ch_canvas_1",
        action: "click",
        selector: "#cta",
      });
      expect(typeof posted[0]!.commandId).toBe("string");
      expect((posted[0]!.commandId as string).length).toBeGreaterThan(0);
      expect(res).toEqual({
        ok: true,
        result: {
          action: "click",
          targetId: "lp_1",
          selector: "#cta",
          tagName: "BUTTON",
          via: "iframe-postMessage",
        },
      });
    } finally {
      host.remove();
    }
  });

  it("returns ok: false when iframe acknowledges with ok: false or never acknowledges before timeout", async () => {
    const host = document.createElement("div");
    const panel = document.createElement("div");
    panel.setAttribute("data-live-panel-id", "lp_2");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("data-stash-preview", "widget");
    iframe.setAttribute("data-stash-channel", "ch_canvas_2");
    panel.appendChild(iframe);
    host.appendChild(panel);
    document.body.appendChild(host);

    const targetWin = iframe.contentWindow!;
    try {
      // Case 1: iframe replies ok: false
      const postSpy = vi.spyOn(targetWin, "postMessage").mockImplementation((data: Record<string, unknown>) => {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: targetWin,
              data: {
                source: "stash-widget",
                type: "preview-interact-ack",
                commandId: data.commandId,
                ok: false,
                error: "Selector not found: #missing",
              },
            }),
          );
        });
      });
      const failed = await interactWithPreview(
        host,
        { type: "interact_preview", targetId: "lp_2", action: "click", selector: "#missing" },
        { timeoutMs: 80 },
      );
      expect(failed).toEqual({ ok: false, error: "Selector not found: #missing" });

      // Case 2: silent iframe never acknowledges -> MUST NOT blindly return ok: true
      postSpy.mockImplementation(() => {});
      const timedOut = await interactWithPreview(
        host,
        { type: "interact_preview", targetId: "lp_2", action: "click", selector: "#cta" },
        { timeoutMs: 40 },
      );
      expect(timedOut.ok).toBe(false);
      expect(timedOut.error).toMatch(/did not acknowledge/i);
    } finally {
      host.remove();
    }
  });
});

describe("Declarative Canvas Chrome fixes (chrome-config & CanvasHost)", () => {
  const customConfig: CanvasChromeConfig = {
    version: 1,
    tools: [
      {
        id: "quick-note",
        name: "Quick note",
        icon: "sticky-note",
        placement: "sidebar",
        order: 20,
        shortcut: "Cmd+Shift+K",
        action: { kind: "macro", steps: [{ command: "add-note" }] },
      },
      {
        id: "tray-checklist",
        name: "Tray checklist",
        icon: "list-checks",
        placement: "tray",
        order: 21,
        shortcut: "N",
        action: { kind: "macro", steps: [{ command: "add-checklist" }] },
      },
    ],
  };

  it("matches tool shortcuts across single keys and modifier combinations", () => {
    expect(matchesToolShortcut("N", { key: "n", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe(true);
    expect(matchesToolShortcut("N", { key: "N", metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    expect(matchesToolShortcut("Cmd+Shift+K", { key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(true);
    expect(matchesToolShortcut("⇧⌘L", { key: "l", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true })).toBe(true);
    expect(matchesToolShortcut("Alt+P", { key: "p", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe(true);
    expect(matchesToolShortcut("Alt+P", { key: "p", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
  });

  it("re-exports canonical chrome definitions from @stash/schema without local duplication", () => {
    expect(DEFAULT_CANVAS_TOOLS).toBe(SCHEMA_DEFAULT_CANVAS_TOOLS);
    expect(DEFAULT_CHROME_CONFIG).toBe(SCHEMA_DEFAULT_CHROME_CONFIG);
    expect(normalizeBuiltInRef).toBe(schemaNormalizeBuiltInRef);
    expect(isBuiltInToolDef).toBe(schemaIsBuiltInToolDef);
    expect(resolveChromeConfig).toBe(schemaResolveChromeConfig);
  });

  it("resetChrome() refreshes to workspace default fallback and throws on !res.ok without wiping local state", async () => {
    let canvasOverride: CanvasChromeConfig | null = {
      version: 1,
      tools: [
        {
          id: "canvas-only",
          name: "Canvas only",
          icon: "star",
          placement: "rail",
          order: 25,
          action: { kind: "macro", steps: [{ command: "add-note" }] },
        },
      ],
    };
    let defaultWorkspaceConfig: CanvasChromeConfig | null = customConfig;
    let failDelete = false;
    const deleteCalls: string[] = [];

    stubFetch({}, (url, init) => {
      if (init?.method === "DELETE" && url.startsWith("/api/chrome")) {
        deleteCalls.push(url);
        if (failDelete) return Response.json({ error: "server failure" }, { status: 500 });
        if (url === "/api/chrome?scope=canvas:canvas-a") canvasOverride = null;
        if (url === "/api/chrome?scope=default") defaultWorkspaceConfig = null;
        return Response.json({ ok: true });
      }
      if (url === "/api/chrome?scope=canvas:canvas-a") {
        return Response.json({ config: canvasOverride });
      }
      if (url === "/api/chrome?scope=default") {
        return Response.json({ config: defaultWorkspaceConfig });
      }
      return null;
    });

    const { result } = renderHook(() => useCanvasChrome("canvas-a"));
    await waitFor(() => {
      expect(result.current.railTools.some((t) => t.id === "canvas-only")).toBe(true);
    });

    // 1. Failed DELETE throws and preserves current state (no state change on error)
    failDelete = true;
    await expect(result.current.resetChrome()).rejects.toThrow(/500/);
    expect(result.current.railTools.some((t) => t.id === "canvas-only")).toBe(true);

    // 2. Successful canvas reset deletes ONLY canvas:canvas-a and falls back to custom workspace "default" config
    failDelete = false;
    await act(async () => {
      await result.current.resetChrome();
    });
    expect(deleteCalls).toEqual(["/api/chrome?scope=canvas:canvas-a", "/api/chrome?scope=canvas:canvas-a"]);
    expect(result.current.railTools.some((t) => t.id === "canvas-only")).toBe(false);
    expect(result.current.sidebarTools.map((t) => t.id)).toEqual(["quick-note"]);
    expect(result.current.trayTools.map((t) => t.id)).toEqual(["tray-checklist"]);
    expect(result.current.isCustomized).toBe(true);

    // 3. Explicitly resetting default scope clears default and falls back to DEFAULT_CHROME_CONFIG
    await act(async () => {
      await result.current.resetChrome("default");
    });
    expect(deleteCalls.at(-1)).toBe("/api/chrome?scope=default");
    expect(result.current.sidebarTools).toEqual([]);
    expect(result.current.isCustomized).toBe(false);
  });

  it("prevents infinite recursion in self-calling and mutually-recursive toolbar macros and validates command args", async () => {
    const recursiveConfig: CanvasChromeConfig = {
      version: 1,
      tools: [
        {
          id: "self-loop",
          name: "Self loop",
          icon: "zap",
          placement: "rail",
          order: 30,
          action: {
            kind: "macro",
            steps: [
              { command: "add-note" },
              { command: "command", args: { command: { type: "activate_action", actionId: "self-loop" } } },
            ],
          },
        },
        {
          id: "ping-macro",
          name: "Ping",
          icon: "zap",
          placement: "rail",
          order: 31,
          action: {
            kind: "macro",
            steps: [{ command: "command", args: { command: { type: "activate_action", actionId: "pong-macro" } } }],
          },
        },
        {
          id: "pong-macro",
          name: "Pong",
          icon: "zap",
          placement: "rail",
          order: 32,
          action: {
            kind: "macro",
            steps: [{ command: "command", args: { command: { type: "activate_action", actionId: "ping-macro" } } }],
          },
        },
        {
          id: "bad-cmd-macro",
          name: "Bad command",
          icon: "zap",
          placement: "rail",
          order: 33,
          action: {
            kind: "macro",
            steps: [{ command: "command", args: { command: { type: "totally_invalid_command" } } }],
          },
        },
      ],
    };

    stubFetch({}, (url, init) => {
      if ((!init?.method || init.method === "GET") && url === "/api/chrome?scope=canvas:test") {
        return Response.json({ config: recursiveConfig });
      }
      if ((!init?.method || init.method === "GET") && url.startsWith("/api/chrome")) {
        return Response.json({ config: null });
      }
      return null;
    });

    const doc = createCanvasDoc();
    renderHost(doc);
    await waitFor(() => expect(screen.getByTestId("custom-tool-self-loop")).toBeTruthy());

    // Self-calling macro executes add-note ONCE and terminates cleanly instead of hanging
    const selfRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "self-loop" }, "cmd_self_loop"),
    );
    expect(selfRes.ok).toBe(true);
    expect(listCards(doc).filter((c) => c.cardKind === "note")).toHaveLength(1);

    // Mutually recursive macros terminate cleanly
    const pingRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "ping-macro" }, "cmd_ping_pong"),
    );
    expect(pingRes.ok).toBe(true);

    // Malformed args.command rejected cleanly by ClientCommandSchema.safeParse and propagates failure
    const badRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "bad-cmd-macro" }, "cmd_bad_macro"),
    );
    expect(badRes.ok).toBe(false);
  });

  it("resetChrome() on a canvas ONLY deletes canvas:<id> and NEVER deletes shared default scope, while exposing trayTools & sidebarTools", async () => {
    const deleteCalls: string[] = [];
    stubFetch({}, (url, init) => {
      if (init?.method === "DELETE" && url.startsWith("/api/chrome")) {
        deleteCalls.push(url);
        return Response.json({ ok: true });
      }
      if (url === "/api/chrome?scope=canvas:canvas-a") {
        return Response.json({ config: null });
      }
      if (url === "/api/chrome?scope=default") {
        return Response.json({ config: customConfig });
      }
      return null;
    });

    const { result } = renderHook(() => useCanvasChrome("canvas-a"));
    await waitFor(() => {
      expect(result.current.sidebarTools.map((t) => t.id)).toEqual(["quick-note"]);
      expect(result.current.trayTools.map((t) => t.id)).toEqual(["tray-checklist"]);
    });

    // Resetting while on canvas-a (even though loaded from default!) must ONLY delete canvas:canvas-a
    await act(async () => {
      await result.current.resetChrome();
    });
    expect(deleteCalls).toEqual(["/api/chrome?scope=canvas:canvas-a"]);
    expect(deleteCalls).not.toContain("/api/chrome?scope=default");

    // Explicitly resetting default scope deletes scope=default
    await act(async () => {
      await result.current.resetChrome("default");
    });
    expect(deleteCalls).toEqual(["/api/chrome?scope=canvas:canvas-a", "/api/chrome?scope=default"]);
  });

  it("handles chrome:refresh via activate_action, fires custom tool shortcuts outside inputs, and renders sidebarTools & trayTools", async () => {
    let chromeGetCount = 0;
    let activeConfig: CanvasChromeConfig | null = null;
    stubFetch({}, (url, init) => {
      if ((!init?.method || init.method === "GET") && url.startsWith("/api/chrome")) {
        chromeGetCount += 1;
        if (url === "/api/chrome?scope=canvas:test") {
          return Response.json({ config: activeConfig });
        }
        return Response.json({ config: null });
      }
      return null;
    });

    const doc = createCanvasDoc();
    renderHost(doc);
    await waitFor(() => expect(chromeGetCount).toBeGreaterThanOrEqual(1));

    // 1. Update server chrome config and dispatch activate_action chrome:refresh
    activeConfig = customConfig;
    const countBefore = chromeGetCount;
    const refreshRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "chrome:refresh" }, "cmd_refresh"),
    );
    expect(refreshRes.ok).toBe(true);
    await waitFor(() => expect(chromeGetCount).toBeGreaterThan(countBefore));

    // 2. When sidebar is closed, sidebarTools & trayTools are reachable in the More overflow menu
    fireEvent.click(screen.getByTestId("canvas-tool-more"));
    expect(screen.getByTestId("custom-tool-quick-note")).toBeTruthy();
    expect(screen.getByTestId("custom-tool-tray-checklist")).toBeTruthy();
    fireEvent.click(screen.getByTestId("custom-tool-quick-note"));
    await waitFor(() => expect(listCards(doc).some((c) => c.cardKind === "note")).toBe(true));

    // 3. When sidebar is open, sidebarTools & trayTools render in the sidebar toolbar strip
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    const sidebarBar = await screen.findByTestId("canvas-sidebar-tools");
    expect(sidebarBar.querySelector('[data-testid="custom-tool-quick-note"]')).toBeTruthy();
    expect(sidebarBar.querySelector('[data-testid="custom-tool-tray-checklist"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-sidebar-close"));

    // 4. Keyboard shortcut invokes custom tool when focus is on canvas host
    const host = screen.getByTestId("canvas-host");
    const countBeforeShortcut = listCards(doc).length;
    fireEvent.keyDown(host, { key: "n" });
    await waitFor(() => expect(listCards(doc).length).toBe(countBeforeShortcut + 1));
    expect(listCards(doc).some((c) => c.cardKind === "checklist")).toBe(true);

    // 5. Keyboard shortcut is IGNORED when focus is inside an input, textarea, or contenteditable
    const countBeforeInput = listCards(doc).length;
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    host.append(input, textarea, editable);
    try {
      fireEvent.keyDown(input, { key: "n" });
      fireEvent.keyDown(textarea, { key: "n" });
      fireEvent.keyDown(editable, { key: "n" });
      expect(listCards(doc).length).toBe(countBeforeInput);
    } finally {
      input.remove();
      textarea.remove();
      editable.remove();
    }
  });

  it("propagates missing macro steps, failed embedded client-commands, and allows sequential tool reuse", async () => {
    const cfg: CanvasChromeConfig = {
      version: 1,
      tools: [
        {
          id: "add-one",
          name: "Add one",
          icon: "sticky-note",
          placement: "sidebar",
          order: 10,
          action: { kind: "macro", steps: [{ command: "add-note" }] },
        },
        {
          id: "reuse-twice",
          name: "Reuse twice",
          icon: "sticky-note",
          placement: "sidebar",
          order: 11,
          action: { kind: "macro", steps: [{ command: "add-one" }, { command: "add-one" }] },
        },
        {
          id: "missing-step",
          name: "Missing step",
          icon: "sticky-note",
          placement: "sidebar",
          order: 12,
          action: { kind: "macro", steps: [{ command: "does-not-exist" }] },
        },
        {
          id: "bad-embedded",
          name: "Bad embedded",
          icon: "sticky-note",
          placement: "sidebar",
          order: 13,
          action: {
            kind: "macro",
            steps: [{
              command: "client-command",
              args: { command: { type: "activate_action", actionId: "unknown-nested-action" } },
            }],
          },
        },
      ],
    };
    stubFetch({}, (url, init) => {
      if ((!init?.method || init.method === "GET") && url.startsWith("/api/chrome")) {
        return Response.json({ config: url === "/api/chrome?scope=canvas:test" ? cfg : null });
      }
      return null;
    });
    const doc = createCanvasDoc();
    renderHost(doc);
    await waitFor(() => expect(screen.getByTestId("canvas-host")).toBeTruthy());

    const reuseRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "reuse-twice" }, "cmd_reuse"),
    );
    expect(reuseRes.ok).toBe(true);
    expect(listCards(doc).filter((c) => c.cardKind === "note")).toHaveLength(2);

    const missingRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "missing-step" }, "cmd_missing"),
    );
    expect(missingRes.ok).toBe(false);

    const badEmbedRes = await act(async () =>
      dispatchClientCommand({ type: "activate_action", actionId: "bad-embedded" }, "cmd_embed"),
    );
    expect(badEmbedRes.ok).toBe(false);
  });

  it("scrolls nested same-origin iframe elements using their owner window HTMLElement constructor", async () => {
    const host = document.createElement("div");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-live-panel-id", "lp_crosswin");
    host.appendChild(iframe);
    document.body.appendChild(host);
    try {
      const idoc = iframe.contentDocument!;
      idoc.body.innerHTML = '<div id="scroller" style="overflow:auto;height:100px">x</div>';
      const scroller = idoc.getElementById("scroller")!;
      let scrolledTo: unknown = null;
      Object.defineProperty(scroller, "scrollTo", {
        value: (opts: unknown) => { scrolledTo = opts; },
        configurable: true,
      });
      // Force cross-realm constructor check by overriding parent HTMLElement prototype mismatch
      const winScroll = vi.fn();
      Object.defineProperty(iframe.contentWindow!, "scrollTo", { value: winScroll, configurable: true });
      const res = await interactWithPreview(host, {
        type: "interact_preview",
        targetId: "lp_crosswin",
        action: "scroll",
        selector: "#scroller",
        x: 12,
        y: 34,
      });
      expect(res.ok).toBe(true);
      expect(scrolledTo).toEqual({ left: 12, top: 34 });
    } finally {
      host.remove();
    }
  });
});
