// @vitest-environment node
import { startTestSync, withFixtureDoc, fixtureGrant, reserveTestPort } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
/**
 * M17 parallel runs, server half: a request with `parallel: true` that selects exactly one ad or motion frame is a
 * fenced run. Two fenced runs on two frames, in two conversations, run at once on one canvas; anything else is refused
 * with the busy refusal and a named reason. A fenced run writes only set_text / set_style on unlocked direct layers of
 * its frame, checked at the write. Real sync server, real stash MCP server, fake CLI (fake-claude/fenced.mjs) held open
 * by barrier files. No library media, no model, no spending.
 */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AGENT_TOOL_NAMES, ChatRequestSchema, ConversationResponseSchema, type ChatEvent, type ChatRequest } from "@stash/schema";
import { FAKE, ndjson, tempStore } from "./helpers";

// The source-set failure of run-end-paths.test.ts: a throw while the live run is built, after admission.
const fail = vi.hoisted(() => ({ sourceSet: false }));
vi.mock("@/agent-server/placeholders", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/placeholders")>();
  return {
    ...real,
    realSourceSet: (...a: Parameters<typeof real.realSourceSet>) => {
      if (fail.sourceSet) throw new Error("source set failed");
      return real.realSourceSet(...a);
    },
  };
});

const dir = tempStore("parallel-runs");
const { addText, createFrame, setLocked } = await import("@stash/doc");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { settleJobs, agentGlobals, agentStore } = await import("@/agent-server/state");
const { canvasReservations, settlingFrames, holdFrameUntilGroupGone } = await import("@/agent-server/fence");
const { runChat } = await import("@/agent-server/runner");

const U = "local-user" as const;
const CANVAS = "parallel";
const SCOPE = `canvas:${CANVAS}`;
const ids = { F1: "", F2: "", F3: "", S: "", t1: "", t2: "", t3: "", locked: "", loose: "" };
const bar = join(dir, "barriers");
mkdirSync(bar, { recursive: true });
let barrierN = 0;
/** A fresh barrier file: the run holds until release() writes it. */
const barrier = () => {
  const path = join(bar, `b${++barrierN}`);
  return { path, release: () => writeFileSync(path, "go") };
};

let sync: Awaited<ReturnType<typeof startTestSync>>;
let http: Server;
let lease: Awaited<ReturnType<typeof reserveTestPort>>;
let origin = "";

beforeAll(async () => {
  process.env.STASH_AGENT_IDLE_MS = "60000";
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
    ids.F1 = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Frame one", x: 0, y: 0 }, U);
    ids.t1 = addText(doc, { frameId: ids.F1, width: 300, height: 60, text: "one" }, U);
    ids.locked = addText(doc, { frameId: ids.F1, y: 100, width: 300, height: 60, text: "fixed" }, U);
    setLocked(doc, [ids.locked], true, U);
    ids.F2 = createFrame(doc, { makeType: "motion", presetId: "motion-wide", name: "Frame two", x: 4000, y: 0 }, U);
    ids.t2 = addText(doc, { frameId: ids.F2, width: 300, height: 60, text: "two" }, U);
    ids.F3 = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Frame three", x: 8000, y: 0 }, U);
    ids.t3 = addText(doc, { frameId: ids.F3, width: 300, height: 60, text: "three" }, U);
    ids.S = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 12000, y: 0 }, U);
  });
  // The MCP server asks the web API for its sync grant over loopback HTTP: a small bridge answers it.
  http = createServer(async (req, res) => {
    const path = req.url ?? "";
    if (/^\/api\/canvases\/[^/]+\/sync-grant$/.test(path)) {
      const g = fixtureGrant(path.split("/")[3]!);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: g.token, documentName: g.name, expiresAt: g.expiresAt }));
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

/** Wait until no frame of the canvas is settling (a run's process group still ending, fence.ts). */
const settled = async () => {
  for (let i = 0; i < 400 && settlingFrames(SCOPE).size; i++) await new Promise((r) => setTimeout(r, 25));
};

/** (e) after every test: no run, no reservation, no settling frame, no busy scope is left. */
afterEach(async () => {
  fail.sourceSet = false;
  for (let i = 0; i < 200 && agentGlobals().runs.size; i++) await new Promise((r) => setTimeout(r, 25));
  await settled();
  expect(agentGlobals().runs.size).toBe(0);
  expect(canvasReservations(SCOPE).size).toBe(0);
  expect(settlingFrames(SCOPE).size).toBe(0);
  expect(agentGlobals().busy.size).toBe(0);
});

