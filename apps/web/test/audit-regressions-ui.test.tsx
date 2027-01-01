import { createRequire } from "node:module";
import { createCanvasDoc, listGroups, listLivePanels, LOCAL, ops, setLocked } from "@stash/doc";
import type { ComponentArtifact } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeClientCommand } from "@/agent-ui/client-bridge-ui";
import { usePictures } from "@/agent-ui/dock/Pictures";
import { __resetAgentStores, getSession, resetSession, sendChat, takeLastChatReply } from "@/agent-ui/store";
import { CLIENT_COMMAND_EVENT, type ClientCommandEventDetail, type ClientCommandResponse } from "@/canvas/chrome-config";
import { interactWithPreview } from "@/canvas/client-command";
import { buildSandboxSrcDoc, ComponentWidgetFrame } from "@/genui/canvas/ComponentWidgetFrame";
import { renderHost, stubFetch } from "./canvas/helpers";
import { fixture, json, mockFetch, ndjson } from "./agent/ui/helpers";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, opts?: object) => { window: Window & typeof globalThis };
};

afterEach(() => {
  cleanup();
  __resetAgentStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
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

      // Concurrent resize acks arriving out of order must not let older width 500 overwrite newer width 700.
      const pendingAcks: Array<{ id: string }> = [];
      postMessage.mockImplementation((msg: { commandId: string }) => {
        pendingAcks.push({ id: msg.commandId });
      });
      const rOld = interactWithPreview(host, { type: "interact_preview", targetId: "lp_1", action: "resize", width: 500 }, { resizeNode, timeoutMs: 400 });
      const rNew = interactWithPreview(host, { type: "interact_preview", targetId: "lp_1", action: "resize", width: 700 }, { resizeNode, timeoutMs: 400 });
      expect(pendingAcks).toHaveLength(2);
      const sendAck = (id: string) => window.dispatchEvent(new MessageEvent("message", {
        data: { source: "stash-widget", type: "preview-interact-ack", commandId: id, channelId: "ch_test", ok: true },
        source: iframe.contentWindow,
      }));
      sendAck(pendingAcks[1]!.id);
      expect((await rNew).ok).toBe(true);
      sendAck(pendingAcks[0]!.id);
      expect((await rOld).ok).toBe(false);
      expect(resizeNode).toHaveBeenCalledTimes(1);
      expect(resizeNode).toHaveBeenLastCalledWith("lp_1", 700, undefined);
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

  it("CanvasHost macros abort on failed new-frame, propagate explode/detach selection, and pin-widget targets new frame", async () => {
    const doc = createCanvasDoc();
    const siteItem = {
      ...FIXTURES["site-template"],
      id: "it_explodable",
      title: "Studio Site",
      canvas: { ...FIXTURES["site-template"].canvas, explodable: true, parts: ["palette"] },
    };
    const cache = { title: siteItem.title, width: 320, height: 240, cover: null };
    const id1 = ops.placeItem(doc, { itemId: siteItem.id, itemKind: "site-template", x: 0, y: 0, cache }, LOCAL);

    let loadedChrome = false;
    stubFetch({ [siteItem.id]: siteItem }, (url, init) => {
      if ((!init?.method || init.method === "GET") && url.startsWith("/api/chrome")) {
        loadedChrome = true;
        return Response.json({
          config: {
            version: 1,
            tools: [
              {
                id: "macro-bad-frame",
                name: "Bad Frame Then Delete",
                icon: "sparkles",
                placement: "rail",
                order: 30,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "focus-nodes", args: { ids: [id1] } },
                    { command: "new-frame", args: { makeType: "ad" } },
                    { command: "delete" },
                  ],
                },
              },
              {
                id: "macro-dup-explode-lock",
                name: "Duplicate Explode Lock",
                icon: "sparkles",
                placement: "rail",
                order: 31,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "focus-nodes", args: { ids: [id1] } },
                    { command: "duplicate" },
                    { command: "explode" },
                    { command: "lock" },
                  ],
                },
              },
              {
                id: "macro-detach-lock",
                name: "Detach Then Lock",
                icon: "sparkles",
                placement: "rail",
                order: 32,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "detach" },
                    { command: "lock" },
                  ],
                },
              },
              {
                id: "macro-frame-pin",
                name: "New Frame Then Pin Widget",
                icon: "sparkles",
                placement: "rail",
                order: 33,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "new-frame", args: { makeType: "board", presetId: "board-free" } },
                    { command: "pin-widget", args: { artifactId: "cmp_demo", title: "Demo" } },
                  ],
                },
              },
              {
                id: "new-frame",
                name: "Shadow Prompt Named new-frame",
                icon: "sparkles",
                placement: "more",
                order: 34,
                action: { kind: "prompt", prompt: "Should never run when builtin new-frame fails" },
              },
              {
                id: "my-duplicate",
                name: "Alias Duplicate",
                icon: "sparkles",
                placement: "more",
                order: 35,
                action: { kind: "builtin", ref: "duplicate" },
              },
              {
                id: "macro-alias-dup",
                name: "Use Builtin Alias",
                icon: "sparkles",
                placement: "rail",
                order: 36,
                action: { kind: "macro", steps: [{ command: "focus-nodes", args: { ids: [id1] } }, { command: "my-duplicate" }] },
              },
              {
                id: "macro-bad-motion-delete",
                name: "Bad Motion Then Delete",
                icon: "sparkles",
                placement: "rail",
                order: 37,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "focus-nodes", args: { ids: [id1] } },
                    { command: "motion" },
                    { command: "delete" },
                  ],
                },
              },
              {
                id: "my-lock",
                name: "Alias Lock",
                icon: "lock",
                placement: "more",
                order: 38,
                action: { kind: "builtin", ref: "lock" },
              },
              {
                id: "macro-alias-lock-delete",
                name: "Alias Lock Keep Locked",
                icon: "sparkles",
                placement: "rail",
                order: 39,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "focus-nodes", args: { ids: [id1] } },
                    { command: "my-lock", args: { locked: true } },
                    { command: "delete" },
                  ],
                },
              },
              {
                id: "macro-panel-lock-delete",
                name: "Lock Live Panel Then Delete",
                icon: "sparkles",
                placement: "rail",
                order: 40,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "lock", args: { locked: true } },
                    { command: "delete" },
                  ],
                },
              },
              {
                id: "macro-empty-lock",
                name: "Clear Selection Then Lock",
                icon: "sparkles",
                placement: "rail",
                order: 41,
                action: {
                  kind: "macro",
                  steps: [
                    { command: "clear-selection" },
                    { command: "lock", args: { locked: true } },
                  ],
                },
              },
            ],
          },
        });
      }
      return null;
    });

    const runAction = (actionId: string) => act(async () => new Promise<ClientCommandResponse>((resolve) => {
      window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, {
        detail: { commandId: `cmd_${actionId}`, command: { type: "activate_action", actionId }, respond: resolve },
      }));
    }));

    renderHost(doc);
    await waitFor(() => expect(loadedChrome).toBe(true));

    // P1-1 & P1-2: incompatible makeType "ad" fails new-frame, does NOT fall through to custom prompt id="new-frame", and aborts before delete.
    const badFrame = await runAction("macro-bad-frame");
    expect(badFrame.ok).toBe(false);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([id1]);

    // P1-1: failed motion (site-template is unsupported for motion) aborts macro before delete.
    const badMotion = await runAction("macro-bad-motion-delete");
    expect(badMotion.ok).toBe(false);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([id1]);

    // P2-1: custom alias "my-duplicate" -> builtin "duplicate" still works inside macros.
    const aliasDup = await runAction("macro-alias-dup");
    expect(aliasDup.ok).toBe(true);
    expect(ops.listItemNodes(doc)).toHaveLength(2);
    const aliasCopy = ops.listItemNodes(doc).find((n) => n.id !== id1)!;
    ops.deleteNodes(doc, [aliasCopy.id], LOCAL);

    // P1-2a: duplicate -> explode -> lock explodes live duplicate and locks the resulting part, not its parent.
    const dupExplodeLock = await runAction("macro-dup-explode-lock");
    expect(dupExplodeLock.ok).toBe(true);
    const allItems = ops.listItemNodes(doc);
    const dupParent = allItems.find((n) => n.id !== id1 && n.part == null);
    const partNode = allItems.find((n) => n.part === "palette");
    expect(dupParent?.locked).not.toBe(true);
    expect(partNode?.parentId).toBe(dupParent?.id);
    expect(partNode?.locked).toBe(true);

    // P1-2b: unlock part, select it, then detach -> lock must lock the newly detached node.
    setLocked(doc, [partNode!.id], false, LOCAL);
    const focusPart = await act(async () => new Promise<ClientCommandResponse>((resolve) => {
      window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, {
        detail: { commandId: "cmd_focus_part", command: { type: "focus_nodes", ids: [partNode!.id] }, respond: resolve },
      }));
    }));
    expect(focusPart.ok).toBe(true);
    const detachLock = await runAction("macro-detach-lock");
    expect(detachLock.ok).toBe(true);
    const detachedNode = ops.listItemNodes(doc).find((n) => n.detachedFrom === dupParent?.id);
    expect(detachedNode?.locked).toBe(true);

    // P1-3: new-frame -> pin-widget targets the newly created frame.
    const framePin = await runAction("macro-frame-pin");
    expect(framePin.ok).toBe(true);
    const panels = listLivePanels(doc);
    expect(panels).toHaveLength(1);
    expect(panels[0]?.targetIds).toHaveLength(1);
    expect(doc.getMap("artboards").has(panels[0]!.targetIds[0]!)).toBe(true);

    // Round 4 P1-2: focusing live panel -> lock { locked: true } -> delete locks and preserves the live panel.
    const focusPanel = await act(async () => new Promise<ClientCommandResponse>((resolve) => {
      window.dispatchEvent(new CustomEvent<ClientCommandEventDetail>(CLIENT_COMMAND_EVENT, {
        detail: { commandId: "cmd_focus_panel", command: { type: "focus_nodes", ids: [panels[0]!.id] }, respond: resolve },
      }));
    }));
    expect(focusPanel.ok).toBe(true);
    const lockPanelDel = await runAction("macro-panel-lock-delete");
    expect(lockPanelDel.ok).toBe(true);
    expect(listLivePanels(doc)).toHaveLength(1);
    expect(listLivePanels(doc)[0]?.locked).toBe(true);

    // Round 4 P1-2: lock with no lockable targets fails explicitly.
    const emptyLock = await runAction("macro-empty-lock");
    expect(emptyLock.ok).toBe(false);

    // Round 4 P1-1: built-in alias "my-lock" forwards args { locked: true } so an already-locked item stays locked and is not deleted.
    setLocked(doc, [id1], true, LOCAL);
    const aliasLockDel = await runAction("macro-alias-lock-delete");
    expect(aliasLockDel.ok).toBe(true);
    expect(ops.listItemNodes(doc).find((n) => n.id === id1)?.locked).toBe(true);
    setLocked(doc, [id1], false, LOCAL);
  });

  it("HTML widget updates visible DOM content in place on live prop updates without reloading srcDoc", () => {
    const artifact: ComponentArtifact = {
      id: "cmp_html_tpl",
      title: "Launch CTA",
      version: 1,
      runtime: "html",
      code: '<button id="cta" data-label="{{label}}">{{label}} · {{meta.tag}} · {{tags}}</button><img id="pic" src="{{img}}" /><script>document.getElementById("cta").onclick = () => window.stashWidget.setProp("clicks", (window.STASH_PROPS.clicks || 0) + 1);</script>',
      css: "",
      propsSchema: {
        type: "object",
        properties: { label: { type: "string", title: "Label", default: "Launch" } },
      },
      defaultProps: { label: "Launch", meta: { tag: "v1" }, tags: ["a", "b"], img: "/one.png" },
      sourceItemId: null,
      interactionModel: null,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    };
    const srcDoc = buildSandboxSrcDoc(artifact, artifact.defaultProps, { channelId: "ch_html_live" });
    const dom = new JSDOM(srcDoc, { runScripts: "dangerously", pretendToBeVisual: true });
    try {
      const doc = dom.window.document;
      const btn = doc.getElementById("cta")!;
      const img = doc.getElementById("pic")!;
      expect(btn.textContent).toBe("Launch · v1 · a,b");
      expect(btn.getAttribute("data-label")).toBe("Launch");
      expect(img.getAttribute("src")).toBe("/one.png");

      // Host sends live prop update without reloading document (dotted keys, arrays, safe image src).
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        data: {
          source: "stash-host",
          channelId: "ch_html_live",
          type: "props",
          props: { label: "Ship It", meta: { tag: "v2" }, tags: ["x", "y"], img: "https://cdn.example/two.png" },
        },
        source: dom.window.parent,
      }));
      expect(doc.getElementById("cta")).toBe(btn);
      expect(btn.textContent).toBe("Ship It · v2 · x,y");
      expect(btn.getAttribute("data-label")).toBe("Ship It");
      expect(img.getAttribute("src")).toBe("https://cdn.example/two.png");

      // Inline script click handler remains attached after live template update.
      btn.click();
      expect((dom.window as unknown as { STASH_PROPS: Record<string, unknown> }).STASH_PROPS.clicks).toBe(1);
    } finally {
      dom.window.close();
    }

    // ComponentWidgetFrame keeps srcDoc stable on live edits, and preserves edited props across artifact refresh.
    const { container, rerender } = render(<ComponentWidgetFrame artifact={artifact} />);
    const iframe = container.querySelector("iframe")!;
    const initialSrcDoc = iframe.getAttribute("srcdoc");
    fireEvent.click(screen.getByTestId("widget-toggle-props"));
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Ship It" } });
    expect(iframe.getAttribute("srcdoc")).toBe(initialSrcDoc);
    rerender(<ComponentWidgetFrame artifact={{ ...artifact, version: 2 }} />);
    expect(iframe.getAttribute("srcdoc")).toContain("Ship It");
  });

  it("DockShell open-dock annotation submit queues during upload, survives Retry, and omits removed notes", async () => {
    const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-pic");
    URL.revokeObjectURL = vi.fn();
    try {
    let uploadAttempt = 0;
    let resolveUpload2!: (res: Response) => void;
    const chatBodies: Array<{ message: string; attachments?: string[]; context: { annotations?: Array<{ note: string }> } }> = [];
    mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "GET /api/items": () => json({ items: [], pageInfo: { nextCursor: null, total: 0 } }),
      "POST /api/agent/attachments": () => {
        uploadAttempt++;
        if (uploadAttempt === 1) return new Response(null, { status: 500 });
        return new Promise<Response>((r) => { resolveUpload2 = r; });
      },
      "POST /api/agent/chat": (req) => {
        chatBodies.push(req.body as (typeof chatBodies)[number]);
        return ndjson(fixture("chat-run.ndjson"));
      },
    });
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "it_1", itemKind: "image", x: 0, y: 0, width: 260, height: 320, cache: { title: "Card", width: 260, height: 320 } }, LOCAL);
    const { getByTestId } = renderHost(doc, {
      initialViewport: { x: 720, y: 450, zoom: 1 },
      viewportSize: { width: 1440, height: 900 },
    });
    const host = getByTestId("canvas-host");
    host.getBoundingClientRect = () => new DOMRect(0, 0, 1440, 900);

    // Log two canvas annotations A and B.
    fireEvent.click(await screen.findByTestId("agent-annotate-pill"));
    for (const [idx, y, text] of [[1, 350, "Note A"], [2, 480, "Note B"]] as const) {
      const surface = screen.getByTestId("canvas-annotate-surface");
      fireEvent.pointerDown(surface, { button: 0, pointerId: idx, clientX: 650, clientY: y });
      fireEvent.pointerMove(surface, { button: 0, pointerId: idx, clientX: 760, clientY: y + 60 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: idx, clientX: 760, clientY: y + 60 });
      const inp = screen.getByTestId("canvas-annotate-input") as HTMLTextAreaElement;
      fireEvent.change(inp, { target: { value: text } });
      fireEvent.keyDown(inp, { key: "Enter" });
    }
    fireEvent.click(screen.getByTestId("canvas-annotate-done"));
    // Open dock to reveal AnnotationQueue + Attach.
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await waitFor(() => expect(screen.getByTestId("agent-annotations-send")).toBeTruthy());

    // Attach a picture whose first upload fails.
    const fileInput = screen.getByTestId("agent-attachment-file") as HTMLInputElement;
    const pic = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "ref.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [pic] } });
    const retryBtn = await screen.findByTestId("agent-attachment-retry-1");

    // Click open-dock annotation Send while upload is failed/pending: must queue, not send immediately.
    fireEvent.click(screen.getByTestId("agent-annotations-send"));
    expect(chatBodies).toHaveLength(0);

    // Click Retry: keeps key 1, so annotation queue STILL waits for retry upload to finish!
    fireEvent.click(retryBtn);
    await waitFor(() => expect(uploadAttempt).toBe(2));
    expect(chatBodies).toHaveLength(0);

    // Remove Note A while Retry upload is in flight.
    fireEvent.click(screen.getByTestId("agent-annotation-remove-1"));

    // Complete the Retry upload: queued submission fires with ONLY Note B and the retried attachment!
    resolveUpload2(Response.json({ attachmentId: "att_retried" }));
    await waitFor(() => expect(chatBodies).toHaveLength(1));
    expect(chatBodies[0]?.context.annotations?.map((a) => a.note)).toEqual(["Note B"]);
    expect(chatBodies[0]?.attachments).toEqual(["att_retried"]);
    } finally {
      cleanup();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
