import { MessageType } from "@hocuspocus/provider";
import { canvasDocName, exactConfirmedMessage, LOCAL, ops, readExactBase, remove } from "@stash/doc";
import { afterEach, expect, it, vi } from "vitest";
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { CanvasWriteRefused } from "../src/errors";
import { CanvasPeer, PENDING_BASES_MAX, STALE_REMOVAL_REASON } from "../src/peer";
import { noteHeld, withWriteMarks } from "../src/write-marks";

// The agent's canvas peer asks for exact restores (every write checked against the state it was made on), sends a
// removal only as its own update message on a live connection, and when the server refuses a write, or the connection
// drops before an exact removal is confirmed, it stops: it never resends that removal in a later sync step 2 (which the
// server does not check), and reloads a fresh copy on ready().

const documentName = canvasDocName("personal", "exact");
const header = [documentName.length, ...new TextEncoder().encode(documentName)];
const urls: string[] = [];

class MockSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly sockets: MockSocket[] = [];
  readyState = 0;
  readonly updates: { type: number; update: Uint8Array }[] = [];
  /** Every stateless payload and update message, in the order sent. */
  readonly sent: ({ stateless: string } | { update: Uint8Array })[] = [];
  /** What the peer sent, in order: a base (stash_exact_snapshot:), another stateless message, its sync step 2, an update. */
  readonly frames: ("base" | "stateless" | "step2" | "update")[] = [];
  syncRequested = false;
  constructor(url: string) {
    super();
    urls.push(url);
    MockSocket.sockets.push(this);
    queueMicrotask(() => { this.readyState = MockSocket.OPEN; this.dispatchEvent(new Event("open")); });
  }
  send(frame: Uint8Array) {
    if (frame[header.length] === MessageType.Stateless) {
      let offset = header.length + 1, length = 0, shift = 0;
      for (;;) { const b = frame[offset++]!; length |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) break; }
      const payload = new TextDecoder().decode(frame.subarray(offset, offset + length));
      this.sent.push({ stateless: payload });
      this.frames.push(payload.startsWith("stash_exact_snapshot:") ? "base" : "stateless");
      return;
    }
    if (frame[header.length] !== MessageType.Sync) return;
    const type = frame[header.length + 1]!;
    if (type === messageYjsSyncStep1) this.syncRequested = true;
    if (type === messageYjsSyncStep2 || type === messageYjsUpdate) {
      let offset = header.length + 2;
      while (frame[offset++]! & 0x80) {}
      this.updates.push({ type, update: frame.subarray(offset) });
      if (type === messageYjsUpdate) this.sent.push({ update: frame.subarray(offset) });
      this.frames.push(type === messageYjsUpdate ? "update" : "step2");
    }
  }
  close() { this.readyState = 3; queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 }))); }
  receive(...message: number[]) { this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from([...header, ...message]).buffer })); }
  /** The server's side of a sync, as an exact-removals server sends it: unless `unchecked`, it confirms it checks removals. */
  handshake(server: Y.Doc, { unchecked = false } = {}) {
    const scope = new TextEncoder().encode("read-write");
    this.receive(MessageType.Auth, 2, scope.length, ...scope);
    if (!unchecked) { const ok = new TextEncoder().encode(exactConfirmedMessage("restores")); this.receive(MessageType.Stateless, ...varUint(ok.length), ...ok); }
    const update = Y.encodeStateAsUpdate(server), vector = Y.encodeStateVector(server);
    this.receive(MessageType.Sync, messageYjsSyncStep2, ...varUint(update.length), ...update);
    this.receive(MessageType.Sync, messageYjsSyncStep1, ...varUint(vector.length), ...vector);
  }
  /** The server's confirmation that it checks this connection's removals (sent before it syncs, by an exact server). */
  confirm() { const ok = new TextEncoder().encode(exactConfirmedMessage("restores")); this.receive(MessageType.Stateless, ...varUint(ok.length), ...ok); }
  /** The server closes this document's connection with `reason`, as Hocuspocus does when a hook refuses a message. */
  refuse(reason: string) { const r = new TextEncoder().encode(reason); this.receive(MessageType.CLOSE, r.length, ...r); }
}
const varUint = (n: number) => { const out: number[] = []; while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n >>>= 7; } out.push(n); return out; };

async function openPeer(server: Y.Doc, index: number, opts: { unchecked?: boolean; timeoutMs?: number } = {}): Promise<CanvasPeer> {
  const opening = CanvasPeer.open({ url: "ws://127.0.0.1:5831", canvasId: "exact", documentName, token: "fixture", agentName: "test", timeoutMs: opts.timeoutMs ?? 4000 });
  const socket = await vi.waitFor(() => { expect(MockSocket.sockets[index]?.syncRequested).toBe(true); return MockSocket.sockets[index]!; });
  socket.handshake(server, opts);
  return opening;
}
/** The update that removes `id`, made on a copy of the peer's canvas. */
function removalOf(doc: Y.Doc, id: string): Uint8Array {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  remove(copy, [id], "agent:test");
  copy.destroy();
  return Y.mergeUpdates(out);
}

afterEach(() => { vi.unstubAllGlobals(); MockSocket.sockets.length = 0; urls.length = 0; });