interface Script {
  hold?: string;
  bare?: string[];
  calls?: [string, Record<string, unknown>][];
  answer?: string;
  linger?: number;
  descendant?: { pidFile: string; termDelay: number | "ignore" };
}
const body = (script: Script, selectedNodeIds: string[], extra: Partial<ChatRequest> & Record<string, unknown> = {}) => ({
  scope: { type: "canvas", canvasId: CANVAS },
  message: JSON.stringify(script),
  context: { surface: "canvas", selectedNodeIds, itemIds: [] },
  ...extra,
});
const send = (b: Record<string, unknown>, signal?: AbortSignal) => {
  process.env.STASH_CLAUDE_BIN = FAKE("fenced");
  return chat.POST(new Request(`${origin}/api/agent/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b), signal }));
};
/** Start a run and read up to its start event. */
async function open(b: Record<string, unknown>, signal?: AbortSignal) {
  const res = await send(b, signal);
  expect(res.status).toBe(200);
  const stream = ndjson(res);
  const start = (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }>;
  return { stream, start };
}
/** Waits until a fenced run sits at its barrier. Its "holding" text is no signal: the runner holds text that comes
 * before the first accepted tool call (fix batch 3), so the fake writes `<hold>.at` instead. */
const reached = async (hold: { path: string }) => {
  for (let i = 0; i < 1000 && !existsSync(`${hold.path}.at`); i++) await new Promise((r) => setTimeout(r, 10));
  expect(existsSync(`${hold.path}.at`)).toBe(true);
};
const textOf = (id: string) => withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => String((doc.getMap("artboards").get(id) as { get(k: string): unknown }).get("text")));
const snapshot = () => withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => JSON.stringify(doc.getMap("artboards").toJSON()));
const results = (events: ChatEvent[]) => events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
const refusedWith = async (res: Response, status: number, code: string, reason: RegExp) => {
  expect(res.status).toBe(status);
  const events = await ndjson(res).rest();
  const { FRAME_SETTLING_MESSAGE } = await import("@/frame-settling");
  const handle = code === "busy" && !reason.test(FRAME_SETTLING_MESSAGE)
    ? { runId: expect.stringMatching(/^r_/), conversationId: expect.stringMatching(/^c_/), startedAt: expect.any(String) }
    : {};
  expect(events).toEqual([{ type: "error", code, message: expect.stringMatching(reason), ...handle }]);
};
const history = async (id: string) =>
  ConversationResponseSchema.parse(await (await conv.GET(new Request(`${origin}/api/agent/conversations/x?scope=${SCOPE}`), { params: Promise.resolve({ id }) })).json()).messages;

describe("(a) two fenced runs on two frames run at once", () => {
  it("B is admitted, writes and finishes while A is still open; then A finishes; histories, run ids and sessions are separate", { timeout: 30_000 }, async () => {
    const holdA = barrier();
    const A = await open(body({ hold: holdA.path, calls: [["set_text", { nodeId: ids.t1, text: "one, by A" }]], answer: "A done." }, [ids.F1], { parallel: true }));
    await reached(holdA);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId]]));

    const B = await open(body({ calls: [["set_text", { nodeId: ids.t2, text: "two, by B" }]], answer: "B done." }, [ids.F2], { parallel: true }));
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId], [ids.F2, B.start.runId]]));
    const bEvents = await B.stream.rest();
    expect(bEvents.at(-1)).toMatchObject({ type: "done", answer: "B done." });
    expect(results(bEvents).map((r) => [r.name, r.ok])).toEqual([["set_text", true]]);
    // B's edit landed while A is still live and has not written.
    expect(await textOf(ids.t2)).toBe("two, by B");
    expect(await textOf(ids.t1)).toBe("one");
    expect(agentGlobals().runs.get(A.start.runId)?.closed).toBeFalsy();

    holdA.release();
    const aEvents = await A.stream.rest();
    expect(aEvents.at(-1)).toMatchObject({ type: "done", answer: "A done." });
    expect(await textOf(ids.t1)).toBe("one, by A");

    expect(A.start.runId).not.toBe(B.start.runId);
    expect(A.start.conversationId).not.toBe(B.start.conversationId);
    // Read back from the store: two complete, separate histories and two sessions of their own.
    const store = agentStore(fixtureScope());
    const [sa, sb] = [store.agentSession(A.start.conversationId), store.agentSession(B.start.conversationId)];
    expect(sa?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sb?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sa!.sessionId).not.toBe(sb!.sessionId);
    const [ha, hb] = [await history(A.start.conversationId), await history(B.start.conversationId)];
    expect(ha.map((m) => [m.role, m.text])).toEqual([["user", expect.stringContaining("one, by A")], ["assistant", "A done."]]);
    expect(hb.map((m) => [m.role, m.text])).toEqual([["user", expect.stringContaining("two, by B")], ["assistant", "B done."]]);
  });
});

describe("(b) refusals name their rule and start nothing", () => {
  const conversations = () => agentStore(fixtureScope()).listConversations(SCOPE, 500).length;

  it("same frame, same conversation, a third run, and a broad run beside a fenced one", { timeout: 30_000 }, async () => {
    const holdA = barrier();
    const holdB = barrier();
    const A = await open(body({ hold: holdA.path }, [ids.F1], { parallel: true }));
    await reached(holdA);
    const before = conversations();

    await refusedWith(await send(body({}, [ids.F1], { parallel: true })), 409, "busy", /already working on this frame/);
    await refusedWith(await send(body({}, [ids.F2], { parallel: true, conversationId: A.start.conversationId })), 409, "busy", /one run per conversation/);
    await refusedWith(await send(body({}, [ids.F2])), 409, "busy", /^the agent is already working in this scope: a parallel run is working/);
    const B = await open(body({ hold: holdB.path }, [ids.F2], { parallel: true }));
    await reached(holdB);
    await refusedWith(await send(body({}, [ids.F3], { parallel: true })), 409, "busy", /2 runs are already working on this canvas/);
    await refusedWith(await send(body({}, [])), 409, "busy", /parallel runs are working/);
    expect(conversations()).toBe(before + 1);
    expect(agentGlobals().runs.size).toBe(2);

    holdA.release();
    holdB.release();
    expect((await A.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    expect((await B.stream.rest()).at(-1)).toMatchObject({ type: "done" });
  });

  it("a fenced run beside a broad one; the flag without one ad or motion frame; the flag in the library", { timeout: 30_000 }, async () => {
    const hold = barrier();
    const broad = await open(body({ hold: hold.path }, []));
    await reached(hold);
    const before = conversations();
    await refusedWith(await send(body({}, [ids.F2], { parallel: true })), 409, "busy", /whole canvas is working: a parallel run waits/);
    expect(conversations()).toBe(before);
    hold.release();
    expect((await broad.stream.rest()).at(-1)).toMatchObject({ type: "done" });

    // Not fenceable, even alone: refused, never run as a broad run.
    await refusedWith(await send({ ...body({}, [ids.F1]), scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [ids.F1], itemIds: [] }, parallel: true }), 400, "bad_input", /only on a canvas/);
    await refusedWith(await send(body({}, [ids.S], { parallel: true })), 400, "bad_input", /not a site frame/);
    await refusedWith(await send(body({}, [ids.F1, ids.F2], { parallel: true })), 400, "bad_input", /exactly one selected/);
    await refusedWith(await send(body({}, [ids.t1], { parallel: true })), 400, "bad_input", /ad or motion frame/);
    expect(conversations()).toBe(before + 0);
  });
});

describe("(c) a fenced run's writes are checked at the write", () => {
  it("outside the frame, the frame itself, a locked layer, an older own node outside it, and a tool outside the set change nothing", { timeout: 30_000 }, async () => {
    // First turn: a conversation, so its agent origin exists. Then that agent "owns" a node outside the frame.
    const first = await open(body({ answer: "ok" }, [ids.F1], { parallel: true }));
    expect((await first.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    const me = `agent:chat.${first.start.conversationId}`;
    await settled();
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      ids.loose = addText(doc, { frameId: ids.F3, x: 0, y: 200, width: 300, height: 60, text: "mine" }, me as never);
    });
    const was = await snapshot();
    const second = await open(
      body(
        {
          calls: [
            ["set_text", { nodeId: ids.t2, text: "outside" }],
            ["set_text", { nodeId: ids.loose, text: "owned, outside" }],
            ["set_style", { nodeIds: [ids.F1], style: { background: "#112233" } }],
            ["set_text", { nodeId: ids.locked, text: "locked" }],
            ["set_style", { nodeIds: [ids.t1, ids.t3], style: { color: "#ff0000" } }],
          ],
        },
        [ids.F1],
        { parallel: true, conversationId: first.start.conversationId },
      ),
    );
    const events = await second.stream.rest();
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const r = results(events);
    expect(r.map((x) => [x.name, x.ok])).toEqual([["set_text", false], ["set_text", false], ["set_style", false], ["set_text", false], ["set_style", false]]);
    expect(r[0]!.error).toMatch(/outside frame/);
    expect(r[1]!.error).toMatch(/outside frame/);
    expect(r[2]!.error).toMatch(/outside frame/);
    expect(r[3]!.error).toMatch(/is locked/);
    expect(r[4]!.error).toMatch(/outside frame/);
    expect(await snapshot()).toBe(was);

    // A write tool outside the fenced set: never listed, so the call is refused and nothing changes.
    const third = await open(body({ calls: [["place_item", { itemId: "u_" + "b".repeat(32) }], ["remove_nodes", { nodeIds: [ids.loose] }]] }, [ids.F1], { parallel: true }));
    const tools = (await third.stream.until((e) => e.type === "tools")) as Extract<ChatEvent, { type: "tools" }>;
    expect(tools.tools.map((t) => t.replace("mcp__stash__", "")).sort()).toEqual(
      ["get_board", "get_canvas", "get_card", "get_item", "get_reference", "get_selection", "list_boards", "report_friction", "search_library", "set_style", "set_text", "view_frame", "view_items"].sort(),
    );
    expect((await third.stream.rest()).at(-1)).toMatchObject({ type: "error", code: "tool_violation" });
    expect(await snapshot()).toBe(was);
  });
});

describe("1E: a bare Stash tool name in a fenced run", () => {
  it("one in the run's set is left for the CLI to refuse; one outside it stops the run at once", { timeout: 30_000 }, async () => {
    // Then the same tool by its full name: a turn with no accepted call gets the corrective attempt (fix batch 2).
    const ok = await open(body({ bare: ["set_text"], calls: [["set_text", { nodeId: ids.t1, text: "one, after a bare name" }]], answer: "fenced ok" }, [ids.F1], { parallel: true }));
    expect((await ok.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "fenced ok" });
    await settled();
    const out = await open(body({ bare: ["place_item"], answer: "LEAKED" }, [ids.F1], { parallel: true }));
    const events = await out.stream.rest();
    expect(events.at(-1)).toEqual({ type: "error", code: "tool_violation", message: "The agent was stopped: it called a tool outside Stash House." });
    expect(JSON.stringify(events)).not.toContain("LEAKED");
  });
});

describe("(d) every end path releases the frame; the other run goes on", () => {
  /** A holds F1, B holds F2; `end` ends A; then F1 is free for a new fenced run while B is still live. */
  async function endA(end: (a: Awaited<ReturnType<typeof open>>, stop: AbortController) => Promise<ChatEvent | undefined>, aBody?: Record<string, unknown>) {
    const holdA = barrier();
    const holdB = barrier();
    const stop = new AbortController();
    const A = await open(aBody ?? body({ hold: holdA.path }, [ids.F1], { parallel: true }), stop.signal);
    await reached(holdA);
    delete process.env.STASH_AGENT_TIMEOUT_MS;
    const B = await open(body({ hold: holdB.path, calls: [["set_text", { nodeId: ids.t2, text: `two ${barrierN}` }]] }, [ids.F2], { parallel: true }));
    await reached(holdB);
    const last = await end(A, stop);
    expect(await A.stream.next()).toBeNull();
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F2, B.start.runId]]));
    expect(agentGlobals().runs.get(B.start.runId)?.closed).toBeFalsy();
    await settled();
    const C = await open(body({ answer: "C" }, [ids.F1], { parallel: true }));
    expect((await C.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "C" });
    holdB.release();
    const bEvents = await B.stream.rest();
    expect(bEvents.at(-1)).toMatchObject({ type: "done" });
    expect(results(bEvents).map((r) => r.ok)).toEqual([true]);
    holdA.release();
    return last;
  }

  it("Stop", { timeout: 30_000 }, async () => {
    const last = await endA(async (A, stop) => {
      stop.abort();
      return A.stream.until((e) => e.type === "error");
    });
    expect(last).toMatchObject({ code: "stopped" });
  });

  it("timeout", { timeout: 30_000 }, async () => {
    process.env.STASH_AGENT_TIMEOUT_MS = "1500";
    const last = await endA(async (A) => A.stream.until((e) => e.type === "error"));
    expect(last).toMatchObject({ code: "timeout" });
  });

  it("an early end before the CLI starts: a stopped signal, and a CLI that cannot be started", { timeout: 30_000 }, async () => {
    // runChat with a signal that is already aborted: the run enters, then ends before any child starts.
    const req = ChatRequestSchema.parse(body({}, [ids.F1], { parallel: true }));
    const gone = new AbortController();
    gone.abort();
    const q = runChat(fixtureScope(), req, { apiBase: origin, signal: gone.signal, fenceFrameId: ids.F1 });
    const seen: ChatEvent[] = [];
    for await (const e of q) seen.push(e);
    expect(seen.at(-1)).toMatchObject({ type: "error", code: "stopped" });
    expect(canvasReservations(SCOPE).size).toBe(0);
    // A CLI whose interpreter is missing: spawn fails after admission.
    const bad = join(dir, "bad-cli.mjs");
    writeFileSync(bad, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    process.env.STASH_CLAUDE_BIN = bad;
    const res = await chat.POST(new Request(`${origin}/api/agent/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body({}, [ids.F1], { parallel: true })) }));
    expect((await ndjson(res).rest()).at(-1)).toMatchObject({ type: "error", code: "spawn_failed" });
    expect(canvasReservations(SCOPE).size).toBe(0);
    expect(existsSync(bad)).toBe(true);
  });
});

