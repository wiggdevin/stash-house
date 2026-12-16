// @vitest-environment node
import { startTestSync, withFixtureDoc, fixtureGrant, reserveTestPort } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
/**
 * Spec 2B design loop, server half: POST /api/agent/loop runs two seats (two conversations, two models) in rounds on one
 * canvas. While it runs a broad chat, a fenced run and a second loop get 409; it does not start beside a broad run. The
 * reservation is free after a normal end, an error, a timeout and Stop, and no seat process is left. The runner writes
 * one notes row per successful seat and round. Real sync server, real stash MCP server, fake CLI (fake-claude/seat.mjs)
 * held open by barrier files. No library media, no model, no spending.
 */
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cardRows, ChatRequestSchema, LOOP_BUSY_MESSAGE, type ChatEvent, type LoopEvent } from "@stash/schema";
import { FAKE, ndjson, tempStore } from "./helpers";

const dir = tempStore("design-loop");
const { addText, createFrame, getCard } = await import("@stash/doc");
const { getIdentityStore } = await import("@stash/data");
const chat = await import("@/app/api/agent/chat/route");
const loopRoute = await import("@/app/api/agent/loop/route");
const stopRoute = await import("@/app/api/agent/loop/[id]/stop/route");
const lockRoute = await import("@/app/api/agent/loop/lock/route");
const makesRoute = await import("@/app/api/makes/route");
const makeOne = await import("@/app/api/makes/[makeId]/route");
const siteState = await import("@/app/api/makes/[makeId]/site/route");
const siteBuild = await import("@/app/api/makes/[makeId]/site/build/route");
const { settleJobs, agentGlobals } = await import("@/agent-server/state");
const { canvasReservations, settlingFrames } = await import("@/agent-server/fence");
const { startLoop } = await import("@/agent-server/loop");
const { runChat } = await import("@/agent-server/runner");

const U = "local-user" as const;
const CANVAS = "loop";
const SCOPE = `canvas:${CANVAS}`;
const ids = { F1: "", t1: "" };
const bar = join(dir, "barriers");
mkdirSync(bar, { recursive: true });
let n = 0;
const barrier = () => {
  const path = join(bar, `b${++n}`);
  return { path, release: () => writeFileSync(path, "go") };
};
const pidFile = () => join(bar, `p${++n}`);

async function apiRoute(req: Request): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  const params = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
  if (path === "/api/agent/loop/lock" && req.method === "POST") return lockRoute.POST(req);
  if (path === "/api/makes" && req.method === "POST") return makesRoute.POST(req);
  let m = /^\/api\/makes\/([^/]+)$/.exec(path);
  if (m && req.method === "DELETE") return makeOne.DELETE(req, params(m[1]!));
  m = /^\/api\/makes\/([^/]+)\/site$/.exec(path);
  if (m) return siteState.GET(req, params(m[1]!));
  m = /^\/api\/makes\/([^/]+)\/site\/build$/.exec(path);
  if (m) return siteBuild.POST(req, params(m[1]!));
  return null;
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
let http: Server;
let lease: Awaited<ReturnType<typeof reserveTestPort>>;
let origin = "";

beforeAll(async () => {
  process.env.STASH_AGENT_IDLE_MS = "60000";
  process.env.STASH_CLAUDE_BIN = FAKE("seat");
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
    ids.F1 = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Frame one", x: 0, y: 0 }, U);
    ids.t1 = addText(doc, { frameId: ids.F1, width: 300, height: 60, text: "one" }, U);
  });
  // The MCP server asks the web API for its sync grant and for the loop's write turn over loopback HTTP.
  http = createServer(async (req, res) => {
    const path = req.url ?? "";
    if (/^\/api\/canvases\/[^/]+\/sync-grant$/.test(path)) {
      const g = fixtureGrant(path.split("/")[3]!);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: g.token, documentName: g.name, expiresAt: g.expiresAt }));
      return;
    }
    // The loop's write turn and the site make routes a seat's build_site and read_site call.
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const method = req.method ?? "GET";
    const r = await apiRoute(new Request(`${origin}${path}`, { method, headers, ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }) }));
    if (r) {
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  lease = await reserveTestPort();
  await new Promise<void>((r) => http.listen(lease.port, "127.0.0.1", r));
  origin = `http://127.0.0.1:${lease.port}`;
}, 65000);

