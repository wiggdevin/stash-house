import { MessageType } from "@hocuspocus/provider";
import { canvasDocName, createSection, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { expect, it, vi } from "vitest";
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { CanvasPeer } from "../src/peer";
import { TOOL_HANDLERS, type ToolContext } from "../src/tools";

const documentName = canvasDocName("personal", "ack");
const header = [documentName.length, ...new TextEncoder().encode(documentName)];

/** A controllable wire for the real provider. The test decides which writes the server applies and acknowledges. */
class MockSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly sockets: MockSocket[] = [];
  readyState = 0;
  readonly pending: Uint8Array[] = [];
  syncRequested = false;

  constructor() {
    super();
    MockSocket.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = MockSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(frame: Uint8Array) {
    if (frame[header.length] !== MessageType.Sync) return;
    const type = frame[header.length + 1];
    if (type === messageYjsSyncStep1) this.syncRequested = true;
    if (type === messageYjsSyncStep2 || type === messageYjsUpdate) {
      let offset = header.length + 2;
      while (frame[offset++]! & 0x80) { /* skip the encoded payload length */ }
      this.pending.push(frame.subarray(offset));
    }
  }

  close() {
    this.readyState = 3;
    queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 })));
  }

  receive(...message: number[]) {
    this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from([...header, ...message]).buffer }));
  }

  handshake(server: Y.Doc) {
    const scope = new TextEncoder().encode("read-write");
    this.receive(MessageType.Auth, 2, scope.length, ...scope);
    const update = Y.encodeStateAsUpdate(server);
    const vector = Y.encodeStateVector(server);
    this.receive(MessageType.Sync, messageYjsSyncStep2, update.length, ...update);
    this.receive(MessageType.Sync, messageYjsSyncStep1, vector.length, ...vector);
  }

  ackNext(server: Y.Doc) {
    Y.applyUpdate(server, this.pending.shift()!);
    this.receive(MessageType.SyncStatus, 1);
  }
}

it("does not report a tool write saved before that write is acknowledged after reconnect", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const url = "ws://127.0.0.1:5821";
  let peer: CanvasPeer | undefined;
  try {
    const opening = CanvasPeer.open({ url, canvasId: "ack", documentName, token: "fixture", agentName: "test", timeoutMs: 4000 });
    const first = await vi.waitFor(() => {
      const socket = MockSocket.sockets[0];
      expect(socket?.syncRequested).toBe(true);
      return socket!;
    });
    first.handshake(server);
    first.ackNext(server);
    peer = await opening;
    const config = readConfig({ STASH_API: "http://127.0.0.1:5820/api", STASH_SYNC: url,
      STASH_AGENT_NAME: "test", STASH_AGENT_SCOPE: '{"type":"canvas","canvasId":"ack"}',
      STASH_AGENT_CONTEXT: '{"surface":"canvas"}', STASH_AGENT_RUN: "test" });
    const item = FIXTURES.image;
    let finishLookup!: (response: Response) => void;
    const lookup = new Promise<Response>((resolve) => { finishLookup = resolve; });
    const livePeer = peer;
    const ctx: ToolContext = { config, api: () => lookup, canvas: peer.doc, flush: () => livePeer.flush(), budget: { generations: 0, removals: 0 } };

    // A tool started while connected can finish its item lookup after the socket drops.
    await peer.ready();
    const saved = vi.fn();
    const writing = TOOL_HANDLERS.place_item(ctx, { itemId: item.id, x: 0, y: 0 }).then(saved);
    void writing.catch(() => {});
    first.close();
    await vi.waitFor(() => expect(livePeer.provider.synced).toBe(false));
    createSection(peer.doc, { left: 100, top: 0, name: "Earlier edit" }, "agent:test");
    finishLookup(Response.json({ item }));
    await vi.waitFor(() => expect(ops.listItemNodes(livePeer.doc)).toHaveLength(1));

    const second = await vi.waitFor(() => {
      const socket = MockSocket.sockets[1];
      expect(socket?.syncRequested).toBe(true);
      return socket!;
    }, { timeout: 2500 });
    second.handshake(server);
    expect(saved).not.toHaveBeenCalled();
    second.ackNext(server);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // A successful result after just this ack is valid only if the acknowledged frame contained the tool's write.
    if (ops.listItemNodes(server).length === 0) expect(saved).not.toHaveBeenCalled();
    while (second.pending.length) second.ackNext(server);
    await writing;
    expect(saved).toHaveBeenCalledOnce();
    expect(ops.listItemNodes(server)).toMatchObject([{ itemId: item.id }]);
  } finally {
    peer?.close();
    server.destroy();
    vi.unstubAllGlobals();
  }
});