describe("(f) without the flag nothing changes", () => {
  it("a second run in the scope is refused as before, and a lone run has the full tool set", { timeout: 30_000 }, async () => {
    const hold = barrier();
    const A = await open(body({ hold: hold.path }, [ids.F1]));
    const tools = (await A.stream.until((e) => e.type === "tools")) as Extract<ChatEvent, { type: "tools" }>;
    expect(tools.tools).toEqual(expect.arrayContaining(["mcp__stash__place_item", "mcp__stash__remove_nodes", "mcp__stash__add_text", "mcp__stash__set_text"]));
    await reached(hold);
    await refusedWith(await send(body({}, [ids.F2])), 409, "busy", /^the agent is already working in this scope$/);
    hold.release();
    expect((await A.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    const mcpEnv = readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] }).at(-1)!.argv;
    const env = JSON.parse(mcpEnv[mcpEnv.indexOf("--mcp-config") + 1]!).mcpServers.stash.env as Record<string, string>;
    expect(env.STASH_AGENT_FENCE_FRAME).toBeUndefined();
  });
});

/** The argv the fake CLI got on its last start (runs.jsonl in the agent work folder). */
const lastArgv = () => readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] }).at(-1)!.argv;
const conversationCount = () => agentStore(fixtureScope()).listConversations(SCOPE, 500).length;