it("asks for exact removals and, refused, rejects its flush at once, stops, and reloads a fresh copy on ready()", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    expect(urls[0]).toBe("ws://127.0.0.1:5831?stash_exact=restores");
    const first = MockSocket.sockets[0]!, stale = peer.doc;
    peer.applyExact(stale, removalOf(stale, a), "agent:test");
    expect(first.updates.map((u) => u.type)).toContain(messageYjsUpdate); // sent at once, as its own update message
    const flushing = peer.flush();
    first.refuse(STALE_REMOVAL_REASON);
    const refused = await flushing.then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(CanvasWriteRefused);
    expect((refused as CanvasWriteRefused).reason).toBe(STALE_REMOVAL_REASON);
    expect(peer.live()).toBe(false);
    await expect(peer.flush()).rejects.toBeInstanceOf(CanvasWriteRefused);
    expect(() => peer.applyExact(stale, removalOf(stale, a), "agent:test")).toThrow("the connection to the canvas is not live");

    const ready = peer.ready();
    await openPeerSocket(1, server);
    await ready;
    expect(peer.doc).not.toBe(stale);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([a]); // the server's copy: the removal never stored
    expect(MockSocket.sockets).toHaveLength(2);
  } finally { peer.close(); server.destroy(); }
});

it("never resends an unconfirmed exact removal after the connection drops, and reads the outcome from a fresh copy", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const b = ops.placeItem(server, { itemId: "b", itemKind: "image", x: 600, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, stale = peer.doc;
    peer.applyExact(stale, removalOf(stale, a), "agent:test");
    const flushing = peer.flush();
    first.close(); // dropped before the server confirmed it
    const lost = await flushing.then(() => null, (e: unknown) => e);
    expect(lost).toBeInstanceOf(CanvasWriteRefused);
    expect((lost as Error).message).toMatch(/^the connection to the canvas dropped before the sync server confirmed a removal; /);
    await new Promise((r) => setTimeout(r, 1500)); // longer than the provider's reconnect delay
    expect(MockSocket.sockets).toHaveLength(1); // no reconnect, so no sync step 2 carrying the removal

    // the removal never reached the server: a fresh copy still holds a, and the peer works again
    const ready = peer.ready();
    const second = await openPeerSocket(1, server);
    await ready;
    expect(ops.listItemNodes(peer.doc).map((n) => n.id).sort()).toEqual([a, b].sort());
    for (const u of second.updates) Y.applyUpdate(server, u.update); // whatever the fresh copy sends leaves a in place
    expect(ops.listItemNodes(server).map((n) => n.id).sort()).toEqual([a, b].sort());
  } finally { peer.close(); server.destroy(); }
});

it("still resends an ordinary write after a dropped connection, as before", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  try {
    MockSocket.sockets[0]!.close();
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    const id = ops.placeItem(peer.doc, { itemId: "c", itemKind: "image", x: 0, y: 0 }, "agent:test");
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.handshake(server);
    await vi.waitFor(() => expect(second.updates.some((u) => u.type === messageYjsSyncStep2)).toBe(true));
    for (const u of second.updates) Y.applyUpdate(server, u.update);
    expect(ops.listItemNodes(server).map((n) => n.id)).toEqual([id]);
    expect(peer.live()).toBe(true);
  } finally { peer.close(); server.destroy(); }
});

async function openPeerSocket(index: number, server: Y.Doc): Promise<MockSocket> {
  const socket = await vi.waitFor(() => { expect(MockSocket.sockets[index]?.syncRequested).toBe(true); return MockSocket.sockets[index]!; }, { timeout: 2500 });
  socket.handshake(server);
  return socket;
}

it("sends the state each change was made on right before it, a change that removes a canvas entry and any other alike", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const b = ops.placeItem(server, { itemId: "b", itemKind: "image", x: 600, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    const socket = MockSocket.sockets[0]!, kinds = () => socket.sent.map((m) => ("stateless" in m ? "base" : "update"));
    // the base is a snapshot of the copy as the change found it (its state vector and its deletions), under the
    // snapshot prefix: never the older state-vector form, which the server reads as no base
    const baseOf = (m: (typeof socket.sent)[number] | undefined) => {
      const payload = m && "stateless" in m ? m.stateless : "";
      expect(payload.startsWith("stash_exact_snapshot:")).toBe(true);
      return readExactBase(payload);
    };

    // an exact removal: its base is the copy's state when the removal was made, sent first
    socket.sent.length = 0;
    const before = Y.snapshot(peer.doc), removal = removalOf(peer.doc, a);
    peer.applyExact(peer.doc, removal, "agent:test");
    expect(Y.equalSnapshots(baseOf(socket.sent[0])!, before)).toBe(true);
    expect(kinds()).toEqual(["base", "update"]);

    // a placement or a move removes no canvas entry, and still goes right after the state it was made on
    for (const change of [() => ops.placeItem(peer.doc, { itemId: "c", itemKind: "image", x: 1200, y: 0 }, "agent:test"), () => ops.moveNodes(peer.doc, [b], 10, 0, "agent:test")]) {
      socket.sent.length = 0;
      const was = Y.snapshot(peer.doc);
      change();
      expect(kinds()).toEqual(["base", "update"]);
      expect(Y.equalSnapshots(baseOf(socket.sent[0])!, was)).toBe(true);
    }

    // any other change that removes an entry, such as an ordinary removal, carries its base too
    socket.sent.length = 0;
    const at = Y.snapshot(peer.doc);
    remove(peer.doc, [b], "agent:test");
    expect(Y.equalSnapshots(baseOf(socket.sent[0])!, at)).toBe(true);
    expect(kinds()).toEqual(["base", "update"]);
    // the copy's deletions are part of it: a, removed before, is deleted in b's base
    expect(Y.isDeleted(baseOf(socket.sent[0])!.ds, peer.doc.getMap("artboards")._map.get(a)!.id)).toBe(true);
  } finally { peer.close(); server.destroy(); }
});

