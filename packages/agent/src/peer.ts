import { HocuspocusProvider, MessageType, type ConstructableOutgoingMessage } from "@hocuspocus/provider";
import {
  canvasDocName, createCanvasDoc, EXACT_PARAM, EXACT_RESTORES, exactBaseMessage, parseDocumentName, readExactConfirmed, RESTORE_REFUSED_REASON,
  snapshotBefore, STALE_REMOVAL_REASON, UPDATE_REFUSED_REASON,
} from "@stash/doc";
import { messageYjsSyncStep1, messageYjsSyncStep2 } from "y-protocols/sync";
import * as Y from "yjs";
import { carryCanvasOrder } from "./canvas-order";
import { CanvasWriteRefused, ToolError } from "./errors";
import { heldClock, noteOwnCopy, noteWrite, writeMark, type WriteMark } from "./write-marks";

type ProviderEvent = "synced" | "unsyncedChanges" | "authenticationFailed" | "serverState";
const OBSERVE_PARAM = "stash_access", OBSERVE_QUERY = `?${OBSERVE_PARAM}=observe`, GRANT_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/**
 * A writer peer asks the sync server for exact restores (@stash/doc exact-writes.ts), the mode that checks every write
 * against the state it was made on, not only removals: a write of its that removes a node or group no longer as it saw
 * it, or that writes into, next to or under a node that changed past that state (a person removed, edited, moved or
 * relinked the frame a poster, layer or make link rests on), is refused whole, with RESTORE_REFUSED_REASON, and the
 * person's change stays. So a maker's dependent write (a frame's make link, its poster and other layers, storyboard and
 * site children) never lands on a frame that changed after the run last read it. Each write goes right after the state
 * it was made on. A server that checks says so on each connection before it starts the sync, and the peer settles that
 * when the sync starts: a confirmation after it counts for nothing. A write made before then waits for the peer's sync
 * step 2, which goes after its base. On a connection the server did not confirm, no write of the peer goes out at all
 * (UNCHECKED), because a server that does not know the check stores it unchecked, a poster on a frame a person moved or
 * relinked as much as a removal: the peer stops instead, and writes held for the sync are never sent in its step 2. A
 * removal also waits until the peer answered the server's sync (NOT_SYNCED), which must carry its unsent writes first.
 */
/** The sync URL with exactly one exact-writes parameter, asking for restores, whatever the configured URL carried. */
function exactUrl(url: string): string {
  const q = url.indexOf("?"), params = new URLSearchParams(q < 0 ? "" : url.slice(q + 1));
  params.delete(EXACT_PARAM);
  params.delete(OBSERVE_PARAM);
  params.append(EXACT_PARAM, EXACT_RESTORES);
  return `${q < 0 ? url : url.slice(0, q)}?${params}`;
}
export { RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON };
const UNCHECKED = "exact writes not confirmed", NOT_SYNCED = "exact removals before the sync";
const RELOADED = "this run's copy of the canvas is reloaded on its next call, so look at the canvas again";
/** Why the peer stopped, by the reason the sync server closed it with, or the peer's own (UNCHECKED). */
const CHANGED_FIRST = "the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change";
const CAUSES: Record<string, string> = {
  [RESTORE_REFUSED_REASON]: CHANGED_FIRST,
  [STALE_REMOVAL_REASON]: CHANGED_FIRST,
  [UPDATE_REFUSED_REASON]: "the sync server refused a change as invalid",
  [UNCHECKED]: "the sync server did not confirm that it checks this run's writes against the canvas, so the change was not sent",
  [NOT_SYNCED]: "the connection to the canvas had not finished its sync, so the removal was not sent",
};
const LOST = "connection lost", LOST_CAUSE = "the connection to the canvas dropped before the sync server confirmed a removal";
const stopped = (reason: string) => new CanvasWriteRefused(reason, `${CAUSES[reason] ?? LOST_CAUSE}; ${RELOADED}`);
const ownClock = (copy: Y.Doc, client: number) => Y.decodeStateVector(Y.encodeStateVector(copy)).get(client) ?? 0;
/** Where a write stands with the sync server (write-marks.ts): `at` 0 is the sync step 2 of connection `epoch` or later. */
type Ack = Pick<WriteMark, "epoch" | "at">;
const STEP2 = 0;
const LOST_WRITE: Ack & { lost: true } = { epoch: Infinity, at: STEP2, lost: true };
/**
 * Which sync message a message from the sync server is (y-protocols: step 1, which the provider answers with its own
 * step 2 at once; step 2, the server's answer to the provider's step 1; an update), or -1 for any other message.
 */