afterAll(async () => {
  await settleJobs();
  await new Promise((r) => http.close(r));
  lease?.release();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** After every test: no loop, no run, no reservation, no settling frame, no busy scope is left. */
afterEach(async () => {
  delete process.env.STASH_AGENT_TIMEOUT_MS;
  for (let i = 0; i < 200 && (agentGlobals().runs.size || agentGlobals().loops.size); i++) await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 200 && settlingFrames(SCOPE).size; i++) await new Promise((r) => setTimeout(r, 25));
  expect(agentGlobals().loops.size).toBe(0);
  expect(agentGlobals().runs.size).toBe(0);
  expect(canvasReservations(SCOPE).size).toBe(0);
  expect(settlingFrames(SCOPE).size).toBe(0);
  expect(agentGlobals().busy.size).toBe(0);
});

type Script = { bare?: string[]; corrective?: Script; seatFile?: string; guarded?: { code: string; args: string[]; ready: string }; hold?: string; calls?: [string, Record<string, unknown>][]; answer?: string; pids?: string; crash?: boolean; descendant?: { pidFile: string; termDelay: number | "ignore" } };
const SEATS = [{ model: "claude-opus-5-5" }, { model: "claude-sonnet-5-5" }];
const loopBody = (scripts: Record<string, Script>, extra: Record<string, unknown> = {}) => ({ canvasId: CANVAS, brief: JSON.stringify(scripts), seats: SEATS, rounds: 2, ...extra });
const postLoop = (b: unknown, signal?: AbortSignal) =>
  loopRoute.POST(new Request(`${origin}/api/agent/loop`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b), signal }));