it("never resends any removal of its own, made with or without applyExact, after the connection drops before the server confirmed it", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    // a live panel's removal or a paired agent's direct one goes straight through the canvas ops, not applyExact
    remove(peer.doc, [a], "agent:test");
    const flushing = peer.flush();
    MockSocket.sockets[0]!.close(); // dropped before the server confirmed it (or before its refusal arrived)
    const lost = await flushing.then(() => null, (e: unknown) => e);
    expect(lost).toBeInstanceOf(CanvasWriteRefused);
    expect((lost as Error).message).toMatch(/^the connection to the canvas dropped before the sync server confirmed a removal; /);
    await new Promise((r) => setTimeout(r, 1500)); // longer than the provider's reconnect delay
    expect(MockSocket.sockets).toHaveLength(1); // no reconnect, so no sync step 2 carrying the removal

    const ready = peer.ready();
    const second = await openPeerSocket(1, server);
    await ready;
    for (const u of second.updates) Y.applyUpdate(server, u.update);
    expect(ops.listItemNodes(server).map((n) => n.id)).toEqual([a]);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([a]);
  } finally { peer.close(); server.destroy(); }
});

it("stops at once on a removal made while the connection is down, so it never goes out in the sync step 2 that follows a reconnect", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    MockSocket.sockets[0]!.close(); // an ordinary drop: nothing unconfirmed, so the provider would reconnect
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    remove(peer.doc, [a], "agent:test");
    expect(peer.live()).toBe(false);
    await expect(peer.flush()).rejects.toThrow(/^the connection to the canvas dropped before the sync server confirmed a removal; /);
    await new Promise((r) => setTimeout(r, 1500));
    expect(MockSocket.sockets).toHaveLength(1);

    const ready = peer.ready();
    const second = await openPeerSocket(1, server);
    await ready;
    for (const u of second.updates) Y.applyUpdate(server, u.update);
    expect(ops.listItemNodes(server).map((n) => n.id)).toEqual([a]);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([a]);
  } finally { peer.close(); server.destroy(); }
});

/** The server stores every update the agent sent on `socket`, as a server that never answered would have. */
const storeSent = (server: Y.Doc, socket: MockSocket) => { for (const u of socket.updates) Y.applyUpdate(server, u.update); };

it("confirms a write against the clock it reached when its confirmation was asked for: a later write that never left does not turn a stored one into a failure", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc;
    remove(copy, [a], "agent:test"); // sent, and stored; its acknowledgement never arrives
    const stored = peer.flush(copy);
    first.readyState = 3; // the socket is closing: a write now is never sent
    const late = ops.placeItem(copy, { itemId: "late", itemKind: "image", x: 900, y: 0 }, "agent:test");
    const lost = peer.flush(copy);
    storeSent(server, first);
    first.close();

    const ready = peer.ready();
    await openPeerSocket(1, server);
    await ready;
    await expect(stored).resolves.toBeUndefined(); // the removal is on the server
    await expect(lost).rejects.toThrow(/^the change did not reach the canvas: the connection to the canvas dropped before the sync server confirmed a removal; /);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([]);
    expect(ops.listItemNodes(peer.doc).some((n) => n.id === late)).toBe(false);
  } finally { peer.close(); server.destroy(); }
});

it("confirms a tool call's writes against its own write mark, also when another call wrote the same copy while it waited", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc;
    let go = () => {};
    const gate = new Promise<void>((r) => { go = r; });
    // a tool call removes a, then waits (on the web API, say) before it asks for its confirmation
    const { run } = withWriteMarks({ run: async () => { remove(copy, [a], "agent:test"); await gate; return peer.flush(copy); } });
    const stored = run();
    first.readyState = 3;
    ops.placeItem(copy, { itemId: "late", itemKind: "image", x: 900, y: 0 }, "agent:test"); // another call's write, never sent
    go();
    storeSent(server, first);
    first.close();

    const ready = peer.ready();
    await openPeerSocket(1, server);
    await ready;
    await expect(stored).resolves.toBeUndefined();
  } finally { peer.close(); server.destroy(); }
});