function syncKind(data: unknown): number {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
  if (!bytes) return -1;
  let pos = 0;
  const varUint = () => { let n = 0, shift = 0; for (;;) { const b = bytes[pos++]; if (b === undefined) return -1; n += (b & 0x7f) * 2 ** shift; shift += 7; if (b < 0x80) return n; } };
  const keyLength = varUint();
  if (keyLength < 0) return -1;
  pos += keyLength; // the routing key (the document name)
  return varUint() === MessageType.Sync ? varUint() : -1;
}
/** The base of a write of this copy that the sync server may not hold yet, with the message that carried it. */
type Base = Ack & { snapshot: Y.Snapshot };
/**
 * The most entries CanvasProvider keeps for writes it sent at once and the server has not acknowledged. Past it, a
 * new write shares the newest such entry (keepSent), so a server that stops acknowledging while the call writes on
 * holds this many snapshots at most, not one per write.
 */
export const PENDING_BASES_MAX = 64;
/**
 * The bases of writes the sync server may not hold yet, oldest first. An array with a head index, compacted once the
 * dropped part is at least half of it, so dropping the oldest never moves every entry behind it (no Array.shift).
 */
class BaseQueue {
  private items: (Base | undefined)[] = [];
  private head = 0;
  get size(): number { return this.items.length - this.head; }
  get first(): Base | undefined { return this.items[this.head]; }
  get last(): Base | undefined { return this.size ? this.items[this.items.length - 1] : undefined; }
  push(base: Base): void { this.items.push(base); }
  /** Drops the oldest entries while `done` holds for them. */
  dropWhile(done: (base: Base) => boolean): void {
    while (this.size && done(this.first!)) this.items[this.head++] = undefined;
    if (!this.size) { this.items = []; this.head = 0; }
    else if (this.head >= 32 && this.head * 2 >= this.items.length) { this.items = this.items.slice(this.head); this.head = 0; }
  }
}
class CanvasProvider extends HocuspocusProvider {
  /**
   * Told, with the reason, of a change of this peer that was not sent and must never go out unchecked: a removal while
   * the connection was not live (LOST), or any write on a connection whose server did not confirm it checks writes
   * (UNCHECKED), including writes held for the sync when it starts unconfirmed. The peer stops and reloads its copy
   * (CanvasPeer.watch), so the change never goes out, neither later on this connection nor in the sync step 2 of this
   * or the next one, where the server would read it without the base it was made on.
   */
  onWithheld: ((reason: string) => void) | null = null;
  /**
   * Whether the sync server confirmed, on this connection, that it checks this peer's writes (exactConfirmedMessage),
   * settled at the connection's first sync message from the server: the server confirms before it syncs, so a
   * confirmation after that is not one this connection was made with, and changes nothing.
   */
  private exactOk = false;
  private exactSettled = false;
  /**
   * The server's sync step 2 messages on this connection, and the sync step 1 messages this provider sent on it (the
   * connection's own, then each request for the server's state): the server answers each step 1 with one step 2, in
   * the order they were sent, so the n-th step 2 answers the n-th step 1 and no other.
   */
  private serverStates = 0;
  private asked = 0;
  /**
   * The sync server acknowledges, in the order they were sent, each update message and the sync step 2 that answers its
   * step 1 (Hocuspocus SyncStatus). Per connection (`epoch`, counted at each sync), the peer counts those messages and
   * the acknowledgements, so a write is confirmed when the acknowledgement of the message that carried it arrives, never
   * held up by a later write that is still on its way.
   */
  private epoch = 0;
  private issued = 0;
  private acks = 0;
  private step2At: number | null = null;
  /** This copy's own clock when the connection's sync started, and after each message counted in `issued`, in order. */
  private from = 0;
  private after: number[] = [];
  /**
   * The state each write of this copy that the sync server may not hold yet was made on (snapshotBefore of its
   * transaction), oldest first, with the message that carried it (`at` on connection `epoch`, or STEP2 for a write not
   * sent at once, which the next sync step 2 carries). An entry goes once the server acknowledged its message, or the
   * step 2 that carried it. The oldest is the base before a sync step 2: it never holds a write the server may lack.
   * Writes not sent at once share one acknowledgement (the step 2 covers them all), so only the oldest of a run of them
   * is kept (hold()): however long the connection is down, they take one entry. A sent write keeps its own until the
   * server acknowledges the message that carried it, up to PENDING_BASES_MAX entries (keepSent).
   */
  private pending = new BaseQueue();
  /** Notes a write not sent at once, made on `snapshot`, unless an older one that the same step 2 carries is noted. */
  private hold(unsent: Ack, snapshot: Y.Snapshot): void {
    const last = this.pending.last;
    if (last && last.at === STEP2 && last.epoch === unsent.epoch) return;
    this.pending.push({ ...unsent, snapshot });
  }
  /**
   * Notes a write sent at once in message `at`, made on `snapshot`. Past PENDING_BASES_MAX entries it shares the newest
   * entry, when that one is a message of this connection: the entry keeps its older base and goes only once the server
   * acknowledged `at` too (it acknowledges in order, so that covers both). An older base holds no write the server lacks
   * either, so a step 2 sent after it is checked no less; it can only make the server refuse a write sooner.
   */
  private keepSent(at: Ack, snapshot: Y.Snapshot): void {
    const last = this.pending.last;
    if (this.pending.size >= PENDING_BASES_MAX && last && last.epoch === at.epoch && last.at !== STEP2) { last.at = at.at; return; }
    this.pending.push({ ...at, snapshot });
  }
  /** The last removal of this peer that went out, until the server acknowledges it. */
  private removalAt: Ack | null = null;
  /** Set when the peer stops on this provider: a write after that is never sent, and is noted as lost. */
  private dead = false;
  get socketOpen(): boolean { return this.configuration.websocketProvider.webSocket?.readyState === WebSocket.OPEN; }
  /** Nothing goes out once the peer stopped on this provider (retire): its unchecked writes, in a step 2 say, least of all. */
  override send(message: ConstructableOutgoingMessage, args: unknown): void { if (this.socketOpen && !this.dead) super.send(message, args); }
  override startSync(): void {
    this.epoch++; this.issued = 0; this.acks = 0; this.step2At = null; this.exactOk = false; this.exactSettled = false; this.serverStates = 0;
    this.from = ownClock(this.document, this.document.clientID); this.after = [];
    const sent = this.socketOpen;
    super.startSync();
    this.asked = sent ? 1 : 0;
  }
  override onMessage(event: MessageEvent): void {
    const kind = syncKind(event.data), step1 = kind === messageYjsSyncStep1;
    if ((step1 || kind === messageYjsSyncStep2) && !this.exactSettled) {
      this.exactSettled = true;
      // a sync that starts unconfirmed would carry this copy's writes the server lacks, unchecked, in the step 2 that
      // answers its step 1: the peer stops first, and sends nothing more on this provider
      if (!this.exactOk && this.pending.size && !this.dead) this.onWithheld?.(UNCHECKED);
    }
    // The provider answers the server's step 1 with a step 2 that carries every write of this copy the server lacks,
    // those made while the connection was down included. On a connection that checks writes it goes right after the
    // state they were made on, like an update: the state before the oldest write the server has not acknowledged, or,
    // when it acknowledged every write of this copy, the copy as it is now, which then holds nothing the server lacks.
    if (step1 && this.exactOk && this.socketOpen && !this.dead) this.sendStateless(exactBaseMessage(this.pending.first?.snapshot ?? Y.snapshot(this.document)));
    super.onMessage(event);
    // the provider answered it with its sync step 2, which the server acknowledges in turn
    // `step2At` is the connection's first step 2, which carried every write of this copy the server lacked: a later one
    // (the answer to the server's step 1 after a request for its state) carries only writes made since, like an update
    if (step1 && this.socketOpen) { const at = ++this.issued; this.step2At ??= at; this.after.push(ownClock(this.document, this.document.clientID)); }
    if (kind === messageYjsSyncStep2) { this.serverStates++; this.emit("serverState", {}); }
  }
  override receiveStateless(payload: string): void {
    if (!this.exactSettled && readExactConfirmed(payload) === EXACT_RESTORES) this.exactOk = true;
    super.receiveStateless(payload);
  }
  override decrementUnsyncedChanges(): void {
    this.acks++;
    // the server holds what this acknowledgement covers: the writes its message carried and, once it covers this
    // connection's first sync step 2, every write that step carried (those not sent at once, or lost with a connection)
    // only the oldest still waiting is read (the base before a sync step 2), so the entries behind it can wait with it
    this.pending.dropWhile((base) => this.covers(base));
    super.decrementUnsyncedChanges();
  }
  override documentUpdateHandler(update: Uint8Array, origin: unknown, _doc?: Y.Doc, tr?: Y.Transaction): void {
    if (origin === this) return super.documentUpdateHandler(update, origin);
    // where the running tool call's write stands, sent or not: its confirmation is read against that (write-marks.ts)
    const clock = ownClock(this.document, this.document.clientID);
    if (this.dead) return noteWrite(this.document, { clock, ...LOST_WRITE });
    const removal = !!tr && removesEntry(tr), before = tr ? snapshotBefore(tr) : Y.snapshot(this.document);
    // Before the sync settles the peer does not know yet whether the server checks its writes, which then need a base,
    // so a write made then waits for the sync step 2, which goes right after the oldest base still waiting.
    // On a live connection whose server did not confirm it checks writes, no write goes out: it would be stored
    // unchecked, a poster on a frame a person moved as much as a removal (UNCHECKED). One made offline waits for the
    // next sync, which settles it the same way.
    const live = this.isAuthenticated && this.socketOpen && this.exactSettled;
    const held = removal ? this.removalBlock() : live && !this.exactOk ? UNCHECKED : null;
    if (!live || held) {
      const unsent = this.unsent();
      this.hold(unsent, before);
      noteWrite(this.document, { clock, ...unsent });
      if (removal || held) this.onWithheld?.(held ?? LOST);
      return;
    }
    // On a connection that checks this peer's writes, each change is sent right after the state it was made on (a
    // snapshot: its state vector and its deletions, since a deletion advances no clock). The server reads a base for the
    // next sync message only, and in restores mode needs it for every change that writes a canvas entry.
    if (this.exactOk) this.sendStateless(exactBaseMessage(before));
    super.documentUpdateHandler(update, origin);
    const at: Ack = { epoch: this.epoch, at: ++this.issued };
    this.keepSent(at, before);
    this.after.push(clock);
    if (removal) this.removalAt = at;
    noteWrite(this.document, { clock, ...at });
  }
  /**
   * Why a removal may not go out now, or null when it may: the connection is live, its sync has started (so the
   * provider's step 2 went out with the writes it lacked), and the server confirmed it checks this peer's writes.
   */
  removalBlock(): string | null {
    if (!this.isAuthenticated || !this.socketOpen) return LOST;
    if (!this.exactSettled || this.step2At === null) return NOT_SYNCED;
    return this.exactOk ? null : UNCHECKED;
  }
  /**
   * Asks the sync server for what it holds (a sync step 1) and returns which of its step 2 messages answers this one:
   * once that one arrived, this copy holds everything the server held when it answered. Two requests on their way at
   * once wait for their own answers, so the later one never takes the earlier one's, which can predate a change the
   * later one must see. A request not sent (the socket is down) is answered by the next connection's sync.
   */
  requestServerState(): { epoch: number; want: number } {
    const sent = this.socketOpen;
    this.forceSync();
    return { epoch: this.epoch, want: sent ? ++this.asked : Infinity };
  }
  /** Whether this copy holds what the server held when it answered `asked`: a later connection's sync counts too. */
  answered(asked: { epoch: number; want: number }): boolean {
    return asked.epoch === this.epoch ? this.serverStates >= asked.want : this.serverStates > 0;
  }
  /**
   * Gives up on a request for the server's state that got no answer in time. Answers are counted in order, so a later
   * request on this connection would take the next answer for the lost one's and wait for one more that never comes:
   * the connection is dropped instead (as any drop: unacknowledged writes go in the next sync step 2 with their base, an
   * unconfirmed removal stops the peer), and the next connection's sync answers every read made after it.
   */
  abandon(asked: { epoch: number; want: number }): void {
    if (asked.epoch !== this.epoch || this.answered(asked) || this.dead) return;
    this.configuration.websocketProvider.webSocket?.close();
  }
  /** A write not sent now goes in the sync step 2 of this connection, if that is still to come, or of the next one. */
  private unsent(): Ack { return { epoch: this.step2At === null ? this.epoch : this.epoch + 1, at: STEP2 }; }
  /** The acknowledgement that covers everything this peer wrote so far. */
  written(): Ack { return this.isAuthenticated && this.socketOpen && this.step2At !== null ? { epoch: this.epoch, at: this.issued } : this.unsent(); }
  /**
   * The acknowledgement after which the sync server holds this copy's own writes below `clock`: the first message that
   * carried the last of them, or this connection's sync step 2 for those made before it, whichever comes later.
   */
  heldAck(clock: number): Ack {
    if (this.step2At === null) return { epoch: this.epoch, at: STEP2 };
    if (clock <= this.from) return { epoch: this.epoch, at: this.step2At };
    const i = this.after.findIndex((c) => c >= clock);
    return i < 0 ? this.unsent() : { epoch: this.epoch, at: Math.max(i + 1, this.step2At) };
  }
  /** Whether the sync server acknowledged what `ack` stands for: then it holds that write. */
  covers(ack: Ack): boolean {
    if (ack.epoch === this.epoch && ack.at !== STEP2) return this.acks >= ack.at;
    if (ack.epoch > this.epoch) return false;
    // this connection's sync step 2 carried whatever the server lacked of this copy
    return this.step2At !== null && this.acks >= this.step2At;
  }
  /** Notes a removal that went out through applyExact (the update handler notes those it sees itself). */
  removalSent(): void { this.removalAt = this.written(); }
  get removalPending(): boolean { return this.removalAt !== null && !this.covers(this.removalAt); }
  /** The peer stopped on this provider: nothing more goes out, and a write to its copy is lost. */
  retire(): void { this.dead = true; }
  private destroyed = false;
  override destroy(): void {
    this.dead = true;
    super.destroy();
    if (this.destroyed) return;
    this.destroyed = true;
    // a write to this copy after now is never sent: note it as lost, so no call confirms it by an earlier write
    const doc = this.document;
    doc.on("update", (_u: Uint8Array, origin: unknown) => { if (origin !== this) noteWrite(doc, { clock: ownClock(doc, doc.clientID), ...LOST_WRITE }); });
  }
}
/** Whether a transaction deletes an entry of artboards or sections (a node or group, or a value set over one). */
function removesEntry(tr: Y.Transaction): boolean {
  if (!tr.deleteSet.clients.size) return false;
  const roots = new Set([tr.doc.share.get("artboards"), tr.doc.share.get("sections")]);
  let found = false;
  Y.iterateDeletedStructs(tr, tr.deleteSet, (s) => { if (!found && s instanceof Y.Item && s.parentSub !== null && roots.has(s.parent as never)) found = true; });
  return found;
}
class ObserveProvider extends CanvasProvider { override documentUpdateHandler(): void {} }