describe("fix round after the review of the first build", () => {
  it("item 1: the flag with selected library items, or from a surface that is not the canvas, is refused and starts nothing", { timeout: 30_000 }, async () => {
    const before = conversationCount();
    const withItems = { surface: "canvas", selectedNodeIds: [ids.F1], itemIds: ["u_" + "c".repeat(32)] };
    await refusedWith(await send({ ...body({ answer: "ran" }, [ids.F1]), context: withItems, parallel: true }), 400, "bad_input", /no selected library items/);
    const fromLibrary = { surface: "library", selectedNodeIds: [ids.F1], itemIds: [] };
    await refusedWith(await send({ ...body({ answer: "ran" }, [ids.F1]), context: fromLibrary, parallel: true }), 400, "bad_input", /sent from the canvas/);
    expect(conversationCount()).toBe(before);
    expect(agentGlobals().runs.size).toBe(0);
  });

  it("item 2: a run that would resume the session a live run resumes is refused before it starts; the first finishes", { timeout: 30_000 }, async () => {
    // Two conversations, each with one finished turn; then B's stored session is made A's (as a fake CLI can do).
    const a0 = await open(body({ answer: "a0" }, [ids.F1], { parallel: true }));
    expect((await a0.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    const b0 = await open(body({ answer: "b0" }, [ids.F2], { parallel: true }));
    expect((await b0.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    const store = agentStore(fixtureScope());
    const shared = store.agentSession(a0.start.conversationId)!.sessionId;
    store.setAgentSession(b0.start.conversationId, a0.start.model, shared);

    const hold = barrier();
    const A = await open(body({ hold: hold.path, answer: "A again" }, [ids.F1], { parallel: true, conversationId: a0.start.conversationId }));
    await reached(hold);
    const argv = lastArgv();
    expect(argv[argv.indexOf("--resume") + 1]).toBe(shared);
    const bBefore = (await history(b0.start.conversationId)).length;

    await refusedWith(await send(body({ answer: "B again" }, [ids.F2], { parallel: true, conversationId: b0.start.conversationId })), 409, "busy", /resume the same CLI session/);
    expect(agentGlobals().runs.size).toBe(1);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId]]));
    expect((await history(b0.start.conversationId)).length).toBe(bBefore);

    hold.release();
    expect((await A.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "A again" });
  });

  it("item 3: a fenced run's system instructions name only the tools it has and say the rest cannot be done", { timeout: 30_000 }, async () => {
    const r = await open(body({ answer: "ok" }, [ids.F1], { parallel: true }));
    const listed = (await r.stream.until((e) => e.type === "tools")) as Extract<ChatEvent, { type: "tools" }>;
    expect((await r.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    const argv = lastArgv();
    const system = argv[argv.indexOf("--append-system-prompt") + 1]!;
    const have = new Set(listed.tools.map((t) => t.replace("mcp__stash__", "")));
    const excluded = AGENT_TOOL_NAMES.filter((n) => !have.has(n));
    expect(excluded).toEqual(expect.arrayContaining(["render_motion", "generate_image", "place_item", "change_site", "estimate_generation"]));
    const named = excluded.filter((n) => new RegExp(`\\b${n}\\b`).test(system));
    expect(named).toEqual([]);
    expect(system).toMatch(/\bset_text\b/);
    expect(system).toMatch(/\bset_style\b/);
    expect(system).toMatch(/cannot be done in this run/);
    // Spec 1: no awareness blocks either, since they name read tools (get_app_guide, get_canvas_history) a fenced run lacks.
    const stdin = readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stdin: string }).at(-1)!.stdin;
    expect(stdin).not.toMatch(/get_app_guide|get_canvas_history/);
  });

  it("item 4: a throw while A's live run is built frees F1 at once; B, open and streaming, finishes", { timeout: 30_000 }, async () => {
    const holdB = barrier();
    const B = await open(body({ hold: holdB.path, calls: [["set_text", { nodeId: ids.t2, text: "two, after a throw" }]] }, [ids.F2], { parallel: true }));
    await reached(holdB);
    fail.sourceSet = true;
    const res = await send(body({ answer: "never" }, [ids.F1], { parallel: true }));
    fail.sourceSet = false;
    await refusedWith(res, 500, "agent_error", /could not start/);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F2, B.start.runId]]));
    expect(agentGlobals().runs.get(B.start.runId)?.closed).toBeFalsy();

    await settled();
    const C = await open(body({ answer: "C" }, [ids.F1], { parallel: true }));
    expect((await C.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "C" });
    holdB.release();
    const bEvents = await B.stream.rest();
    expect(bEvents.at(-1)).toMatchObject({ type: "done" });
    expect(results(bEvents).map((x) => x.ok)).toEqual([true]);
    expect(await textOf(ids.t2)).toBe("two, after a throw");
  });

  it("item 4: a CLI still up after its answer keeps F1 reserved through cleanup, and frees it after", { timeout: 30_000 }, async () => {
    const A = await open(body({ answer: "A", linger: 1500 }, [ids.F1], { parallel: true }));
    await A.stream.until((e) => e.type === "done");
    expect(agentGlobals().runs.get(A.start.runId)?.closed).toBe(true);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId]]));
    await refusedWith(await send(body({}, [ids.F1], { parallel: true })), 409, "busy", /already working on this frame/);
    expect(await A.stream.next()).toBeNull();
    expect(canvasReservations(SCOPE).size).toBe(0);
    await settled();
    const C = await open(body({ answer: "C" }, [ids.F1], { parallel: true }));
    expect((await C.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "C" });
  });
});