it("never confirms a tool call's write to a copy the peer stopped on or dropped, whatever the call wrote there before", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc;
    let stopped = () => {}, reloaded = () => {};
    const afterStop = new Promise<void>((r) => { stopped = r; }), afterReload = new Promise<void>((r) => { reloaded = r; });
    // two calls each place a card, wait (on the web API, say), and place another on the copy they hold
    const { early, late } = withWriteMarks({
      early: async () => { ops.placeItem(copy, { itemId: "a1", itemKind: "image", x: 0, y: 0 }, "agent:test"); await afterStop; ops.placeItem(copy, { itemId: "a2", itemKind: "image", x: 300, y: 0 }, "agent:test"); return peer.flush(copy); },
      late: async () => { ops.placeItem(copy, { itemId: "b1", itemKind: "image", x: 600, y: 0 }, "agent:test"); await afterReload; ops.placeItem(copy, { itemId: "b2", itemKind: "image", x: 900, y: 0 }, "agent:test"); return peer.flush(copy); },
    });
    const stoppedCall = early(), droppedCall = late();
    storeSent(server, first); // a1 and b1 are on the server
    first.refuse(STALE_REMOVAL_REASON); // another write was refused: the peer stops on this copy
    await new Promise((r) => setTimeout(r, 10)); // and lets go of its connection
    stopped(); // the first call writes a2 to the stopped copy, before the reload
    const ready = peer.ready();
    await openPeerSocket(1, server);
    await ready;
    reloaded(); // the second writes b2 to the copy the reload dropped

    const lost = /^the change did not reach the canvas: it was written to a copy of the canvas this run had already dropped \(the sync server refused a change because the canvas changed first/;
    await expect(stoppedCall).rejects.toThrow(lost);
    await expect(droppedCall).rejects.toThrow(lost);
    storeSent(server, MockSocket.sockets[1]!);
    for (const d of [peer.doc, server]) expect(ops.listItemNodes(d).map((n) => n.itemId).sort()).toEqual(["a1", "b1"]);
  } finally { peer.close(); server.destroy(); }
});

it("confirms a tool call's write once the server acknowledges the message that carried it, without waiting for a later write still on its way", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc, ack = () => first.receive(MessageType.SyncStatus, 1);
    ack(); // the sync step 2 the peer answered the server's step 1 with
    const { a, b } = withWriteMarks({
      a: async () => { ops.placeItem(copy, { itemId: "a", itemKind: "image", x: 0, y: 0 }, "agent:test"); return peer.flush(copy); },
      b: async () => { ops.placeItem(copy, { itemId: "b", itemKind: "image", x: 600, y: 0 }, "agent:test"); return peer.flush(copy); },
    });
    let bDone = false;
    const placedA = a(), placedB = b().then(() => { bDone = true; });
    ack(); // a's update is acknowledged; b's is still on its way
    await expect(placedA).resolves.toBeUndefined();
    expect(bDone).toBe(false);
    ack();
    await placedB;
    // flush() without a copy still waits for everything written so far
    ops.placeItem(copy, { itemId: "c", itemKind: "image", x: 900, y: 0 }, "agent:test");
    let all = false;
    const flushing = peer.flush().then(() => { all = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(all).toBe(false);
    ack();
    await flushing;
  } finally { peer.close(); server.destroy(); }
});

it("never sends a removal on a connection whose server did not confirm it checks writes: nothing is removed, and the copy is reloaded", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0, { unchecked: true }); // a server that does not know the check stores every write
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc;
    // an exact removal is refused before it touches the copy
    expect(() => peer.applyExact(copy, removalOf(copy, a), "agent:test")).toThrow(/^the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; nothing was removed$/);
    expect(ops.listItemNodes(copy).map((n) => n.id)).toEqual([a]);
    // a removal through the canvas ops is never sent: the peer stops, and the call that made it fails
    first.sent.length = 0;
    const { removing } = withWriteMarks({ removing: async () => { remove(copy, [a], "agent:test"); return peer.flush(copy); } });
    const call = removing();
    expect(first.sent).toEqual([]);
    expect(peer.live()).toBe(false);
    const ready = peer.ready();
    const second = await openPeerSocket(1, server); // this server confirms
    await ready;
    await expect(call).rejects.toThrow(/^the change did not reach the canvas: the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; /);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([a]);
    // on a confirmed connection the same removal goes out with its base
    second.sent.length = 0; // the base its sync step 2 went with
    remove(peer.doc, [a], "agent:test");
    expect(second.sent.map((m) => ("stateless" in m ? "base" : "update"))).toEqual(["base", "update"]);
  } finally { peer.close(); server.destroy(); }
});

it("sends no write at all on a connection whose server did not confirm it checks writes: a poster on a frame a person moved would be stored unchecked, so the peer stops", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), frame = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const left = ops.listItemNodes(server)[0]!.left;
  const peer = await openPeer(server, 0, { unchecked: true });
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc;
    first.sent.length = 0; first.frames.length = 0; first.updates.length = 0;
    // a write that rests on an entry the run read (a move of the frame here, like a poster set on it) is not sent
    const { writing } = withWriteMarks({ writing: async () => { ops.moveNodes(copy, [frame], 250, 0, "agent:test"); return peer.flush(copy); } });
    const call = writing();
    expect(first.sent).toEqual([]);
    expect(first.frames).toEqual([]);
    expect(peer.live()).toBe(false);
    // and nothing goes out on this connection after the stop, the step 2 that answers a later sync request included
    ops.placeItem(copy, { itemId: "b", itemKind: "image", x: 600, y: 0 }, "agent:test");
    const vector = Y.encodeStateVector(server);
    first.receive(MessageType.Sync, messageYjsSyncStep1, ...varUint(vector.length), ...vector);
    expect(first.frames).toEqual([]);
    const ready = peer.ready();
    await openPeerSocket(1, server);
    await ready;
    await expect(call).rejects.toThrow(/^the change did not reach the canvas: the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; /);
    expect(ops.listItemNodes(peer.doc).map((n) => [n.id, n.left])).toEqual([[frame, left]]);
  } finally { peer.close(); server.destroy(); }
});