function waitFor(p: HocuspocusProvider, events: ProviderEvent[], done: () => boolean, timeoutMs: number, message: string): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const off = () => { clearTimeout(t); for (const e of events) p.off(e, check); };
    const check = () => { if (done()) { off(); resolve(); } };
    const t = setTimeout(() => { off(); reject(new ToolError(message)); }, timeoutMs);
    for (const e of events) p.on(e, check);
  });
}

type OpenOptions = { url: string; canvasId: string; documentName: string; token: string | (() => Promise<string>); agentName: string; timeoutMs?: number; observe?: true };

/** A provider synced on a fresh canvas copy, or the open's error. */
async function connect(o: OpenOptions, observe: boolean, timeoutMs: number): Promise<{ doc: Y.Doc; provider: CanvasProvider }> {
  const doc = createCanvasDoc();
  let provider!: CanvasProvider;
  await new Promise<void>((resolve, reject) => {
    const fail = (e: Error) => { clearTimeout(t); provider?.destroy(); doc.destroy(); reject(e); };
    const t = setTimeout(() => fail(new Error(`could not sync canvas ${o.canvasId} within ${timeoutMs} ms; is the sync server running?`)), timeoutMs);
    const Provider = observe ? ObserveProvider : CanvasProvider;
    provider = new Provider({
      url: observe ? o.url.replace(/\/+$/, "") + OBSERVE_QUERY : exactUrl(o.url), ...(observe ? { awareness: null } : {}),
      name: o.documentName, token: o.token, document: doc,
      onSynced: ({ state }) => { if (!state) return; if (observe && provider.authorizedScope !== "readonly") return fail(new Error("the sync server did not admit the observer read only")); clearTimeout(t); resolve(); },
      onAuthenticationFailed: () => fail(new Error("the sync server refused the canvas")),
    });
  });
  if (!observe) provider.setAwarenessField("user", { name: o.agentName, kind: "agent" });
  return { doc, provider };
}