/** Whether a process is still there (signal 0 checks without sending anything). */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readPid = (path: string) => Number(readFileSync(path, "utf8"));
let pidN = 0;
const pidFile = () => join(bar, `pid${++pidN}`);

describe("lead round 2: a frame stays reserved until the run's whole process group is gone", () => {
  /**
   * A's descendant outlives the CLI. The reply, done, the saved session and the conversation keep today's timing;
   * only F1 stays reserved (settling) while the descendant lives. Another frame is admitted throughout.
   */
  async function settlingCase(termDelay: number | "ignore", endA?: (stop: AbortController, a: Awaited<ReturnType<typeof open>>) => Promise<void>) {
    const pf = pidFile();
    const stop = new AbortController();
    const hold = endA ? barrier() : undefined;
    const A = await open(body({ answer: "A", descendant: { pidFile: pf, termDelay }, ...(hold ? { hold: hold.path } : {}) }, [ids.F1], { parallel: true }), stop.signal);
    if (endA) {
      await reached(hold!);
      await endA(stop, A);
    } else {
      const done = await A.stream.until((e) => e.type === "done");
      expect(done).toMatchObject({ type: "done", answer: "A" });
    }
    const pid = readPid(pf);
    expect(alive(pid)).toBe(true);
    // The stream ends (cleanup ran): the run, its conversation and its frame's live reservation are gone at once.
    expect(await A.stream.next()).toBeNull();
    expect(agentGlobals().runs.size).toBe(0);
    expect(canvasReservations(SCOPE).size).toBe(0);
    expect(settlingFrames(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId]]));
    if (!endA) {
      const h = await history(A.start.conversationId);
      expect(h.map((m) => [m.role, m.text])).toEqual([["user", expect.any(String)], ["assistant", "A"]]);
      expect(agentStore(fixtureScope()).agentSession(A.start.conversationId)?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    }

    // F1: refused with its own reason while A's descendant lives. The same text a live run gets is not used.
    await refusedWith(await send(body({ answer: "too soon" }, [ids.F1], { parallel: true })), 409, "busy", /^the last run on this frame is finishing up/);
    expect(alive(pid)).toBe(true);
    // Another frame, in A's own conversation (its busy state ended with the run): admitted while F1 settles.
    const B = await open(body({ answer: "B" }, [ids.F2], { parallel: true, conversationId: A.start.conversationId }));
    expect((await B.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "B" });
    expect(settlingFrames(SCOPE).get(ids.F1)).toBe(A.start.runId);
    await refusedWith(await send(body({ answer: "too soon" }, [ids.F1], { parallel: true })), 409, "busy", /finishing up/);
    expect(alive(pid)).toBe(true);

    // When the group is gone, F1 is free; never before.
    for (let i = 0; i < 400 && settlingFrames(SCOPE).has(ids.F1); i++) await new Promise((r) => setTimeout(r, 10));
    expect(settlingFrames(SCOPE).has(ids.F1)).toBe(false);
    expect(alive(pid)).toBe(false);
    const C = await open(body({ answer: "C" }, [ids.F1], { parallel: true }));
    expect((await C.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "C" });
    hold?.release();
    return pid;
  }

  it("done, then a descendant that takes 1.5 s after SIGTERM: F1 settles until it exits", { timeout: 30_000 }, async () => {
    await settlingCase(1500);
  });

  it("the SIGKILL grace: a descendant that ignores SIGTERM holds F1 until the group's SIGKILL", { timeout: 30_000 }, async () => {
    const t0 = Date.now();
    await settlingCase("ignore");
    // killGroup sends SIGKILL 2 s after SIGTERM: the frame cannot have been free before that.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2000);
  });

  it("Stop: the reply ends at once, F1 settles until the descendant is gone", { timeout: 30_000 }, async () => {
    await settlingCase(1500, async (stop, A) => {
      stop.abort();
      expect(await A.stream.until((e) => e.type === "error")).toMatchObject({ code: "stopped" });
    });
  });

  it("without the flag nothing changes: a broad run's scope is free when its stream ends, descendant or not", { timeout: 30_000 }, async () => {
    const pf = pidFile();
    const A = await open(body({ answer: "A", descendant: { pidFile: pf, termDelay: 1500 } }, [ids.F1]));
    expect((await A.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "A" });
    const pid = readPid(pf);
    expect(alive(pid)).toBe(true);
    expect(settlingFrames(SCOPE).size).toBe(0);
    const B = await open(body({ answer: "B" }, [ids.F1]));
    expect((await B.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "B" });
    for (let i = 0; i < 400 && alive(pid); i++) await new Promise((r) => setTimeout(r, 10));
  });
});