const stop = (id: string) => stopRoute.POST(new Request(`${origin}/api/agent/loop/${id}/stop`, { method: "POST" }), { params: Promise.resolve({ id }) });
const send = (b: Record<string, unknown>) =>
  chat.POST(new Request(`${origin}/api/agent/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }));
const chatBody = (script: object, selectedNodeIds: string[], extra: Record<string, unknown> = {}) => ({
  scope: { type: "canvas", canvasId: CANVAS }, message: JSON.stringify(script),
  context: { surface: "canvas", selectedNodeIds, itemIds: [] }, ...extra,
});
const stream = (res: Response) => ndjson(res) as unknown as { until(f: (e: LoopEvent) => boolean): Promise<LoopEvent>; rest(): Promise<LoopEvent[]> };
/** Wait until every given hold barrier is reached: the fake writes "<hold>.at" (the runner holds the "holding" text). */
async function holding(paths: string[]) {
  while (!paths.every((p) => existsSync(`${p}.at`))) await new Promise((r) => setTimeout(r, 10));
}
/** The notes card's paragraphs (one per seat run, a blank line between). */
const notes = (cardId: string | null) =>
  cardId ? withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => (getCard(doc, cardId)!.body ?? "").split("\n\n").filter(Boolean)) : Promise.resolve([] as string[]);
const pidsOf = (file: string) => readFileSync(file, "utf8").split(" ").map(Number);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const loopDone = (events: LoopEvent[]) => events.filter((e) => e.type === "loop_done") as Extract<LoopEvent, { type: "loop_done" }>[];

describe("a two-seat, two-round loop", () => {
  it("runs both seats per round, tags their events, keeps each seat's conversation, writes one notes row per seat and round", { timeout: 60_000 }, async () => {
    const res = await postLoop(loopBody({
      s1r1: { answer: "Built it.\nNote: warm clay tones" },
      s2r1: { answer: "Note: big type", calls: [["change_site", { frameId: "nope", expectRev: 1, ops: [{ op: "remove_section", key: "hero" }] }]] },
      s1r2: { answer: "Note: borrow the big type" },
      s2r2: { answer: "Note: borrow the clay tones" },
    }));
    expect(res.status).toBe(200);
    const loopId = res.headers.get("x-stash-loop-id")!;
    expect(loopId).toMatch(/^l_[0-9a-f]{32}$/);
    const events = await stream(res).rest();
    expect(events[0]).toMatchObject({ type: "loop_start", loopId, canvasId: CANVAS, rounds: 2, seats: [{ seat: 1, model: SEATS[0]!.model }, { seat: 2, model: SEATS[1]!.model }] });
    const starts = events.filter((e) => e.type === "seat_start") as Extract<LoopEvent, { type: "seat_start" }>[];
    expect(starts.map((s) => [s.seat, s.round, s.model])).toEqual(expect.arrayContaining([[1, 1, SEATS[0]!.model], [2, 1, SEATS[1]!.model], [1, 2, SEATS[0]!.model], [2, 2, SEATS[1]!.model]]));
    const conv = (seat: number, round: number) => starts.find((s) => s.seat === seat && s.round === round)!.conversationId;
    expect(conv(1, 1)).toBe(conv(1, 2));
    expect(conv(2, 1)).toBe(conv(2, 2));
    expect(conv(1, 1)).not.toBe(conv(2, 1));
    // Chat events carry their seat and round.
    const chatEvents = events.filter((e) => ["start", "text", "tool_call", "tool_result", "done"].includes(e.type)) as (ChatEvent & { seat: number; round: number })[];
    expect(chatEvents.every((e) => e.seat >= 1 && e.round >= 1)).toBe(true);
    expect(chatEvents.filter((e) => e.type === "done").map((e) => [e.seat, e.round])).toEqual(expect.arrayContaining([[1, 1], [2, 1], [1, 2], [2, 2]]));
    // The seat's site write went through the loop's write turn over HTTP and reached the tool (refused as not its frame).
    const tool = chatEvents.find((e) => e.type === "tool_result" && e.seat === 2) as Extract<ChatEvent, { type: "tool_result" }> | undefined;
    expect(tool?.ok).toBe(false);
    expect(JSON.stringify(tool)).not.toMatch(/write turn/);
    expect(events.filter((e) => e.type === "seat_done").map((e) => (e as { ok: boolean }).ok)).toEqual([true, true, true, true]);
    const done = loopDone(events);
    expect(done).toEqual([{ type: "loop_done", loopId, status: "complete", notesCardId: expect.any(String) }]);
    // Each round_done carries the notes card once round 1 wrote its rows (the dock shows it after each round).
    const card = done[0]!.notesCardId;
    expect(events.filter((e) => e.type === "round_done")).toEqual([{ type: "round_done", round: 1, notesCardId: card }, { type: "round_done", round: 2, notesCardId: card }]);
    expect(events.at(-1)).toBe(done[0]);
    // A note card larger than the default, so each paragraph wraps in full (a checklist row is one cut-off line).
    const shape = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      const c = getCard(doc, card!)!;
      return { cardKind: c.cardKind, title: c.title, width: c.width, height: c.height, rows: cardRows(c).length };
    });
    expect(shape).toEqual({ cardKind: "note", title: "Design loop notes", width: 560, height: 720, rows: 0 });
    const rows = await notes(done[0]!.notesCardId);
    expect(rows).toEqual([
      expect.stringMatching(/^Round 1 · seat 1 · claude-opus-5-5 · no frame · warm clay tones$/),
      expect.stringMatching(/^Round 1 · seat 2 · claude-sonnet-5-5 · no frame · big type$/),
      expect.stringMatching(/^Round 2 · seat 1 · claude-opus-5-5 · no frame · Read no other seat's site\. Own note: borrow the big type$/),
      expect.stringMatching(/^Round 2 · seat 2 · claude-sonnet-5-5 · no frame · Read no other seat's site\. Own note: borrow the clay tones$/),
    ]);
    // Telemetry: one row per seat run with its model, loop, seat and round.
    const tel = getIdentityStore().db.prepare("SELECT model, seat, round FROM telemetry_runs WHERE loopId = ? ORDER BY round, seat").all(loopId);
    expect(tel).toEqual([
      { model: SEATS[0]!.model, seat: 1, round: 1 }, { model: SEATS[1]!.model, seat: 2, round: 1 },
      { model: SEATS[0]!.model, seat: 1, round: 2 }, { model: SEATS[1]!.model, seat: 2, round: 2 },
    ]);
  });
});

describe("admission", () => {
  it("while a loop runs: a broad chat, a fenced run and a second loop get 409; Stop ends it, no child is left, no note is written", { timeout: 60_000 }, async () => {
    const hold1 = barrier();
    const hold2 = barrier();
    const [p1, p2, kid] = [pidFile(), pidFile(), pidFile()];
    // Seat 2's CLI leaves a process in its group that ignores SIGTERM: the loop must not end before it is gone.
    const res = await postLoop(loopBody({ s1r1: { hold: hold1.path, pids: p1 }, s2r1: { hold: hold2.path, pids: p2, descendant: { pidFile: kid, termDelay: "ignore" } } }));
    expect(res.status).toBe(200);
    const loopId = res.headers.get("x-stash-loop-id")!;
    const s = stream(res);
    await holding([hold1.path, hold2.path]);

    const broad = await send(chatBody({}, []));
    expect(broad.status).toBe(409);
    expect(await ndjson(broad).rest()).toEqual([expect.objectContaining({ type: "error", code: "busy", message: LOOP_BUSY_MESSAGE })]);
    const fenced = await send(chatBody({}, [ids.F1], { parallel: true }));
    expect(fenced.status).toBe(409);
    expect(await ndjson(fenced).rest()).toEqual([expect.objectContaining({ type: "error", code: "busy", message: LOOP_BUSY_MESSAGE })]);
    const second = await postLoop(loopBody({}));
    expect(second.status).toBe(409);
    expect(await stream(second).rest()).toEqual([{ type: "error", code: "busy", message: LOOP_BUSY_MESSAGE }]);

    const pids = [...pidsOf(p1), ...pidsOf(p2), ...pidsOf(kid)];
    expect(pids.every(alive)).toBe(true);
    expect((await (await stop(loopId)).json())).toEqual({ stopped: true });
    const events = await s.rest();
    expect(loopDone(events)).toEqual([{ type: "loop_done", loopId, status: "stopped", notesCardId: null }]);
    // By loop_done every seat CLI and its MCP server are gone, and the canvas is free.
    expect(pids.filter(alive)).toEqual([]);
    expect(agentGlobals().loops.size).toBe(0);
    expect(events.filter((e) => e.type === "seat_start" && (e as { round: number }).round === 2)).toEqual([]);
    expect((await stop(loopId)).status).toBe(404);
    hold1.release();
    hold2.release();
  });

  it("three seats run in three lanes with one notes row per seat and round; a second loop gets 409", { timeout: 60_000 }, async () => {
    const hold = barrier();
    const seatFiles = [pidFile(), pidFile(), pidFile()];
    const three = [...SEATS, { model: "claude-opus-5-5" }];
    const res = await postLoop(loopBody({
      s1r1: { seatFile: seatFiles[0], answer: "Note: one" },
      s2r1: { seatFile: seatFiles[1], answer: "Note: two" },
      s3r1: { seatFile: seatFiles[2], hold: hold.path, answer: "Note: three" },
      s1r2: { answer: "Peer note: from two" }, s2r2: { answer: "Peer note: from three" }, s3r2: { answer: "Peer note: from one" },
    }, { seats: three }));
    expect(res.status).toBe(200);
    const s = stream(res);
    await holding([hold.path]);
    const second = await postLoop(loopBody({}, { seats: three }));
    expect(second.status).toBe(409);
    expect(await stream(second).rest()).toEqual([{ type: "error", code: "busy", message: LOOP_BUSY_MESSAGE }]);
    hold.release();
    const events = await s.rest();
    const done = loopDone(events)[0]!;
    expect(done.status).toBe("complete");
    expect(events[0]).toMatchObject({ type: "loop_start", seats: [{ seat: 1 }, { seat: 2 }, { seat: 3 }] });
    const lanes = seatFiles.map((f) => (JSON.parse(readFileSync(f, "utf8")) as { seat: number; lane: { x: number; y: number } }));
    expect(lanes.map((l) => l.seat)).toEqual([1, 2, 3]);
    expect(new Set(lanes.map((l) => l.lane.x)).size).toBe(3);
    expect(new Set(lanes.map((l) => l.lane.y)).size).toBe(1);
    expect(events.filter((e) => e.type === "seat_done").length).toBe(6);
    expect(await notes(done.notesCardId)).toEqual([
      expect.stringMatching(/^Round 1 · seat 1 · .* · one$/), expect.stringMatching(/^Round 1 · seat 2 · .* · two$/), expect.stringMatching(/^Round 1 · seat 3 · .* · three$/),
      expect.stringMatching(/^Round 2 · seat 1 · .* · Read no other seat's site\. Peer note: from two$/), expect.stringMatching(/^Round 2 · seat 2 · .* · Read no other seat's site\. Peer note: from three$/), expect.stringMatching(/^Round 2 · seat 3 · .* · Read no other seat's site\. Peer note: from one$/),
    ]);
    const tel = getIdentityStore().db.prepare("SELECT seat, round FROM telemetry_runs WHERE loopId = ? ORDER BY round, seat").all(events[0]!.type === "loop_start" ? (events[0] as { loopId: string }).loopId : "");
    expect(tel).toEqual([1, 2, 3].flatMap((round) => round > 2 ? [] : [1, 2, 3].map((seat) => ({ seat, round }))));
  });

  it("a loop does not start beside a broad run; google mode and more than three seats are refused", { timeout: 30_000 }, async () => {
    const hold = barrier();
    const broad = await send(chatBody({ hold: hold.path }, []));
    expect(broad.status).toBe(200);
    const b = ndjson(broad);
    await holding([hold.path]);
    const refused = await postLoop(loopBody({}));
    expect(refused.status).toBe(409);
    expect(await stream(refused).rest()).toEqual([{ type: "error", code: "busy", message: expect.stringMatching(/a design loop waits for it/) }]);
    hold.release();
    expect((await b.rest()).at(-1)).toMatchObject({ type: "done" });

    const four = await postLoop(loopBody({}, { seats: [...SEATS, ...SEATS] }));
    expect(four.status).toBe(400);
    expect(await stream(four).rest()).toEqual([{ type: "error", code: "bad_input", message: expect.stringMatching(/at most 3 seats for now; 4 were sent/) }]);
    process.env.STASH_AUTH_MODE = "google";
    try {
      expect(() => startLoop(fixtureScope(), loopBody({}) as never, { apiBase: origin })).toThrow(/not available in this mode/);
    } finally {
      process.env.STASH_AUTH_MODE = "open";
    }
    expect(agentGlobals().loops.size).toBe(0);
  });
});

describe("a guarded MCP server that outlives its seat CLI (Codex, agy)", () => {
  it("keeps the seat's write turn until its group is gone; the loop waits for it before the next writer and loop_done", { timeout: 60_000 }, async () => {
    const { guarded } = await import("@/agent-server/drivers/types");
    const GUARD = guarded({ command: "", args: [], env: {} }).args[1]!;
    const [held, exited, script] = [pidFile(), pidFile(), join(bar, `linger${++n}.cjs`)];
    // The MCP server stand-in: takes the write turn as seat 1's run, then keeps writing for 1.2 s after its guard was
    // killed and its CLI has exited, and never gives the turn back.
    writeFileSync(script, `
      const fs = require("node:fs");
      const [held, exited, ms] = process.argv.slice(2);
      process.on("SIGTERM", () => {});
      fetch(process.env.STASH_API + "/agent/loop/lock", { method: "POST", headers: { "content-type": "application/json", "x-stash-agent-run": process.env.STASH_AGENT_RUN }, body: JSON.stringify({ action: "acquire" }) })
        .then(async (r) => {
          const j = await r.json();
          fs.writeFileSync(held, JSON.stringify({ status: r.status, lease: typeof j.lease === "string", pid: process.pid }));
          setTimeout(() => { fs.writeFileSync(exited, String(Date.now())); process.exit(0); }, Number(ms));
        });
    `);
    const pages = [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<section><h1>Clay</h1></section>" }] }];
    const res = await postLoop(loopBody({
      s1r1: { guarded: { code: GUARD, args: [script, held, exited, "1200"], ready: held }, answer: "Note: guarded" },
      s2r1: { hold: held, calls: [["build_site", { title: "Seat two", pages }]], answer: "Note: second writer" },
    }, { rounds: 1 }));
    expect(res.status).toBe(200);
    const grants: { id: string; at: number }[] = [];
    const lock = agentGlobals().loops.get(SCOPE)!.lock;
    const acquire = lock.acquire.bind(lock);
    lock.acquire = async (id: string) => {
      const lease = await acquire(id);
      if (lease) grants.push({ id, at: Date.now() });
      return lease;
    };
    const events = await stream(res).rest();
    expect(loopDone(events)[0]!.status).toBe("complete");
    const first = JSON.parse(readFileSync(held, "utf8")) as { status: number; lease: boolean; pid: number };
    expect(first).toMatchObject({ status: 200, lease: true });
    const exitAt = Number(readFileSync(exited, "utf8"));
    const runOf = (seat: number) => (events.find((e) => e.type === "start" && (e as { seat?: number }).seat === seat) as { runId: string }).runId;
    expect(grants.map((g) => g.id).slice(0, 2)).toEqual([runOf(1), runOf(2)]);
    // Seat 2 got the turn only after seat 1's MCP server group was gone, and by loop_done it is gone.
    expect(grants[1]!.at).toBeGreaterThanOrEqual(exitAt);
    expect(alive(first.pid)).toBe(false);
  });
});

describe("the reservation is free after every end", () => {
  it("a failed seat: its round has one note (the other seat's), the loop is partial and stops after that round", { timeout: 60_000 }, async () => {
    const p2 = pidFile();
    const res = await postLoop(loopBody({ s1r1: { answer: "Note: one good seat" }, s2r1: { crash: true, pids: p2 } }));
    const events = await stream(res).rest();
    const done = loopDone(events)[0]!;
    expect(done.status).toBe("partial");
    expect(events.filter((e) => e.type === "seat_done").map((e) => [(e as { seat: number }).seat, (e as { ok: boolean }).ok])).toEqual([[1, true], [2, false]]);
    expect(events.some((e) => e.type === "seat_start" && (e as { round: number }).round === 2)).toBe(false);
    expect(await notes(done.notesCardId)).toEqual([expect.stringMatching(/^Round 1 · seat 1 · .* · one good seat$/)]);
    expect(pidsOf(p2).filter(alive)).toEqual([]);
    expect(agentGlobals().loops.size).toBe(0);
  });

  it("a seat that times out keeps the loop partial; no child is left", { timeout: 60_000 }, async () => {
    process.env.STASH_AGENT_TIMEOUT_MS = "1500";
    const hold = barrier();
    const p2 = pidFile();
    const res = await postLoop(loopBody({ s1r1: { answer: "Note: in time" }, s2r1: { hold: hold.path, pids: p2 } }));
    const events = await stream(res).rest();
    expect(events.some((e) => e.type === "error" && (e as { code?: string; seat?: number }).code === "timeout" && (e as { seat?: number }).seat === 2)).toBe(true);
    const done = loopDone(events)[0]!;
    expect(done.status).toBe("partial");
    expect(await notes(done.notesCardId)).toEqual([expect.stringMatching(/^Round 1 · seat 1 · .* · in time$/)]);
    expect(pidsOf(p2).filter(alive)).toEqual([]);
    expect(agentGlobals().loops.size).toBe(0);
    hold.release();
  });

  it("a client that goes away stops the loop", { timeout: 60_000 }, async () => {
    const hold = barrier();
    const p1 = pidFile();
    const gone = new AbortController();
    const res = await postLoop(loopBody({ s1r1: { hold: hold.path, pids: p1 } }), gone.signal);
    const s = stream(res);
    await holding([hold.path]);
    gone.abort();
    for (let i = 0; i < 400 && agentGlobals().loops.size; i++) await new Promise((r) => setTimeout(r, 25));
    expect(agentGlobals().loops.size).toBe(0);
    expect(pidsOf(p1).filter(alive)).toEqual([]);
    expect(existsSync(hold.path)).toBe(false);
    hold.release();
  });
});

describe("a seat run that makes the corrective attempt (Claude, short tool names)", () => {
  it("reports both CLI pids and the MCP pids of both attempts; the loop waits for all of them", { timeout: 60_000 }, async () => {
    const { guarded } = await import("@/agent-server/drivers/types");
    const GUARD = guarded({ command: "", args: [], env: {} }).args[1]!;
    const [p1, p2, kid1, kid2, held, exited, script] = [pidFile(), pidFile(), pidFile(), pidFile(), pidFile(), pidFile(), join(bar, `linger${++n}.cjs`)];
    // An MCP server stand-in started by the corrective attempt with its MCP env: after its guard was killed it would live
    // 20 s; only the loop's wait on the groups in the seat's pidfile ends it before loop_done.
    writeFileSync(script, `
      const fs = require("node:fs");
      const [held, exited, ms] = process.argv.slice(2);
      process.on("SIGTERM", () => {});
      fs.writeFileSync(held, String(process.pid));
      setTimeout(() => { fs.writeFileSync(exited, String(Date.now())); process.exit(0); }, Number(ms));
    `);
    // Each attempt leaves a descendant in its CLI's group that ignores SIGTERM: only a wait on that group ends it.
    const res = await postLoop(loopBody({
      s1r1: {
        pids: p1, descendant: { pidFile: kid1, termDelay: "ignore" }, bare: ["view_items"], answer: "short names",
        corrective: { pids: p2, descendant: { pidFile: kid2, termDelay: "ignore" }, guarded: { code: GUARD, args: [script, held, exited, "20000"], ready: held }, calls: [["get_canvas", {}]], answer: "Note: corrected" },
      },
      s2r1: { answer: "Note: plain" },
    }, { rounds: 1 }));
    expect(res.status).toBe(200);
    const kids = () => [kid1, kid2, held].filter(existsSync).map((f) => Number(readFileSync(f, "utf8")));
    try {
      const events = await stream(res).rest();
      const done = loopDone(events)[0]!;
      expect(done.status).toBe("complete");
      const [cli1] = pidsOf(p1);
      const [cli2] = pidsOf(p2);
      expect(cli1).not.toBe(cli2);
      // Both attempts' CLI groups and the corrective attempt's MCP server are gone by loop_done.
      expect(kids()).toHaveLength(3);
      expect(kids().map(alive)).toEqual([false, false, false]);
      expect(existsSync(exited)).toBe(false);
      expect(await notes(done.notesCardId)).toEqual(expect.arrayContaining([expect.stringMatching(/seat 1 .* corrected$/)]));
    } finally {
      for (const pid of kids()) if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("calls the loop's onChild with the CLI pid of each attempt", { timeout: 30_000 }, async () => {
    const [p1, p2, file] = [pidFile(), pidFile(), pidFile()];
    const seen: number[] = [];
    const req = ChatRequestSchema.parse({
      scope: { type: "canvas", canvasId: CANVAS }, model: "claude-opus-5-5", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] },
      message: JSON.stringify({ s1r1: { pids: p1, bare: ["view_items"], answer: "short names", corrective: { pids: p2, calls: [["get_canvas", {}]], answer: "Note: corrected" } } }),
    });
    // The seat run is admitted only beside its own loop: a stand-in reservation for this run (reads only, no lock use).
    agentGlobals().loops.set(SCOPE, { loopId: "l_0123456789abcdef0123456789abcdef", storeScope: fixtureScope(), stop: () => {}, lock: null } as never);
    const all: ChatEvent[] = [];
    try {
      const events = runChat(fixtureScope(), req, {
        apiBase: origin, signal: new AbortController().signal,
        seat: { loopId: "l_0123456789abcdef0123456789abcdef", seat: 1, round: 1, rounds: 1, lane: { x: 0, y: 0 }, ownFrames: [], peers: [], pidFile: file, onChild: (pid) => seen.push(pid) },
      });
      for await (const e of events as AsyncIterable<ChatEvent>) all.push(e);
    } finally {
      agentGlobals().loops.delete(SCOPE);
    }
    expect(all.at(-1)).toMatchObject({ type: "done", answer: "Note: corrected" });
    expect(seen).toEqual([pidsOf(p1)[0], pidsOf(p2)[0]]);
  });
});

describe("a brief that reads like a panel request (audit 2026-12-15)", () => {
  it("keeps every seat in site mode: no panel tools, no panel rules, build_site and read_site still run", { timeout: 60_000 }, async () => {
    const pages = [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<section><h1>Spring</h1></section>" }] }];
    // The brief matches the unanchored campaign panel regex ("build a spring campaign") in round 1 and, embedded, in round 2.
    const res = await postLoop(loopBody({
      s1r1: { calls: [["build_site", { title: "build a spring campaign", pages }]], answer: "Note: one" },
      s2r1: { calls: [["build_site", { title: "Seat two", pages }]], answer: "Note: two" },
      s1r2: { calls: [["read_site", { frameId: "$peer" }]], answer: "Note: read" },
      s2r2: { answer: "Note: kept" },
    }));
    expect(res.status).toBe(200);
    const events = await stream(res).rest();
    const at = (seat: number, round: number) => (e: LoopEvent) => (e as { seat?: number }).seat === seat && (e as { round?: number }).round === round;
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.find((e) => e.type === "tool_result" && at(1, 1)(e))).toMatchObject({ name: "build_site", ok: true });
    expect(events.find((e) => e.type === "tool_result" && at(1, 2)(e))).toMatchObject({ name: "read_site", ok: true });
    expect(loopDone(events)[0]!.status).toBe("complete");
    // Every seat run of this loop got the seat's site rules, never a panel rule.
    const runsFile = join(dir, "agent-work", "runs.jsonl");
    const seatRuns = readFileSync(runsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string })
      .filter((r) => r.stdin.includes("build a spring campaign"));
    expect(seatRuns).toHaveLength(4);
    for (const r of seatRuns) {
      const system = r.argv[r.argv.indexOf("--append-system-prompt") + 1]!;
      expect(system).toContain("Design loop: you are seat");
      expect(system).not.toContain("root = CampaignBrief");
    }
  });
});

describe("the notes row of round 2 (fix batch 2)", () => {
  it("names the peer site a seat read from its read_site calls and labels a plain Note as its own", { timeout: 60_000 }, async () => {
    const pages = [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<section><h1>Clay</h1></section>" }] }];
    const res = await postLoop(loopBody({
      s1r1: { answer: "Note: one" },
      s2r1: { calls: [["build_site", { title: "Seat two", pages }]], answer: "Note: two" },
      // Seat 1 reads seat 2's site (the frame its round turn names) but writes only a plain Note line.
      s1r2: { calls: [["read_site", { frameId: "$peer" }]], answer: "Note: my own aim" },
      s2r2: { answer: "Note: kept mine" },
    }));
    expect(res.status).toBe(200);
    const events = await stream(res).rest();
    const done = loopDone(events)[0]!;
    expect(done.status).toBe("complete");
    const read = events.find((e) => e.type === "tool_result" && (e as { seat?: number }).seat === 1 && (e as { round?: number }).round === 2) as { ok: boolean; name: string };
    expect(read).toMatchObject({ name: "read_site", ok: true });
    const rows = await notes(done.notesCardId);
    expect(rows.filter((r) => r.startsWith("Round 2"))).toEqual([
      expect.stringMatching(/^Round 2 · seat 1 · claude-opus-5-5 · no frame · Read seat 2's site\. Own note: my own aim$/),
      expect.stringMatching(/^Round 2 · seat 2 · claude-sonnet-5-5 · \S+ · Read no other seat's site\. Own note: kept mine$/),
    ]);
  });
});

const { remove, setLocked } = await import("@stash/doc");
describe("the notes card goes away or is locked mid-loop (audit 2026-12-15, wave 3)", () => {
  it("a removed notes card: the loop finishes every round and writes the later rows to a new notes card", { timeout: 60_000 }, async () => {
    const hold = barrier();
    const res = await postLoop(loopBody({ s1r1: { answer: "Note: one" }, s2r1: { answer: "Note: two" }, s1r2: { hold: hold.path, answer: "Note: three" }, s2r2: { answer: "Note: four" } }));
    const s = stream(res);
    const r1 = (await s.until((e) => e.type === "round_done")) as Extract<LoopEvent, { type: "round_done" }>;
    await holding([hold.path]);
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => remove(doc, [r1.notesCardId!], U));
    hold.release();
    const events = await s.rest();
    const done = loopDone(events)[0]!;
    expect(done.status).toBe("complete");
    expect(done.notesCardId).not.toBe(r1.notesCardId);
    expect(await notes(done.notesCardId)).toEqual([expect.stringMatching(/^Round 2 · seat 1 · .*Own note: three$/), expect.stringMatching(/^Round 2 · seat 2 · .*Own note: four$/)]);
  });

  it("a locked notes card: the loop finishes every round, leaves the locked card as it is and keeps its id", { timeout: 60_000 }, async () => {
    const hold = barrier();
    const res = await postLoop(loopBody({ s1r1: { answer: "Note: one" }, s2r1: { answer: "Note: two" }, s1r2: { hold: hold.path, answer: "Note: three" }, s2r2: { answer: "Note: four" } }));
    const s = stream(res);
    const r1 = (await s.until((e) => e.type === "round_done")) as Extract<LoopEvent, { type: "round_done" }>;
    await holding([hold.path]);
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => setLocked(doc, [r1.notesCardId!], true, U));
    hold.release();
    const events = await s.rest();
    const done = loopDone(events)[0]!;
    expect(done.status).toBe("complete");
    expect(done.notesCardId).toBe(r1.notesCardId);
    expect(await notes(done.notesCardId)).toEqual([expect.stringMatching(/ · one$/), expect.stringMatching(/ · two$/)]);
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      setLocked(doc, [r1.notesCardId!], false, U);
      remove(doc, [r1.notesCardId!], U);
    });
  });
});