export class CanvasPeer {
  private current: { doc: Y.Doc; provider: CanvasProvider };
  /** Set when the server refused a write, or the connection dropped under an unconfirmed removal. */
  private broken: CanvasWriteRefused | null = null;
  private reopening: Promise<void> | null = null;
  private readonly onBreak = new Set<() => void>();
  /** The copies a reload replaced, each with the reason the peer stopped. */
  private readonly retired = new WeakMap<Y.Doc, string>();
  /** The Yjs client ids of every copy this peer used: what they hold is this run's (write-marks.ts ownClients). */
  private readonly clients = new Set<number>();

  private constructor(readonly canvasId: string, first: { doc: Y.Doc; provider: CanvasProvider }, private readonly timeoutMs: number, readonly workspaceId: string, readonly observe: boolean, private readonly o: OpenOptions) {
    this.current = first;
    noteOwnCopy(first.doc, this.clients);
    this.watch(first.provider);
  }

  static async open(o: OpenOptions): Promise<CanvasPeer> {
    const identity = parseDocumentName(o.documentName);
    if (!identity || identity.canvasId !== o.canvasId || identity.subdocGuid !== null || !o.token) throw new Error("explicit canvas grant required");
    const observe = o.observe === true;
    if (observe && o.url.includes("?")) throw new Error("observer sync URL must carry no query");
    const timeoutMs = o.timeoutMs ?? 10_000;
    return new CanvasPeer(o.canvasId, await connect(o, observe, timeoutMs), timeoutMs, identity.workspaceId, observe, o);
  }
  /** The canvas copy. A refused write replaces it on the next ready(), so read it there, never keep it across calls. */
  get doc(): Y.Doc { return this.current.doc; }
  get provider(): CanvasProvider { return this.current.provider; }