describe("lead round 2: the hold itself, on a real process group (the paths a run cannot reach in a test)", () => {
  /** A group like a run's: a detached leader that exits at once, leaving a member that ignores SIGTERM. */
  async function orphanGroup() {
    const pf = pidFile();
    const member = `require("node:fs").writeFileSync(${JSON.stringify(pf)},String(process.pid));process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`;
    const leader = spawn(process.execPath, ["-e", `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(member)}],{stdio:"ignore"}).unref()`], { detached: true, stdio: "ignore" });
    await new Promise((r) => leader.on("exit", r));
    for (let i = 0; i < 200 && !existsSync(pf); i++) await new Promise((r) => setTimeout(r, 10));
    return { pgid: leader.pid!, member: readPid(pf) };
  }

  it("the watchdog's order (SIGKILL to the group, then cleanup): held until the group is reaped, then free", { timeout: 30_000 }, async () => {
    const { pgid, member } = await orphanGroup();
    process.kill(-pgid, "SIGKILL");
    holdFrameUntilGroupGone({ runId: "r_watchdog", scope: SCOPE, frameId: ids.F3 }, pgid);
    for (let i = 0; i < 200 && settlingFrames(SCOPE).size; i++) await new Promise((r) => setTimeout(r, 10));
    expect(settlingFrames(SCOPE).size).toBe(0);
    expect(alive(member)).toBe(false);
  });

  it("a group that got no signal at all is not released on a timer: it gets SIGKILL past the grace, then the frame is free", { timeout: 30_000 }, async () => {
    const { pgid, member } = await orphanGroup();
    holdFrameUntilGroupGone({ runId: "r_unsignalled", scope: SCOPE, frameId: ids.F3 }, pgid);
    await new Promise((r) => setTimeout(r, 2000));
    expect(settlingFrames(SCOPE)).toEqual(new Map([[ids.F3, "r_unsignalled"]]));
    await refusedWith(await send(body({}, [ids.F3], { parallel: true })), 409, "busy", /^the last run on this frame is finishing up: send again in a moment$/);
    expect(alive(member)).toBe(true);
    for (let i = 0; i < 400 && settlingFrames(SCOPE).size; i++) await new Promise((r) => setTimeout(r, 10));
    expect(settlingFrames(SCOPE).size).toBe(0);
    expect(alive(member)).toBe(false);
  });
});
describe("M17 dock client against the chat route", () => {
  it.each(["stop", "reload one", "reload both"])("holds A with a point and restores both chats after %s", { timeout: 30000 }, async (mode) => {
    const { startChat, sendTarget, stopChat, getSession, restoreThread, openThread, resetAgentAuthority } = await import("@/agent-ui/store");
    const { turnText } = await import("@/agent-ui/thread");
    const list = await import("@/app/api/agent/conversations/route");
    const scope = { type: "canvas", canvasId: CANVAS } as const;
    const holdA = barrier(),
      holdB = barrier();
    const fetchReal = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (typeof url !== "string" || !url.startsWith("/api/agent/")) return fetchReal(url, init);
      const req = new Request(origin + url, init);
      if (url === "/api/agent/chat") return send(JSON.parse(String(init?.body)), init?.signal ?? undefined);
      if (url.startsWith("/api/agent/conversations?")) return list.GET(req);
      const params = Promise.resolve({ id: new URL(req.url).pathname.split("/").pop()! });
      return init?.method === "PATCH" ? conv.PATCH(req, { params }) : conv.GET(req, { params });
    });
    const session = () => getSession(scope);
    const reply = () => {
      const t = session().turns.at(-1);
      return t?.role === "assistant" ? turnText(t) : "";
    };
    const launch = (id: string, name: string, script: Script) => {
      const target = {
        ...sendTarget(scope),
        frame: { id, name },
        ...(id === ids.F1 && {
          point: {
            mark: { frameId: id, width: 1080, height: 1080, x: 950, y: 950 },
            check: () => null,
            accepted: () => {},
          },
        }),
      };
      return startChat(scope, JSON.stringify(script), { surface: "canvas", itemIds: [], selectedNodeIds: [id] }, target);
    };
    try {
      const a = launch(ids.F1, "First", { hold: holdA.path, answer: "Never" });
      await reached(holdA);
      await vi.waitFor(() => expect(session().conversationId).toBeTruthy(), { timeout: 8000 });
      const c1 = session().conversationId!;
      const b = launch(ids.F2, "Second", {
        hold: holdB.path,
        calls: [["set_text", { nodeId: ids.t2, text: "Edited in parallel" }]],
        answer: "Second finished",
      });
      expect(b).not.toBeNull();
      await vi.waitFor(() => expect(session().conversationId).not.toBe(c1), { timeout: 8000 });
      const c2 = session().conversationId!;
      await reached(holdB);
      expect(session().turns).toHaveLength(2);
      if (mode === "reload both") {
        resetAgentAuthority();
        await Promise.all([a, b]);
        for (const id of [c1, c2]) {
          await vi.waitFor(async () => expect((await history(id)).at(-1)?.events.at(-1)).toMatchObject({ code: "stopped" }));
          await openThread(scope, id);
          expect(session().turns.at(-1)).toMatchObject({ status: "stopped" });
          expect(session().busy).toBe(false);
          expect(session().frames).toHaveLength(0);
        }
        return;
      }
      holdB.release();
      await b;
      expect(await textOf(ids.t2)).toBe("Edited in parallel");
      expect(canvasReservations(SCOPE).has(ids.F1)).toBe(true);
      expect(reply()).toContain("Second finished");
      if (mode === "reload one") resetAgentAuthority();
      else stopChat(scope);
      await a;
      await vi.waitFor(async () => expect((await history(c1)).at(-1)?.events.at(-1)).toMatchObject({ code: "stopped" }));
      resetAgentAuthority();
      await restoreThread(scope);
      await openThread(scope, c1);
      expect(session().turns.at(-1)).toMatchObject({ status: "stopped" });
      expect(reply()).not.toContain("Second finished");
      await openThread(scope, c2);
      expect(session().turns.at(-1)).toMatchObject({ status: "done" });
      expect(reply()).toBe("Second finished");
      expect(session().threads?.find((t) => t.id === c2)?.title).toBe("Second");
    } finally {
      holdA.release();
      holdB.release();
      resetAgentAuthority();
      vi.unstubAllGlobals();
    }
  });
});

it("re-exports the shared finishing-up refusal, even if its wording changes", async () => {
  const client: { FRAME_SETTLING_MESSAGE: string } = await import("@/frame-settling");
  const server = await import("@/agent-server/fence");
  const message = vi.spyOn(client, "FRAME_SETTLING_MESSAGE", "get");
  try {
    message.mockReturnValue("Changed wording");
    expect(server.FRAME_SETTLING_MESSAGE).toBe("Changed wording");
  } finally {
    message.mockRestore();
  }
});
