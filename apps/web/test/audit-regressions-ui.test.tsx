import { createRequire } from "node:module";
import { createCanvasDoc, listGroups, LOCAL, ops } from "@stash/doc";
import type { ComponentArtifact } from "@stash/schema";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeClientCommand } from "@/agent-ui/client-bridge-ui";
import { usePictures } from "@/agent-ui/dock/Pictures";
import { __resetAgentStores, getSession, resetSession, sendChat, takeLastChatReply } from "@/agent-ui/store";
import { CLIENT_COMMAND_EVENT, type ClientCommandEventDetail, type ClientCommandResponse } from "@/canvas/chrome-config";
import { interactWithPreview } from "@/canvas/client-command";
import { buildSandboxSrcDoc } from "@/genui/canvas/ComponentWidgetFrame";
import { renderHost, stubFetch } from "./canvas/helpers";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, opts?: object) => { window: Window & typeof globalThis };
};

afterEach(() => {
  cleanup();
  __resetAgentStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("web UI audit regressions", () => {
  it("C8: interactWithPreview resize awaits iframe ack before calling resizeNode or mutating iframe style", async () => {
    const host = document.createElement("div");
    const box = document.createElement("div");
    box.setAttribute("data-live-panel-id", "lp_1");
    const iframe = document.createElement("iframe");
    iframe.dataset.stashChannel = "ch_test";
    const postMessage = vi.fn((msg: { commandId: string }) => {
      queueMicrotask(() => {
        window.dispatchEvent(new MessageEvent("message", {
          data: {
            source: "stash-widget",
            type: "preview-interact-ack",
            commandId: msg.commandId,
            channelId: "ch_test",
            ok: false,
            error: "Selector .missing not found",
          },
          source: iframe.contentWindow,
        }));
      });
    });
    Object.defineProperty(iframe, "contentWindow", { value: { postMessage } });
    box.appendChild(iframe);
    host.appendChild(box);
    document.body.appendChild(host);
    try {
      const resizeNode = vi.fn(() => true);
      const res = await interactWithPreview(
        host,
        { type: "interact_preview", targetId: "lp_1", action: "resize", selector: ".missing", width: 520, height: 340 },
        { resizeNode, timeoutMs: 400 },
      );
      expect(res.ok).toBe(false);
      expect(resizeNode).not.toHaveBeenCalled();
      expect(iframe.style.width).toBe("");
      expect(iframe.style.height).toBe("");
    } finally {
      host.remove();
    }
  });

  it("C9: declarative widget reconciles DOM in place without detaching focused input", async () => {
    const artifact: ComponentArtifact = {
      id: "cmp_decl_focus",
      title: "Focus Widget",
      version: 1,
      runtime: "declarative",
      code: JSON.stringify({
        type: "card",
        title: "{{label}}",
        children: [{ type: "input", prop: "label" }],
      }),
      css: "",
      propsSchema: { type: "object", properties: { label: { type: "string", default: "Hello" } } },
      defaultProps: { label: "Hello" },
      sourceItemId: null,
      interactionModel: null,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    };
    const srcDoc = buildSandboxSrcDoc(artifact, { label: "Hello" }, { channelId: "ch_focus" });
    const dom = new JSDOM(srcDoc, { runScripts: "dangerously", pretendToBeVisual: true });
    try {
      const doc = dom.window.document;
      const input = doc.querySelector("input")!;
      expect(input).toBeTruthy();
      input.focus();
      expect(doc.activeElement).toBe(input);
      input.value = "Hello World";
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      // Same DOM node remains connected and focused; title updated in place.
      expect(doc.querySelector("input")).toBe(input);
      expect(doc.activeElement).toBe(input);
      expect(doc.querySelector("h3")?.textContent).toBe("Hello World");
    } finally {
      dom.window.close();
    }
  });

  it("C11: sendChat + takeLastChatReply returns the completed run's turn even after switching chats", async () => {
    const scope = { type: "canvas" as const, canvasId: "c_planner" };
    const convId = "c_0123456789abcdef0123456789abcdef";
    const stream = new ReadableStream({
      start(ctl) {
        const enc = new TextEncoder();
        const push = (o: unknown) => ctl.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
        push({ type: "start", conversationId: convId, runId: "r_1", model: "claude-opus-5-6" });
        push({ type: "tool_call", callId: "tc1", name: "view_items", input: { ids: ["it_1"] } });
        push({ type: "tool_result", callId: "tc1", name: "view_items", ok: true, summary: "viewed" });
        push({ type: "text", text: "Built version 2." });
        push({ type: "done", conversationId: convId, answer: "Built version 2.", toolCalls: 1, toolErrors: 0, failedTools: [] });
        ctl.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/api/agent/chat")) {
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      return Response.json({ conversations: [], references: [] });
    }));
    const end = await sendChat(scope, "Build site", { surface: "canvas", selectedNodeIds: ["f1"], itemIds: [] });
    expect(end).toBe("ended");
    // User switches to a fresh conversation before SitePlanner inspects the build outcome.
    resetSession(scope);
    expect(getSession(scope).turns).toEqual([]);
    const reply = takeLastChatReply(scope);
    expect(reply?.role).toBe("assistant");
    expect(reply?.status).toBe("done");
    expect(reply?.parts.some((p) => p.kind === "tool" && p.name === "view_items" && p.status === "ok")).toBe(true);
  });

  it("C12: non-canvas preview interaction ignores desktop site preview iframes and never mutates their styles", async () => {
    const editor = document.createElement("div");
    editor.setAttribute("data-testid", "site-editor");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-testid", "site-preview-desktop");
    Object.defineProperty(iframe, "getBoundingClientRect", {
      value: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 }),
    });
    editor.appendChild(iframe);
    document.body.appendChild(editor);
    try {
      const res = await executeClientCommand(
        "cmd_site_resize",
        { type: "interact_preview", action: "resize", width: 420, height: 300 },
        { router: { push: () => {}, back: () => {} }, pathname: "/canvas/c1", previewAckTimeoutMs: 50 },
      );
      expect(res.ok).toBe(false);
      expect(iframe.style.width).toBe("");
      expect(iframe.style.height).toBe("");
    } finally {
      editor.remove();
    }
  });

  it("C1: CanvasHost macro steps use updated working selection across focus-nodes -> delete", async () => {
    const doc = createCanvasDoc();
    const cache = { title: "Card", colors: [], aspect: 1, cover: null };
    const id1 = ops.placeItem(doc, { itemId: "it_1", itemKind: "image", x: 0, y: 0, cache }, LOCAL);
    const id2 = ops.placeItem(doc, { itemId: "it_2", itemKind: "image", x: 400, y: 0, cache }, LOCAL);

    let loadedChrome = false;
    stubFetch({}, (url, init) => {
      if ((!init?.method || init.method === "GET") && url.startsWith("/api/chrome")) {
        loadedChrome = true;
        return Response.json({
          config: {
            version: 1,
            tools: [{
              id: "macro-focus-delete",
              name: "Focus and Delete Second",
              icon: "sparkles",
              placement: "rail",
              order: 30,
              action: {
                kind: "macro",
                steps: [
                  { command: "focus-nodes", args: { ids: [id2] } },
                  { command: "delete" },
                ],
              },
            }],
          },
        });
      }
      return null;
    });

    const { getByTestId } = renderHost(doc);
    await waitFor(() => expect(loadedChrome).toBe(true));
    // Select id1 first so a stale React closure would delete id1 instead of id2.
    fireEvent.pointerDown(getByTestId(`canvas-node-${id1}`), { button: 0 });
    fireEvent.pointerUp(getByTestId(`canvas-node-${id1}`), { button: 0 });

    const res = await act(async () => new Promise<ClientCommandResponse>((resolve) => {
      const detail: ClientCommandEventDetail = {
        commandId: "cmd_macro_c1",
        command: { type: "activate_action", actionId: "macro-focus-delete" },
        respond: resolve,
      };
      window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, { detail }));
    }));
    expect(res.ok).toBe(true);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([id1]);
  });

  it("CanvasHost macros abort on failed focus-nodes, read live Yjs across duplicate -> lock -> delete, and Group/Lock button clicks work", async () => {
    const doc = createCanvasDoc();
    const cache = { title: "Card", colors: [], aspect: 1, cover: null };
    const id1 = ops.placeItem(doc, { itemId: "it_1", itemKind: "image", x: 0, y: 0, cache }, LOCAL);
    const id2 = ops.placeItem(doc, { itemId: "it_2", itemKind: "image", x: 400, y: 0, cache }, LOCAL);

    let loadedChrome = false;
    stubFetch({}, (url, init) => {
      if ((!init?.method || init.method === "GET") && url.startsWith("/api/chrome")) {
        loadedChrome = true;
        return Response.json({
          config: {
            version: 1,
            tools: [
              {
                id: "builtin-lock",
                name: "Lock",
                icon: "lock",
                placement: "rail",
                order: 29,
                action: { kind: "builtin", ref: "lock" },
              },
              {
                id: "macro-missing-focus",
                name: "Missing Focus Then Delete",
                icon: "sparkles",
                placement: "rail",
                order: 30,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "focus-nodes", args: { ids: ["does-not-exist"] } },
                    { command: "delete" },
                  ],
                },
              },
              {
                id: "macro-dup-lock-delete",
                name: "Duplicate Lock Delete",
                icon: "sparkles",
                placement: "rail",
                order: 31,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "duplicate" },
                    { command: "lock" },
                    { command: "delete" },
                  ],
                },
              },
            ],
          },
        });
      }
      return null;
    });

    const { getByRole, getByTestId } = renderHost(doc);
    await waitFor(() => expect(loadedChrome).toBe(true));

    // Select id1, then run a macro whose focus-nodes fails: must abort and keep id1 intact.
    fireEvent.pointerDown(getByTestId(`canvas-node-${id1}`), { button: 0 });
    fireEvent.pointerUp(getByTestId(`canvas-node-${id1}`), { button: 0 });
    const failedFocus = await act(async () => new Promise<ClientCommandResponse>((resolve) => {
      window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, {
        detail: { commandId: "cmd_missing_focus", command: { type: "activate_action", actionId: "macro-missing-focus" }, respond: resolve },
      }));
    }));
    expect(failedFocus.ok).toBe(false);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([id1, id2]);

    // Duplicate -> Lock -> Delete must lock the newly duplicated node from live Yjs and refuse to delete it.
    const dupLockDel = await act(async () => new Promise<ClientCommandResponse>((resolve) => {
      window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, {
        detail: { commandId: "cmd_dup_lock_del", command: { type: "activate_action", actionId: "macro-dup-lock-delete" }, respond: resolve },
      }));
    }));
    expect(dupLockDel.ok).toBe(true);
    const afterDup = ops.listItemNodes(doc);
    expect(afterDup).toHaveLength(3);
    const dupNode = afterDup.find((n) => n.id !== id1 && n.id !== id2);
    expect(dupNode?.locked).toBe(true);

    // Click toolbar Lock and SelectionTools Group buttons with real MouseEvents (never pass MouseEvent as ids).
    fireEvent.pointerDown(getByTestId(`canvas-node-${id1}`), { button: 0 });
    fireEvent.pointerUp(getByTestId(`canvas-node-${id1}`), { button: 0 });
    fireEvent.click(getByTestId("canvas-tool-lock"));
    expect(ops.listItemNodes(doc).find((n) => n.id === id1)?.locked).toBe(true);
    fireEvent.click(getByTestId("canvas-tool-lock"));
    expect(ops.listItemNodes(doc).find((n) => n.id === id1)?.locked).toBe(false);

    fireEvent.pointerDown(getByTestId(`canvas-node-${id2}`), { button: 0, shiftKey: true });
    fireEvent.pointerUp(getByTestId(`canvas-node-${id2}`), { button: 0, shiftKey: true });

    fireEvent.click(getByRole("button", { name: "Group" }));
    expect(listGroups(doc)).toHaveLength(1);
  });

  it("usePictures.sent(sentIds) removes only sent attachment ids and keeps unsent or still-uploading files", async () => {
    let resolveSecond!: (res: Response) => void;
    let uploads = 0;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/agent/attachments") && init?.method === "POST") {
        uploads++;
        if (uploads === 1) return Promise.resolve(Response.json({ attachmentId: "att_first" }));
        return new Promise<Response>((r) => { resolveSecond = r; });
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    }));

    let api!: ReturnType<typeof usePictures>;
    function Harness() {
      api = usePictures();
      return <div data-testid="pic-count">{api.entries.length}</div>;
    }
    render(<Harness />);

    const f1 = new File([new Uint8Array([1, 2, 3])], "one.png", { type: "image/png" });
    const f2 = new File([new Uint8Array([4, 5, 6])], "two.png", { type: "image/png" });
    act(() => api.add([f1, f2]));
    await waitFor(() => expect(api.ready.map((p) => p.id)).toEqual(["att_first"]));
    expect(api.entries).toHaveLength(2);
    expect(api.blocked).toBe(true);

    // Marking only att_first as sent preserves f2 (still uploading).
    act(() => api.sent(["att_first"]));
    expect(api.entries).toHaveLength(1);
    expect(api.entries[0]?.file).toBe(f2);

    // Once f2 finishes uploading, it becomes ready and is never lost.
    resolveSecond(Response.json({ attachmentId: "att_second" }));
    await waitFor(() => expect(api.ready.map((p) => p.id)).toEqual(["att_second"]));
    expect(api.blocked).toBe(false);
  });
});
