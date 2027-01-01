import { createRequire } from "node:module";
import { MessageType } from "@hocuspocus/provider";
import { canvasDocName, exactConfirmedMessage } from "@stash/doc";
import { messageYjsSyncStep1, messageYjsSyncStep2 } from "y-protocols/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { galleryHtml } from "../src/gallery-app";
import { CanvasPeer, STALE_REMOVAL_REASON } from "../src/peer";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("agent audit regressions", () => {
  it("B17: gallery closes modal on view replacement and guards large-preview updates by active view/item", async () => {
    const html = galleryHtml();
    expect(html).toContain("const cur = activeBoxItem();");
    expect(html).toContain("if (box.open && cur && cur.id === it.id) { boxState.large = true; setPic(url); }");
    expect(html).toContain("if (box.open) box.close()");
    type DomEl = { open: boolean; showModal(): void; close(): void; click(): void };
    type DomWin = {
      parent: unknown;
      MessageEvent: new (type: string, init: { data: unknown; source: unknown }) => Event;
      dispatchEvent(ev: Event): boolean;
      document: { querySelector(sel: string): DomEl | null };
      close(): void;
    };
    let JSDOM: new (html: string, opts: object) => { window: DomWin };
    try { JSDOM = createRequire(import.meta.url)("jsdom").JSDOM; } catch { return; }
    const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://127.0.0.1:5340/" });
    try {
      const win = dom.window;
      const dlg = win.document.querySelector("dialog")!;
      dlg.showModal = () => { dlg.open = true; };
      dlg.close = () => { dlg.open = false; };
      const send = (data: unknown) => win.dispatchEvent(new win.MessageEvent("message", { data, source: win.parent }));
      send({
        jsonrpc: "2.0", method: "ui/notifications/tool-result",
        params: { structuredContent: { stashGallery: { v: 1, origin: "http://127.0.0.1:5340", heading: "View 1", source: null, total: 1, nextCursor: null, items: [{ id: "it_1", title: "One", kind: "image", colors: [], width: 100, height: 100 }], unknown: [] } } },
      });
      win.document.querySelector("button.tile")!.click();
      expect(dlg.open).toBe(true);
      send({
        jsonrpc: "2.0", method: "ui/notifications/tool-result",
        params: { structuredContent: { stashGallery: { v: 1, origin: "http://127.0.0.1:5340", heading: "View 2", source: null, total: 1, nextCursor: null, items: [{ id: "it_2", title: "Two", kind: "image", colors: [], width: 100, height: 100 }], unknown: [] } } },
      });
      expect(dlg.open).toBe(false);
    } finally {
      dom.window.close();
    }
  });

  it("B18: closing a CanvasPeer while reopen is connecting destroys the late provider immediately", async () => {
    const documentName = canvasDocName("personal", "c-close");
    const header = [documentName.length, ...new TextEncoder().encode(documentName)];
    const sockets: TestSocket[] = [];
    class TestSocket extends EventTarget {
      static readonly OPEN = 1;
      readyState = 0;
      closed = false;
      syncRequested = false;
      constructor() {
        super();
        sockets.push(this);
        queueMicrotask(() => { this.readyState = TestSocket.OPEN; this.dispatchEvent(new Event("open")); });
      }
      send(frame: Uint8Array) {
        if (frame[header.length] === MessageType.Sync && frame[header.length + 1] === messageYjsSyncStep1) this.syncRequested = true;
      }
      close(_code?: number, reason = "") {
        this.closed = true; this.readyState = 3;
        queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code: 4409, reason })));
      }
      receive(...message: number[]) { this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from([...header, ...message]).buffer })); }
      handshake(server: Y.Doc) {
        const scope = new TextEncoder().encode("read-write"), ok = new TextEncoder().encode(exactConfirmedMessage("restores"));
        this.receive(MessageType.Auth, 2, scope.length, ...scope);
        this.receive(MessageType.Stateless, ok.length, ...ok);
        const update = Y.encodeStateAsUpdate(server), vector = Y.encodeStateVector(server);
        this.receive(MessageType.Sync, messageYjsSyncStep2, update.length, ...update);
        this.receive(MessageType.Sync, messageYjsSyncStep1, vector.length, ...vector);
      }
    }
    vi.stubGlobal("WebSocket", TestSocket);
    const server = new Y.Doc();
    let peer: CanvasPeer | undefined;
    try {
      const opening = CanvasPeer.open({ url: "ws://127.0.0.1:5999", canvasId: "c-close", documentName, token: "tok", agentName: "audit", timeoutMs: 2000 });
      const first = await vi.waitFor(() => { expect(sockets[0]?.syncRequested).toBe(true); return sockets[0]!; });
      first.handshake(server);
      peer = await opening;

      // Trigger refusal so next ready() starts reopen().
      first.close(4409, STALE_REMOVAL_REASON);
      await new Promise((r) => setTimeout(r, 20));
      const reopening = peer.ready();
      const second = await vi.waitFor(() => { expect(sockets[1]?.syncRequested).toBe(true); return sockets[1]!; });
      peer.close();
      second.handshake(server);
      await expect(reopening).rejects.toThrow(/closed/i);
      expect(second.closed).toBe(true);
    } finally {
      peer?.close();
      server.destroy();
    }
  });
});