it("sends none of the writes held for the sync when the sync starts unconfirmed: its step 2 never goes out, and the peer stops", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), frame = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const left = ops.listItemNodes(server)[0]!.left;
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!;
    first.receive(MessageType.SyncStatus, 1); // the server holds every write of the copy
    first.close(); // an ordinary drop: nothing unconfirmed, so the provider reconnects
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    ops.moveNodes(peer.doc, [frame], 250, 0, "agent:test"); // made offline: it waits for the next sync's step 2
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.handshake(server, { unchecked: true }); // this time the server says nothing of the check
    expect(second.frames).toEqual([]);
    expect(second.updates).toEqual([]);
    expect(peer.live()).toBe(false);
    await expect(peer.flush()).rejects.toThrow(/^the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; /);
    expect(ops.listItemNodes(server).map((n) => [n.id, n.left])).toEqual([[frame, left]]);
  } finally { peer.close(); server.destroy(); }
});

it("forgets the confirmation when the connection drops: a removal before the next one arrives is not sent", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    MockSocket.sockets[0]!.close(); // an ordinary drop: nothing unconfirmed, so the provider reconnects
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.handshake(server, { unchecked: true }); // this time the server says nothing of the check
    await vi.waitFor(() => expect(peer.provider.synced).toBe(true));
    second.sent.length = 0;
    remove(peer.doc, [a], "agent:test");
    expect(second.sent).toEqual([]);
    expect(peer.live()).toBe(false);
    await expect(peer.flush()).rejects.toThrow(/^the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; /);
  } finally { peer.close(); server.destroy(); }
});

it("confirms what a call reports that an earlier write of the copy placed by the message that carried it, never by another call's later write", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc, ack = () => first.receive(MessageType.SyncStatus, 1);
    ack(); // the sync step 2 the peer answered the server's step 1 with
    const node = (id: string) => copy.getMap<Y.Map<unknown>>("artboards").get(id);
    const { place, repeat } = withWriteMarks({
      place: async (itemId: string, x: number) => { const id = ops.placeItem(copy, { itemId, itemKind: "image", x, y: 0 }, "agent:test"); await peer.flush(copy); return id; },
      // a repeat that finds the node an earlier call placed writes nothing, and reports it
      repeat: async (id: string) => { noteHeld(copy, node(id)); return peer.flush(copy); },
    });
    const placingA = place("a", 0);
    ack();
    const a = await placingA;
    const placingB = place("b", 600); // b's acknowledgement is held back
    let bDone = false;
    void placingB.then(() => { bDone = true; });
    await expect(repeat(a)).resolves.toBeUndefined(); // rests on a alone, which the server holds
    expect(bDone).toBe(false);

    // a repeat that finds b waits for b's own acknowledgement
    const b = ops.listItemNodes(copy).find((n) => n.itemId === "b")!.id;
    let repeated = false;
    const repeating = repeat(b).then(() => { repeated = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(repeated).toBe(false);
    ack();
    await Promise.all([placingB, repeating]);
  } finally { peer.close(); server.destroy(); }
});

it("settles exact removals when the server starts the sync: a confirmation that comes later enables nothing", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0, { unchecked: true });
  try {
    const first = MockSocket.sockets[0]!, copy = peer.doc;
    expect(peer.provider.synced).toBe(true);
    first.confirm(); // after the sync: not what this connection was made with
    expect(() => peer.applyExact(copy, removalOf(copy, a), "agent:test")).toThrow(/^the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; nothing was removed$/);
    first.sent.length = 0;
    remove(copy, [a], "agent:test");
    expect(first.sent).toEqual([]);
    expect(peer.live()).toBe(false);
    await expect(peer.flush()).rejects.toThrow(/^the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent; /);
  } finally { peer.close(); server.destroy(); }
});

it("sends no removal on a confirmed connection before the server starts its sync: the sync step 2 with the copy's unsent writes goes first", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc(), a = ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    MockSocket.sockets[0]!.close(); // an ordinary drop: nothing unconfirmed, so the provider reconnects
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    const scope = new TextEncoder().encode("read-write");
    second.receive(MessageType.Auth, 2, scope.length, ...scope);
    second.confirm(); // confirmed, but the server has not started the sync
    const copy = peer.doc;
    expect(() => peer.applyExact(copy, removalOf(copy, a), "agent:test")).toThrow(/^the connection to the canvas had not finished its sync, so the removal was not sent; nothing was removed$/);
    expect(ops.listItemNodes(copy).map((n) => n.id)).toEqual([a]);
    remove(copy, [a], "agent:test"); // through the canvas ops: never sent, and the peer stops
    expect(second.sent).toEqual([]);
    expect(peer.live()).toBe(false);
    await expect(peer.flush()).rejects.toThrow(/^the connection to the canvas had not finished its sync, so the removal was not sent; /);
  } finally { peer.close(); server.destroy(); }
});