  private watch(provider: CanvasProvider): void {
    // A dropped socket resends unconfirmed writes in its next sync step 2, without the base a removal was made on, so the
    // server cannot check it as made. So under an unconfirmed removal of this peer, whichever tool made it (remove_nodes,
    // a live panel's removal, a paired agent's direct one), the peer stops instead and reloads its copy; and a removal it
    // could not send (the connection down), or any write on a connection that did not confirm exact writes, stops it at
    // once, so nothing ever resends it.
    provider.onWithheld = (reason) => this.stop(provider, reason);
    provider.on("close", ({ event }: { event?: { reason?: unknown } }) => {
      const reason = typeof event?.reason === "string" ? event.reason : "";
      const refused = Object.hasOwn(CAUSES, reason);
      if (refused || provider.removalPending) this.stop(provider, refused ? reason : LOST);
    });
  }
  /** Stops the peer on `provider`: its copy is reloaded on the next ready(), and nothing more is sent from this one. */
  private stop(provider: CanvasProvider, reason: string): void {
    if (provider !== this.current.provider || this.broken) return;
    this.broken = stopped(reason);
    provider.retire();
    for (const notify of [...this.onBreak]) notify();
    setTimeout(() => { try { provider.destroy(); } catch { /* already gone */ } }, 0);
  }
  private closed = false;
  /** A fresh copy from the server after a refusal: whatever this peer wrote that the server did not store is dropped. */
  private reopen(): Promise<void> {
    if (this.closed) return Promise.reject(new ToolError("the canvas connection is closed"));
    return (this.reopening ??= (async () => {
      if (this.closed) throw new ToolError("the canvas connection is closed");
      const old = this.current;
      try { old.provider.destroy(); } catch { /* already gone */ }
      const next = await connect(this.o, this.observe, this.timeoutMs);
      if (this.closed) {
        try { next.provider.destroy(); } catch { /* already gone */ }
        next.doc.destroy();
        throw new ToolError("the canvas connection is closed");
      }
      this.current = next;
      noteOwnCopy(this.current.doc, this.clients);
      this.retired.set(old.doc, this.broken?.reason ?? LOST);
      // calls queued on the old copy and calls on the new one keep one order (canvas-order.ts)
      carryCanvasOrder(old.doc, this.current.doc);
      this.watch(this.current.provider);
      this.broken = null;
      // the old copy is not destroyed: a call that still holds it may write to it, and that write is noted as lost
      // (CanvasProvider.destroy), never confirmed by what the call wrote there before
    })().catch((e) => { throw e instanceof ToolError ? e : new ToolError(e instanceof Error ? e.message.slice(0, 300) : "could not reload the canvas"); }).finally(() => { this.reopening = null; }));
  }
  async ready(): Promise<void> {
    if (this.closed) throw new ToolError("the canvas connection is closed");
    if (this.broken) await this.reopen();
    if (this.closed) throw new ToolError("the canvas connection is closed");
    return waitFor(this.provider, ["synced"], () => this.provider.synced, this.timeoutMs, "lost the sync connection and it did not come back");
  }
  live(): boolean { return !this.closed && !this.broken && this.provider.socketOpen && this.provider.synced; }
  /**
   * The current copy once it holds everything the sync server holds now: a sync round trip on the live connection, or
   * the copy reloaded after a refusal. A call reads this after the server confirmed its writes, to see the writes of
   * others that the server stored before or with them: the server's broadcast of those can come after this run's
   * acknowledgement, but its answer to a sync step 1 is read from the document it stores.
   */
  async latest(): Promise<Y.Doc> {
    await this.ready();
    const p = this.provider, asked = p.requestServerState();
    await new Promise<void>((resolve, reject) => {
      const broke = () => { this.onBreak.delete(broke); resolve(); }; // refused: ready() below reloads the copy
      this.onBreak.add(broke);
      waitFor(p, ["serverState"], () => p.answered(asked), this.timeoutMs, "the sync server did not answer a request for the canvas").then(
        () => { this.onBreak.delete(broke); resolve(); },
        (e) => { this.onBreak.delete(broke); p.abandon(asked); reject(e); },
      );
    });
    if (this.broken) await this.ready();
    return this.doc;
  }
  /**
   * Applies an update the sync server checks as an exact removal: sent at once as its own update message, never in a
   * later sync step 2 (a dropped connection before the server confirms it breaks the peer instead). `doc` must be the
   * copy the update was made from.
   */
  applyExact(doc: Y.Doc, update: Uint8Array, origin: unknown): void {
    if (this.observe) throw new ToolError("an observer cannot write to the canvas");
    if (doc !== this.doc) throw new ToolError("the canvas copy was reloaded while this change was prepared");
    const p = this.provider;
    if (this.broken || !p.socketOpen || !p.isAuthenticated) throw new ToolError("the connection to the canvas is not live");
    const held = p.removalBlock();
    if (held) throw new ToolError(`${CAUSES[held] ?? LOST_CAUSE}; nothing was removed`);
    Y.applyUpdate(doc, update, origin);
    p.removalSent();
  }
  /**
   * Waits for the sync server to confirm this peer's writes. With `written`, the copy a call wrote to, it confirms what
   * the call wrote there (confirm()); without, everything written to the current copy so far, and a refusal or a dropped
   * exact removal rejects with CanvasWriteRefused.
   */
  flush(written?: Y.Doc): Promise<void> {
    if (written) return this.confirm(written);
    if (this.observe) return Promise.reject(new ToolError("an observer cannot write to the canvas"));
    return this.settle(this.provider, this.provider.written());
  }
  /** Waits for the sync server's acknowledgement `ack` on `p`, the current provider; a refusal rejects at once. */
  private settle(p: CanvasProvider, ack: Ack): Promise<void> {
    if (this.broken) return Promise.reject(this.broken);
    return new Promise<void>((resolve, reject) => {
      const broke = () => { this.onBreak.delete(broke); reject(this.broken); };
      this.onBreak.add(broke);
      waitFor(p, ["synced", "unsyncedChanges"], () => p.covers(ack), this.timeoutMs, "the sync server did not confirm the write").then(
        () => { this.onBreak.delete(broke); resolve(); },
        (e) => { this.onBreak.delete(broke); reject(this.broken ?? e); },
      );
    });
  }
  /**
   * Waits until the sync server holds what the running tool call wrote in `written`, a copy of the canvas this peer gave
   * out. While that copy is current and nothing is refused, that is the server's acknowledgement of the message that
   * carried the call's last write there, so a later write still on its way, the call's or another's, does not hold it
   * up. When a reload replaced the copy, or the server refuses a write while this waits, the answer is read from the
   * reloaded copy, which came from the server: the call's writes under the copy's own client id are there, or this
   * rejects with CanvasWriteRefused and they never reached the canvas. A write made to the copy after the peer stopped
   * on it is never sent, so a call that made one is never confirmed, whatever it wrote there before.
   * What the call wrote is fixed before anything is awaited: its write mark (write-marks.ts), or outside a tool call
   * everything written to the copy so far. A later write to the same copy, refused or never sent, does not change it.
   * What a call reports that this copy wrote before it (write-marks.ts noteHeld), such as a placement a repeat finds, is
   * confirmed the same way, by the message that carried its last write: a call with nothing else to confirm never waits
   * for writes it does not rest on.
   */
  private async confirm(written: Y.Doc): Promise<void> {
    if (this.observe) throw new ToolError("an observer cannot write to the canvas");
    const live = written === this.current.doc ? this.current.provider : null;
    const own = writeMark(written), held = heldClock(written), marks: WriteMark[] = own ? [own] : [];
    if (held !== undefined) marks.push({ clock: held, ...(live ? live.heldAck(held) : { epoch: Infinity, at: STEP2 }) });
    if (!marks.length) marks.push({ clock: ownClock(written, written.clientID), ...(live ? live.written() : { epoch: Infinity, at: STEP2 }) });
    const lost = marks.some((m) => m.lost), clock = Math.max(...marks.map((m) => m.clock));
    if (live && !this.broken && !lost) {
      try { for (const m of marks) await this.settle(live, m); return; } catch (e) { if (!(e instanceof CanvasWriteRefused)) throw e; }
    }
    const reason = this.retired.get(written) ?? (written === this.current.doc ? this.broken?.reason ?? LOST : undefined);
    await this.ready();
    // a reloaded copy is a new Yjs client, so the old copy's id counts only what the server stored from it
    if (reason !== undefined && !lost && ownClock(this.current.doc, written.clientID) >= clock) return;
    const cause = reason === undefined ? "the copy of the canvas it was made in is not this run's" : CAUSES[reason] ?? LOST_CAUSE;
    const what = lost && reason !== undefined ? `it was written to a copy of the canvas this run had already dropped (${cause})` : cause;
    throw new CanvasWriteRefused(reason ?? "unknown copy", `the change did not reach the canvas: ${what}; this run's copy of the canvas was reloaded, so look at the canvas again`);
  }
  close(): void {
    this.closed = true;
    try { this.provider.destroy(); } catch { /* destroyed already after a refusal */ }
    this.doc.destroy();
  }
}

