import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addCard, getCard, listFrames, setCardFields } from "@stash/doc";
import {
  agentModelEntry, CARD_LIMITS, ChatRequestSchema, framePreset, LOOP_LAST_REPLY_MAX, LOOP_NOTE_MAX, LOOP_SEATS_MAX,
  LoopNoteRowSchema, scopeKey, type AgentModel, type ChatEvent, type ChatRequest, type LoopErrorCode, type LoopEvent,
  type LoopNoteRow, type LoopPeer, type LoopRequest, type LoopStatus, type StoreScope,
} from "@stash/schema";
import type * as Y from "yjs";
import { openCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { agentServerConfig } from "./config";
import { groupGone, loopAdmissionRefusal } from "./fence";
import { runnerAvailability } from "./models";
import { assertOpenCanvas, ChatRefused, runChat } from "./runner";
import { agentGlobals, AsyncQueue, type LoopReservation } from "./state";

export const LOOP_LOCK_WAIT_MS = 120_000;
export const LOOP_LOCK_TTL_MS = 60_000;
const LANE_GAP = 600, NOTES_WIDTH = 560, NOTES_HEIGHT = 720;
const NOTES_ORIGIN = (loopId: string) => `agent:loop.${loopId}` as const;

export class LoopRefused extends Error {
  constructor(readonly status: number, readonly code: LoopErrorCode, message: string) { super(message); }
}

export interface LoopRun { loopId: string; events: AsyncIterableIterator<LoopEvent>; stop(): void; }

export function writeLock(live: (id: string) => boolean = () => false) {
  let holder: { id: string; lease: string; timer: NodeJS.Timeout } | null = null;
  let waiting: { id: string; resolve: (lease: string | null) => void; timer: NodeJS.Timeout }[] = [];
  let closed = false;
  const grant = (id: string, resolve: (lease: string | null) => void) => {
    const lease = randomBytes(16).toString("hex");
    const expire = () => {
      if (holder?.lease !== lease) return;
      if (live(id)) holder.timer = setTimeout(expire, LOOP_LOCK_TTL_MS).unref();
      else next();
    };
    holder = { id, lease, timer: setTimeout(expire, LOOP_LOCK_TTL_MS).unref() };
    resolve(lease);
  };
  const next = () => {
    if (holder) clearTimeout(holder.timer);
    holder = null;
    const w = waiting.shift();
    if (!w) return;
    clearTimeout(w.timer);
    grant(w.id, w.resolve);
  };
  return {
    acquire(id: string): Promise<string | null> {
      if (closed) return Promise.resolve(null);
      if (!holder) return new Promise((r) => grant(id, r));
      return new Promise((resolve) => {
        const w = { id, resolve, timer: setTimeout(() => { waiting = waiting.filter((x) => x !== w); resolve(null); }, LOOP_LOCK_WAIT_MS).unref() };
        waiting.push(w);
      });
    },
    release(id: string, lease: string): boolean {
      if (holder?.id !== id || holder.lease !== lease) return false;
      next();
      return true;
    },
    drop(id: string) {
      for (const w of waiting.filter((x) => x.id === id)) { clearTimeout(w.timer); w.resolve(null); }
      waiting = waiting.filter((x) => x.id !== id);
      if (holder?.id === id) next();
    },
    close() {
      closed = true;
      for (const w of waiting) { clearTimeout(w.timer); w.resolve(null); }
      waiting = [];
      if (holder) clearTimeout(holder.timer);
      holder = null;
    },
  };
}

function noteParts(reply: string, round: number, earlier: string): { kind: "peer" | "own"; text: string } {
  const lines = `${reply}\n${earlier}`.split("\n").map((l) => l.replace(/^[\s>*_#-]+/, ""));
  const peer = /^peer\s+note\s*:\s*/i;
  let text = reply, kind: "peer" | "own" = "own";
  for (const m of round > 1 ? [peer, /^note\s*:\s*/i] : [/^note\s*:\s*/i]) {
    const line = lines.find((l) => m.test(l));
    if (line) {
      text = line.replace(m, "").replace(/^[*_\s]+/, "").replace(/[*_]+$/, "");
      if (m === peer) kind = "peer";
      break;
    }
  }
  return { kind, text: text.replace(/\s+/g, " ").trim().slice(0, LOOP_NOTE_MAX) || "(no note)" };
}

export const noteOf = (reply: string, round = 1, earlier = ""): string => noteParts(reply, round, earlier).text;

export function loopNote(reply: string, round: number, earlier: string, readSeats: number[]): string {
  const { kind, text } = noteParts(reply, round, earlier);
  if (round < 2) return text;
  const read = readSeats.length ? `Read ${readSeats.map((n) => `seat ${n}'s`).join(" and ")} site${readSeats.length > 1 ? "s" : ""}.` : "Read no other seat's site.";
  return `${read} ${kind === "peer" ? "Peer note" : "Own note"}: ${text}`.slice(0, LOOP_NOTE_MAX);
}

export function roundTurn(round: number, brief: string, peers: LoopPeer[], own: string[], seat = 1): string {
  const peer = [...peers].sort((a, b) => ((a.seat - seat + 99) % 99) - ((b.seat - seat + 99) % 99)).find((p) => p.frameIds.length);
  const read = peer ? `First call read_site with frameId ${peer.frameIds[0]} (seat ${peer.seat}'s site) to read it.` : "No other seat made a site you can read; say so in your Peer note.";
  return [
    `Design loop round ${round}. ${read}`,
    'Then write one line that starts with "Peer note: " and says one thing you take from that site or will do differently because of it.',
    `Then revise your own site${own.length ? ` (frame ${own[0]})` : ""} with read_site and change_site. Do not build a new site.`,
    "", `The brief: ${brief}`,
  ].join("\n");
}

export function noteRowText(row: LoopNoteRow): string {
  return (`Round ${row.round} · seat ${row.seat} · ${row.model} · ${row.frameIds.join(", ") || "no frame"} · ` + row.note).slice(0, CARD_LIMITS.rowText);
}

export function appendNotes(body: string, rows: LoopNoteRow[]): string {
  const sep = body ? "\n\n" : "", room = CARD_LIMITS.body - body.length - sep.length;
  if (room <= 0) return body;
  const added = rows.map(noteRowText).join("\n\n").slice(0, room);
  return added ? body + sep + added : body;
}

interface Seat {
  seat: number; model: AgentModel; conversationId?: string; frameIds: string[];
  lastReply: string; roundText: string; readFrames: Set<string>;
}

function lanes(doc: Y.Doc, seats: number): { x: number; y: number }[] {
  let bottom = -Infinity, left = Infinity;
  doc.getMap("artboards").forEach((v) => {
    const n = (v as { toJSON(): Record<string, unknown> }).toJSON();
    if (n.parentId || typeof n.top !== "number" || typeof n.height !== "number" || typeof n.left !== "number" || typeof n.width !== "number") return;
    bottom = Math.max(bottom, n.top + n.height / 2);
    left = Math.min(left, n.left - n.width / 2);
  });
  const preset = framePreset("site-desktop")!;
  const y = (Number.isFinite(bottom) ? bottom + LANE_GAP : 0) + preset.height / 2;
  const x0 = (Number.isFinite(left) ? left : 0) + preset.width / 2;
  return Array.from({ length: seats }, (_, i) => ({ x: x0 + i * (preset.width + LANE_GAP), y }));
}

function mcpGroups(file: string): number[] {
  try {
    return readFileSync(file, "utf8").split("\n").map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  } catch { return []; }
}

export function startLoop(storeScope: StoreScope, input: LoopRequest, opts: { apiBase: string }): LoopRun {
  if (process.env.STASH_AUTH_MODE === "google") throw new LoopRefused(400, "bad_input", "a design loop is not available in this mode");
  if (input.seats.length > LOOP_SEATS_MAX) throw new LoopRefused(400, "bad_input", `a design loop takes at most ${LOOP_SEATS_MAX} seats for now; ${input.seats.length} were sent`);
  const scopeObj = { type: "canvas" as const, canvasId: input.canvasId };
  try { assertOpenCanvas(storeScope, { scope: scopeObj } as ChatRequest); }
  catch (e) { if (e instanceof ChatRefused) throw new LoopRefused(e.status, e.event.code === "not_found" ? "not_found" : "bad_input", e.event.message); throw e; }
  const cfg = agentServerConfig();
  for (const s of input.seats) {
    const entry = agentModelEntry(s.model);
    if (entry.runner === "claude-cli" && !process.env.USER?.trim()) throw new LoopRefused(503, "spawn_failed", "The Claude CLI needs USER to find its login.");
    const check = runnerAvailability(entry.runner, cfg);
    if (!check.available) throw new LoopRefused(503, "spawn_failed", `${s.model}: ${check.reason ?? "not available"}`);
  }
  const g = agentGlobals();
  if (g.shuttingDown) throw new LoopRefused(503, "stopped", "The web server is shutting down.");
  const scope = scopeKey(scopeObj), busy = loopAdmissionRefusal(scope);
  if (busy) throw new LoopRefused(409, "busy", busy);

  const loopId = `l_${randomBytes(16).toString("hex")}`, abort = new AbortController();
  const liveHolders = new Set<string>([`loop:${loopId}`]), lock = writeLock((id) => liveHolders.has(id));
  const pidDir = mkdtempSync(join(tmpdir(), "stash-loop-"));
  const reservation: LoopReservation = { loopId, storeScope, stop: () => abort.abort(), lock };
  g.loops.set(scope, reservation);

  const queue = new AsyncQueue<LoopEvent>();
  const seats: Seat[] = input.seats.map((s, i) => ({ seat: i + 1, model: s.model, frameIds: [], lastReply: "", roundText: "", readFrames: new Set<string>() }));
  const pids = new Set<number>(), goneByFile = new Map<string, Set<number>>(), runIds = new Set<string>();
  let notesCardId: string | null = null;

  const readCanvas = <T>(fn: (doc: Y.Doc) => T) => {
    const grant = openCanvasPeerGrant(input.canvasId);
    return withCanvasPeer(grant.documentName, fn, { token: grant.token, timeoutMs: cfg.canvasReadMs });
  };

  async function runSeat(s: Seat, round: number, lane: { x: number; y: number }): Promise<boolean> {
    const own = new Set<number>(), pidFile = join(pidDir, `s${s.seat}r${round}`);
    const peers: LoopPeer[] = round === 1 ? [] : seats.filter((p) => p !== s).map((p) => ({ seat: p.seat, model: p.model, frameIds: p.frameIds, lastReply: p.lastReply.slice(0, LOOP_LAST_REPLY_MAX) }));
    const req = ChatRequestSchema.parse({
      scope: scopeObj, message: round === 1 ? input.brief : roundTurn(round, input.brief, peers, s.frameIds, s.seat), model: s.model,
      context: { surface: "canvas", selectedNodeIds: [], itemIds: [] }, ...(s.conversationId ? { conversationId: s.conversationId } : {}),
    });
    let events: ReturnType<typeof runChat>;
    try {
      events = runChat(storeScope, req, {
        apiBase: opts.apiBase, signal: abort.signal,
        seat: { loopId, seat: s.seat, round, rounds: input.rounds, lane, ownFrames: s.frameIds, peers, pidFile, onChild: (pid) => { pids.add(pid); own.add(pid); } },
      });
    } catch (e) {
      queue.push({ type: "error", code: "agent_error", message: e instanceof ChatRefused ? e.event.message : "the seat could not start", seat: s.seat, round } as LoopEvent);
      return false;
    }
    s.conversationId = events.conversationId;
    queue.push({ type: "seat_start", seat: s.seat, model: s.model, round, conversationId: events.conversationId });
    let ok = false, runId: string | null = null;
    s.roundText = "";
    s.readFrames = new Set();
    const readCalls = new Map<string, string>();
    try {
      for await (const e of events as AsyncIterable<ChatEvent>) {
        if (e.type === "tool_call" && e.name === "read_site") {
          const frameId = (e.input as { frameId?: unknown } | null)?.frameId;
          if (typeof frameId === "string") readCalls.set(e.callId, frameId);
        }
        if (e.type === "tool_result" && e.ok && readCalls.has(e.callId)) s.readFrames.add(readCalls.get(e.callId)!);
        if (e.type === "start") { runIds.add((runId = e.runId)); liveHolders.add(e.runId); }
        if (e.type === "text") s.roundText += `${e.text}\n`;
        if (e.type === "done") { ok = true; s.lastReply = e.answer; }
        queue.push({ ...e, seat: s.seat, round } as LoopEvent);
      }
    } finally {
      for (const pid of mcpGroups(pidFile)) { pids.add(pid); own.add(pid); }
      await Promise.all([...own].map((pid) => groupGone(pid)));
      for (const pid of own) pids.delete(pid);
      goneByFile.set(pidFile, own);
      if (runId) { liveHolders.delete(runId); lock.drop(runId); }
    }
    return ok;
  }

  async function writeNotes(rows: LoopNoteRow[], first: { x: number; y: number }) {
    const holder = `loop:${loopId}`, lease = await lock.acquire(holder);
    if (!lease) throw new Error("no write turn for the notes card");
    try {
      const preset = framePreset("site-desktop")!;
      notesCardId = await readCanvas((doc) => {
        const prior = notesCardId ? getCard(doc, notesCardId) : null;
        if (prior?.locked) return notesCardId;
        const id = (prior ? notesCardId : null) ?? addCard(doc, {
          cardKind: "note", title: "Design loop notes", width: NOTES_WIDTH, height: NOTES_HEIGHT,
          x: first.x - preset.width / 2 - LANE_GAP / 2 - NOTES_WIDTH / 2, y: first.y - preset.height / 2 + NOTES_HEIGHT / 2,
        }, NOTES_ORIGIN(loopId));
        setCardFields(doc, id, { body: appendNotes(getCard(doc, id)?.body ?? "", rows) }, NOTES_ORIGIN(loopId));
        return id;
      });
    } finally { lock.release(holder, lease); }
  }

  async function drive(): Promise<LoopStatus> {
    queue.push({ type: "loop_start", loopId, canvasId: input.canvasId, seats: seats.map(({ seat, model }) => ({ seat, model })), rounds: input.rounds });
    const lane = await readCanvas((doc) => lanes(doc, seats.length));
    for (let round = 1; round <= input.rounds; round++) {
      if (abort.signal.aborted) return "stopped";
      const ok = await Promise.all(seats.map((s, i) => runSeat(s, round, lane[i]!)));
      await Promise.all([...pids].map((pid) => groupGone(pid)));
      const frames = await readCanvas((doc) => listFrames(doc).map((f) => ({
        id: f.id, makeType: f.makeType, makeId: typeof f.makeId === "string" ? f.makeId : null,
        by: typeof (f as unknown as { createdBy?: unknown }).createdBy === "string" ? (f as unknown as { createdBy: string }).createdBy : null,
      })));
      const rows: LoopNoteRow[] = [];
      const readSeats = (s: Seat) => seats.filter((p) => p !== s && p.frameIds.some((f) => s.readFrames.has(f))).map((p) => p.seat);
      seats.forEach((s, i) => {
        if (s.conversationId) s.frameIds = frames.filter((f) => f.makeType === "site" && f.makeId && f.by === `agent:chat.${s.conversationId}`).map((f) => f.id).slice(0, 8);
        if (!ok[i]) return;
        rows.push(LoopNoteRowSchema.parse({ round, seat: s.seat, model: s.model, note: loopNote(s.lastReply, round, s.roundText, readSeats(s)), frameIds: s.frameIds }));
        queue.push({ type: "seat_done", seat: s.seat, round, ok: true, frameIds: s.frameIds });
      });
      seats.forEach((s, i) => { if (!ok[i]) queue.push({ type: "seat_done", seat: s.seat, round, ok: false, frameIds: s.frameIds }); });
      if (rows.length) await writeNotes(rows, lane[0]!);
      queue.push({ type: "round_done", round, notesCardId });
      if (abort.signal.aborted) return "stopped";
      if (ok.some((x) => !x)) return "partial";
    }
    return "complete";
  }

  void (async () => {
    let status: LoopStatus = "partial";
    try { status = await drive(); }
    catch {
      queue.push({ type: "error", code: "agent_error", message: abort.signal.aborted ? "The design loop was stopped." : "The design loop could not continue. What the seats made is kept." });
      status = abort.signal.aborted ? "stopped" : "partial";
    } finally {
      abort.abort();
      for (let i = 0; i < 2400 && [...runIds].some((id) => g.runs.has(id)); i++) await new Promise((r) => setTimeout(r, 25));
      for (const f of readdirSync(pidDir)) for (const pid of mcpGroups(join(pidDir, f))) if (!goneByFile.get(join(pidDir, f))?.has(pid)) pids.add(pid);
      await Promise.all([...pids].map((pid) => groupGone(pid)));
      rmSync(pidDir, { recursive: true, force: true });
      lock.close();
      if (g.loops.get(scope) === reservation) g.loops.delete(scope);
      queue.push({ type: "loop_done", loopId, status, notesCardId });
      queue.end();
    }
  })();

  return { loopId, events: queue, stop: () => abort.abort() };
}

export function stopLoop(storeScope: StoreScope, loopId: string): boolean {
  for (const r of agentGlobals().loops.values()) {
    if (r.loopId === loopId && r.storeScope.workspaceId === storeScope.workspaceId && r.storeScope.userId === storeScope.userId) {
      r.stop();
      return true;
    }
  }
  return false;
}