it("holds any write made before the server starts its sync, so it goes in the sync step 2 right after the state it was made on, never as an update without one", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  ops.placeItem(server, { itemId: "a", itemKind: "image", x: 0, y: 0 }, LOCAL);
  const peer = await openPeer(server, 0);
  try {
    MockSocket.sockets[0]!.close(); // an ordinary drop: nothing unconfirmed, so the provider reconnects
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    const scope = new TextEncoder().encode("read-write");
    second.receive(MessageType.Auth, 2, scope.length, ...scope);
    second.confirm(); // confirmed, but the server has not started the sync: a write sent now would carry no base it reads
    const copy = peer.doc, before = Y.snapshot(copy);
    const b = ops.placeItem(copy, { itemId: "b", itemKind: "image", x: 600, y: 0 }, "agent:test");
    expect(second.sent).toEqual([]);
    const flushed = peer.flush();
    const update = Y.encodeStateAsUpdate(server), vector = Y.encodeStateVector(server);
    second.receive(MessageType.Sync, messageYjsSyncStep2, ...varUint(update.length), ...update);
    second.receive(MessageType.Sync, messageYjsSyncStep1, ...varUint(vector.length), ...vector);
    await vi.waitFor(() => expect(second.frames).toContain("step2"));
    expect(second.frames).toEqual(["base", "step2"]);
    const base = second.sent.find((m) => "stateless" in m && m.stateless.startsWith("stash_exact_snapshot:"));
    expect(Y.equalSnapshots(readExactBase(base && "stateless" in base ? base.stateless : "")!, before)).toBe(true);
    for (const u of second.updates) Y.applyUpdate(server, u.update);
    expect(ops.listItemNodes(server).map((n) => n.id)).toContain(b);
    second.receive(MessageType.SyncStatus, 1);
    await flushed;
    expect(peer.live()).toBe(true);
  } finally { peer.close(); server.destroy(); }
});

it("answers the server's sync step 1 right after the state before the oldest write of the copy the server has not acknowledged, never a state that holds that write", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  const baseOf = (socket: MockSocket) => {
    const sent = socket.sent.find((m) => "stateless" in m && m.stateless.startsWith("stash_exact_snapshot:"));
    return readExactBase(sent && "stateless" in sent ? sent.stateless : "")!;
  };
  const reconnect = async (index: number, opts: { unchecked?: boolean } = {}) => {
    const socket = await vi.waitFor(() => { expect(MockSocket.sockets[index]?.syncRequested).toBe(true); return MockSocket.sockets[index]!; }, { timeout: 2500 });
    socket.handshake(server, opts);
    await vi.waitFor(() => expect(socket.frames).toContain("step2"));
    return socket;
  };
  const drop = async (socket: MockSocket) => { socket.close(); await vi.waitFor(() => expect(peer.provider.synced).toBe(false)); };
  try {
    const first = MockSocket.sockets[0]!;
    expect(first.frames).toEqual(["base", "step2"]); // the first sync too, with nothing new: the copy as it is
    expect(Y.equalSnapshots(baseOf(first), Y.snapshot(peer.doc))).toBe(true);
    first.receive(MessageType.SyncStatus, 1); // the server holds every write of the copy

    // a write goes out and is not acknowledged, then the connection drops and another write is made offline
    const before = Y.snapshot(peer.doc);
    const a = ops.placeItem(peer.doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, "agent:test");
    expect(first.frames).toEqual(["base", "step2", "base", "update"]); // a too goes right after the state it was made on
    await drop(first);
    const c = ops.placeItem(peer.doc, { itemId: "c", itemKind: "image", x: 600, y: 0 }, "agent:test");
    const second = await reconnect(1);
    expect(second.frames).toEqual(["base", "step2"]);
    // the base is the state before a: it holds neither a nor c, which the server may lack
    expect(Y.equalSnapshots(baseOf(second), before)).toBe(true);
    expect(Y.equalSnapshots(baseOf(second), Y.snapshot(peer.doc))).toBe(false);
    for (const u of second.updates) Y.applyUpdate(server, u.update);
    expect(ops.listItemNodes(server).map((n) => n.id).sort()).toEqual([a, c].sort());

    // once the server acknowledged everything, the next write starts a new base; acknowledged too, it is dropped
    second.receive(MessageType.SyncStatus, 1);
    const e = ops.placeItem(peer.doc, { itemId: "e", itemKind: "image", x: 1200, y: 0 }, "agent:test");
    for (const u of second.updates.slice(1)) Y.applyUpdate(server, u.update);
    second.receive(MessageType.SyncStatus, 1);
    await drop(second);
    const third = await reconnect(2);
    expect(third.frames).toEqual(["base", "step2"]);
    expect(Y.equalSnapshots(baseOf(third), Y.snapshot(peer.doc))).toBe(true); // the copy as it is: the server holds e
    expect(ops.listItemNodes(server).map((n) => n.id)).toContain(e);

    // a server that did not confirm the check gets no base, and no write either: the peer stops before its step 2
    await drop(third);
    ops.placeItem(peer.doc, { itemId: "d", itemKind: "image", x: 1800, y: 0 }, "agent:test");
    const fourth = await vi.waitFor(() => { expect(MockSocket.sockets[3]?.syncRequested).toBe(true); return MockSocket.sockets[3]!; }, { timeout: 2500 });
    fourth.handshake(server, { unchecked: true });
    expect(fourth.frames).toEqual([]);
    expect(peer.live()).toBe(false);
  } finally { peer.close(); server.destroy(); }
});