export function freshGrantToken(first: { documentName: string; token: string }, fetchGrant: () => Promise<{ documentName: string; token: string }>): () => Promise<string> {
  let unused: string | null = first.token, last = first.token;
  return async () => {
    if (unused !== null) { const token = unused; unused = null; return token; }
    let grant: { documentName: string; token: string };
    try { grant = await fetchGrant(); } catch (e) { if (e instanceof Error && e.message === "canvas grant refused") throw e; return last; }
    if (grant.documentName !== first.documentName) throw new Error("canvas grant refused");
    return (last = grant.token);
  };
}

async function parseGrant(res: Response, validDoc: (docName: unknown) => boolean): Promise<{ documentName: string; token: string }> {
  if (!res.ok) throw new Error("canvas grant refused");
  const g = (await res.json().catch(() => null)) as { documentName?: unknown; token?: unknown } | null;
  if (!g || typeof g !== "object" || typeof g.documentName !== "string" || !validDoc(g.documentName) || typeof g.token !== "string" || !GRANT_TOKEN_RE.test(g.token))
    throw new Error("canvas grant refused");
  return { documentName: g.documentName, token: g.token };
}

export async function fetchOpenPeerGrant(api: string, canvasId: string, signal?: AbortSignal): Promise<{ documentName: string; token: string }> {
  const url = new URL(api);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol !== "http:" || url.username || url.password) throw new Error("loopback grant endpoint required");
  const res = await fetch(api.replace(/\/$/, "") + `/canvases/${encodeURIComponent(canvasId)}/sync-grant`, { method: "POST", headers: { origin: url.origin }, redirect: "error", ...(signal ? { signal } : {}) });
  return parseGrant(res, (d) => d === canvasDocName("personal", canvasId));
}

export async function fetchRunPeerGrant(api: (path: string, init?: RequestInit) => Promise<Response>, canvasId: string) {
  const res = await api(`/canvases/${encodeURIComponent(canvasId)}/sync-grant`, { method: "POST" });
  return parseGrant(res, (d) => { const id = typeof d === "string" ? parseDocumentName(d) : null; return !!id && id.canvasId === canvasId && id.subdocGuid === null; });
}