it("after the server acknowledged some of a connection's writes, the base before the next sync step 2 is the state before the oldest write it did not acknowledge", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  try {
    const first = MockSocket.sockets[0]!, ack = () => first.receive(MessageType.SyncStatus, 1);
    ack(); // the sync step 2
    ops.placeItem(peer.doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, "agent:test");
    const beforeB = Y.snapshot(peer.doc);
    ops.placeItem(peer.doc, { itemId: "b", itemKind: "image", x: 600, y: 0 }, "agent:test");
    ack(); // a's update: the server holds a, and b is on its way
    Y.applyUpdate(server, first.updates[1]!.update); // what the server stored: a
    first.close();
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    const beforeC = Y.snapshot(peer.doc);
    ops.placeItem(peer.doc, { itemId: "c", itemKind: "image", x: 1200, y: 0 }, "agent:test"); // made offline
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.handshake(server);
    await vi.waitFor(() => expect(second.frames).toContain("step2"));
    const base = second.sent.find((m) => "stateless" in m && m.stateless.startsWith("stash_exact_snapshot:"));
    const read = readExactBase(base && "stateless" in base ? base.stateless : "")!;
    expect(Y.equalSnapshots(read, beforeB)).toBe(true); // holds a, which the server acknowledged; not b or c
    expect(Y.equalSnapshots(read, beforeC)).toBe(false);
    // the step 2's acknowledgement covers b and c too: the next base is the copy as it is
    second.receive(MessageType.SyncStatus, 1);
    for (const u of second.updates) Y.applyUpdate(server, u.update);
    second.close();
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    const third = await vi.waitFor(() => { expect(MockSocket.sockets[2]?.syncRequested).toBe(true); return MockSocket.sockets[2]!; }, { timeout: 2500 });
    third.handshake(server);
    await vi.waitFor(() => expect(third.frames).toContain("step2"));
    const next = third.sent.find((m) => "stateless" in m && m.stateless.startsWith("stash_exact_snapshot:"));
    expect(Y.equalSnapshots(readExactBase(next && "stateless" in next ? next.stateless : "")!, Y.snapshot(peer.doc))).toBe(true);
  } finally { peer.close(); server.destroy(); }
});

it("connects with exactly one exact-writes parameter, asking for restores, whatever the configured sync URL carries", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const opening = CanvasPeer.open({ url: "ws://127.0.0.1:5831/sync?stash_exact=restores&stash_access=observe&region=a&stash_exact=removals", canvasId: "exact", documentName, token: "fixture", agentName: "test", timeoutMs: 4000 });
  const socket = await vi.waitFor(() => { expect(MockSocket.sockets[0]?.syncRequested).toBe(true); return MockSocket.sockets[0]!; });
  socket.handshake(server);
  const peer = await opening;
  try {
    expect(urls[0]).toBe("ws://127.0.0.1:5831/sync?region=a&stash_exact=restores");
  } finally { peer.close(); server.destroy(); }
});

it("reads the canvas as the sync server holds it: latest() asks with a sync step 1 and waits for the answer, which brings what the server stored but has not sent yet", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  try {
    const socket = MockSocket.sockets[0]!;
    socket.syncRequested = false;
    const other = ops.placeItem(server, { itemId: "b", itemKind: "image", x: 0, y: 0 }, LOCAL); // stored, not broadcast
    let read: Y.Doc | null = null;
    const reading = peer.latest().then((d) => { read = d; });
    await vi.waitFor(() => expect(socket.syncRequested).toBe(true)); // it asked
    await new Promise((r) => setTimeout(r, 50));
    expect(read).toBeNull(); // and waits for the answer
    const update = Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer.doc));
    socket.receive(MessageType.Sync, messageYjsSyncStep2, ...varUint(update.length), ...update);
    await reading;
    expect(read).toBe(peer.doc);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([other]);
  } finally { peer.close(); server.destroy(); }
});

it("drops the connection when a read of the canvas gets no answer in time, so the next read is answered by the next connection's sync instead of waiting for an answer that never comes", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0, { timeoutMs: 2500 });
  try {
    const first = MockSocket.sockets[0]!;
    first.receive(MessageType.SyncStatus, 1); // the sync step 2
    first.syncRequested = false;
    // the server never answers this read: it times out
    await expect(peer.latest()).rejects.toThrow("the sync server did not answer a request for the canvas");
    expect(first.syncRequested).toBe(true);
    const other = ops.placeItem(server, { itemId: "b", itemKind: "image", x: 0, y: 0 }, LOCAL); // stored, not broadcast
    // the next read: on the same connection the server's answer to it would count as the lost read's, and it would
    // wait for a second answer; the peer reconnects instead, and that connection's sync answers it
    let read: Y.Doc | null = null;
    const reading = peer.latest().then((d) => { read = d; });
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.syncRequested = false;
    second.handshake(server);
    // made while the connection was down, the read is answered by the sync itself; made once it was back, by the
    // server's answer to its own request
    await vi.waitFor(() => expect(read !== null || second.syncRequested).toBe(true));
    if (!read) { const u = Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer.doc)); second.receive(MessageType.Sync, messageYjsSyncStep2, ...varUint(u.length), ...u); }
    await reading;
    expect(read).toBe(peer.doc);
    expect(ops.listItemNodes(peer.doc).map((n) => n.id)).toEqual([other]);
    // and reads after it are answered on that connection, one answer each
    second.syncRequested = false;
    const again = peer.latest();
    await vi.waitFor(() => expect(second.syncRequested).toBe(true));
    const update = Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer.doc));
    second.receive(MessageType.Sync, messageYjsSyncStep2, ...varUint(update.length), ...update);
    await expect(again).resolves.toBe(peer.doc);
  } finally { peer.close(); server.destroy(); }
}, 15_000);

it("keeps one base for any number of writes made while the connection is down: the oldest, which the sync step 2 that carries them all goes after", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  const pending = () => (peer.provider as unknown as { pending: { size: number } }).pending.size;
  try {
    const first = MockSocket.sockets[0]!;
    first.receive(MessageType.SyncStatus, 1); // the sync step 2
    first.close();
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    const before = Y.snapshot(peer.doc);
    for (let i = 0; i < 40; i++) ops.placeItem(peer.doc, { itemId: `i${i}`, itemKind: "image", x: i * 600, y: 0 }, "agent:test");
    expect(pending()).toBe(1);
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.handshake(server);
    await vi.waitFor(() => expect(second.frames).toContain("step2"));
    const base = second.sent.find((m) => "stateless" in m && m.stateless.startsWith("stash_exact_snapshot:"));
    expect(Y.equalSnapshots(readExactBase(base && "stateless" in base ? base.stateless : "")!, before)).toBe(true);
    second.receive(MessageType.SyncStatus, 1); // the step 2 that carried all 40
    expect(pending()).toBe(0);
  } finally { peer.close(); server.destroy(); }
});

// The #4 review of 8b00c76: the bases of sent writes the server has not acknowledged are bounded. Past
// PENDING_BASES_MAX entries a write shares the newest entry, which keeps its older base until the server acknowledged
// every write it stands for: a base that holds nothing the server lacks, only older than it could be.
it("keeps at most PENDING_BASES_MAX bases for sent writes the server has not acknowledged: past it a write shares the newest entry, whose older base goes before the next sync step 2", async () => {
  vi.stubGlobal("WebSocket", MockSocket);
  const server = new Y.Doc();
  const peer = await openPeer(server, 0);
  const pending = () => (peer.provider as unknown as { pending: { size: number } }).pending.size;
  try {
    const first = MockSocket.sockets[0]!, ack = (n: number) => { for (let i = 0; i < n; i++) first.receive(MessageType.SyncStatus, 1); };
    ack(1); // the sync step 2
    const before: Y.Snapshot[] = [];
    for (let i = 0; i < 200; i++) { before.push(Y.snapshot(peer.doc)); ops.placeItem(peer.doc, { itemId: `i${i}`, itemKind: "image", x: i * 600, y: 0 }, "agent:test"); }
    expect(first.updates.filter((u) => u.type === messageYjsUpdate)).toHaveLength(200); // every write went out at once
    expect(pending()).toBe(PENDING_BASES_MAX);
    ack(10); // the first ten writes: their entries go, oldest first
    expect(pending()).toBe(PENDING_BASES_MAX - 10);
    ack(91); // up to write 100: only the shared entry (writes 63 to 199) is left, until write 199 is acknowledged
    expect(pending()).toBe(1);
    for (const u of first.updates.slice(1, 102)) Y.applyUpdate(server, u.update); // the server stored writes 0 to 100
    first.close();
    await vi.waitFor(() => expect(peer.provider.synced).toBe(false));
    const second = await vi.waitFor(() => { expect(MockSocket.sockets[1]?.syncRequested).toBe(true); return MockSocket.sockets[1]!; }, { timeout: 2500 });
    second.handshake(server);
    await vi.waitFor(() => expect(second.frames).toContain("step2"));
    const base = second.sent.find((m) => "stateless" in m && m.stateless.startsWith("stash_exact_snapshot:"));
    const read = readExactBase(base && "stateless" in base ? base.stateless : "")!;
    expect(Y.equalSnapshots(read, before[63]!)).toBe(true); // the shared entry's base: holds writes 0 to 62, all stored
    second.receive(MessageType.SyncStatus, 1); // the step 2 that carried writes 101 to 199
    expect(pending()).toBe(0);
  } finally { peer.close(); server.destroy(); }
});
