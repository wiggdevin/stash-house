// @vitest-environment node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AGENT_TOOL_NAMES, ChatRequestSchema, ConversationResponseSchema, type ChatEvent, type ChatRequest } from "@stash/schema";
import { withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { alive, FAKE, makeBarriers, mcpEnvOf, ndjson, post, readRuns, sleep, startSyncHttp, systemArg, tempStore } from "./helpers";

const fail = vi.hoisted(() => ({ sourceSet: false }));
vi.mock("@/agent-server/placeholders", async (orig) => {
  const real = await orig<typeof import("@/agent-server/placeholders")>();
  return { ...real, realSourceSet: (...a: Parameters<typeof real.realSourceSet>) => { if (fail.sourceSet) throw new Error("source set failed"); return real.realSourceSet(...a); } };
});

const dir = tempStore("parallel-runs");
const { addText, createFrame, setLocked } = await import("@stash/doc");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { canvasReservations, holdFrameUntilGroupGone, settlingFrames } = await import("@/agent-server/fence");
const { runChat } = await import("@/agent-server/runner");

const U = "local-user" as const, CANVAS = "parallel", SCOPE = `canvas:${CANVAS}`;
const ids = { F1: "", F2: "", F3: "", S: "", t1: "", t2: "", t3: "", locked: "", loose: "" };
const { next, barrier, pidFile, waitAt } = makeBarriers(dir);
const readPid = (path: string) => Number(readFileSync(path, "utf8"));
let srv: Awaited<ReturnType<typeof startSyncHttp>>;

beforeAll(async () => {
  process.env.STASH_AGENT_IDLE_MS = "60000";
  srv = await startSyncHttp(dir);
  await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => {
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
}, 65_000);

afterAll(async () => { await settleJobs(); await srv.stop(); rmSync(dir, { recursive: true, force: true }); });
const settled = async () => { for (let i = 0; i < 400 && settlingFrames(SCOPE).size; i++) await sleep(25); };
afterEach(async () => {
  fail.sourceSet = false;
  for (let i = 0; i < 200 && agentGlobals().runs.size; i++) await sleep(25);
  await settled();
  expect([agentGlobals().runs.size, canvasReservations(SCOPE).size, settlingFrames(SCOPE).size, agentGlobals().busy.size]).toEqual([0, 0, 0, 0]);
});

interface Script { hold?: string; bare?: string[]; calls?: [string, Record<string, unknown>][]; answer?: string; linger?: number; descendant?: { pidFile: string; termDelay: number | "ignore" } }
const body = (script: Script, selectedNodeIds: string[], extra: Partial<ChatRequest> & Record<string, unknown> = {}) =>
  ({ scope: { type: "canvas", canvasId: CANVAS }, message: JSON.stringify(script), context: { surface: "canvas", selectedNodeIds, itemIds: [] }, ...extra });
const send = (b: Record<string, unknown>, signal?: AbortSignal) => {
  process.env.STASH_CLAUDE_BIN = FAKE("fenced");
  return chat.POST(post(`${srv.origin}/api/agent/chat`, b, {}, signal));
};
async function open(b: Record<string, unknown>, signal?: AbortSignal) {
  const res = await send(b, signal);
  expect(res.status).toBe(200);
  const stream = ndjson(res);
  return { stream, start: (await stream.until((e) => e.type === "start")) as Extract<ChatEvent, { type: "start" }> };
}
const reached = async (hold: { path: string }) => { await waitAt([hold.path]); expect(existsSync(`${hold.path}.at`)).toBe(true); };
const textOf = (id: string) => withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => String((doc.getMap("artboards").get(id) as { get(k: string): unknown }).get("text")));
const snapshot = () => withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => JSON.stringify(doc.getMap("artboards").toJSON()));
const results = (events: ChatEvent[]) => events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
const refusedWith = async (res: Response, status: number, code: string, reason: RegExp) => {
  expect(res.status).toBe(status);
  const { FRAME_SETTLING_MESSAGE } = await import("@/frame-settling");
  const handle = code === "busy" && !reason.test(FRAME_SETTLING_MESSAGE) ? { runId: expect.stringMatching(/^r_/), conversationId: expect.stringMatching(/^c_/), startedAt: expect.any(String) } : {};
  expect(await ndjson(res).rest()).toEqual([{ type: "error", code, message: expect.stringMatching(reason), ...handle }]);
};
const history = async (id: string) =>
  ConversationResponseSchema.parse(await (await conv.GET(new Request(`${srv.origin}/api/agent/conversations/x?scope=${SCOPE}`), { params: Promise.resolve({ id }) })).json()).messages;
const convCount = () => agentStore(fixtureScope()).listConversations(SCOPE, 500).length;

describe("M17 parallel fenced runs", () => {
  it("runs two fenced frames concurrently with separate histories/sessions and enforces admission refusals", { timeout: 60_000 }, async () => {
    const hA = barrier(), hB = barrier();
    const A = await open(body({ hold: hA.path, calls: [["set_text", { nodeId: ids.t1, text: "one, by A" }]], answer: "A done." }, [ids.F1], { parallel: true }));
    await reached(hA);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId]]));
    const before = convCount();

    await refusedWith(await send(body({}, [ids.F1], { parallel: true })), 409, "busy", /already working on this frame/);
    await refusedWith(await send(body({}, [ids.F2], { parallel: true, conversationId: A.start.conversationId })), 409, "busy", /one run per conversation/);
    await refusedWith(await send(body({}, [ids.F2])), 409, "busy", /^the agent is already working in this scope: a parallel run is working/);

    const B = await open(body({ hold: hB.path, calls: [["set_text", { nodeId: ids.t2, text: "two, by B" }]], answer: "B done." }, [ids.F2], { parallel: true }));
    await reached(hB);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId], [ids.F2, B.start.runId]]));
    await refusedWith(await send(body({}, [ids.F3], { parallel: true })), 409, "busy", /2 runs are already working on this canvas/);
    await refusedWith(await send(body({}, [])), 409, "busy", /parallel runs are working/);
    expect(convCount()).toBe(before + 1);

    hB.release();
    const bEv = await B.stream.rest();
    expect(bEv.at(-1)).toMatchObject({ type: "done", answer: "B done." });
    expect([results(bEv).map((r) => [r.name, r.ok]), await textOf(ids.t2), await textOf(ids.t1), !!agentGlobals().runs.get(A.start.runId)?.closed]).toEqual([[["set_text", true]], "two, by B", "one", false]);

    hA.release();
    expect((await A.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "A done." });
    expect(await textOf(ids.t1)).toBe("one, by A");
    const store = agentStore(fixtureScope()), [sa, sb] = [store.agentSession(A.start.conversationId)!.sessionId, store.agentSession(B.start.conversationId)!.sessionId];
    expect(sa).toMatch(/^[0-9a-f-]{36}$/); expect(sa).not.toBe(sb);
    expect((await history(A.start.conversationId)).map((m) => [m.role, m.text])).toEqual([["user", expect.stringContaining("one, by A")], ["assistant", "A done."]]);
    expect((await history(B.start.conversationId)).map((m) => [m.role, m.text])).toEqual([["user", expect.stringContaining("two, by B")], ["assistant", "B done."]]);

    const hBroad = barrier(), broad = await open(body({ hold: hBroad.path }, []));
    await reached(hBroad);
    const cBroad = convCount();
    await refusedWith(await send(body({}, [ids.F2], { parallel: true })), 409, "busy", /whole canvas is working: a parallel run waits/);
    await refusedWith(await send(body({}, [ids.F2])), 409, "busy", /^the agent is already working in this scope$/);
    hBroad.release();
    expect((await broad.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    expect(mcpEnvOf(readRuns(dir).at(-1)!.argv).STASH_AGENT_FENCE_FRAME).toBeUndefined();

    for (const [reqBody, pat] of [
      [{ ...body({}, [ids.F1]), scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [ids.F1], itemIds: [] }, parallel: true }, /only on a canvas/],
      [body({}, [ids.S], { parallel: true }), /not a site frame/],
      [body({}, [ids.F1, ids.F2], { parallel: true }), /exactly one selected/],
      [body({}, [ids.t1], { parallel: true }), /ad or motion frame/],
      [{ ...body({ answer: "ran" }, [ids.F1]), context: { surface: "canvas", selectedNodeIds: [ids.F1], itemIds: ["u_" + "c".repeat(32)] }, parallel: true }, /no selected library items/],
      [{ ...body({ answer: "ran" }, [ids.F1]), context: { surface: "library", selectedNodeIds: [ids.F1], itemIds: [] }, parallel: true }, /sent from the canvas/],
    ] as [Record<string, unknown>, RegExp][]) await refusedWith(await send(reqBody), 400, "bad_input", pat);
    expect(convCount()).toBe(cBroad);
  });

  it("enforces fenced write boundaries, fenced system rules, bare names, and duplicate CLI session locks", { timeout: 60_000 }, async () => {
    const first = await open(body({ answer: "ok" }, [ids.F1], { parallel: true }));
    const listed = (await first.stream.until((e) => e.type === "tools")) as Extract<ChatEvent, { type: "tools" }>;
    expect((await first.stream.rest()).at(-1)).toMatchObject({ type: "done" });
    const have = new Set(listed.tools.map((t) => t.replace("mcp__stash__", "")));
    expect([...have].sort()).toEqual(["get_board", "get_canvas", "get_card", "get_item", "get_reference", "get_selection", "list_boards", "report_friction", "search_library", "set_style", "set_text", "view_frame", "view_items"].sort());
    const last = readRuns(dir).at(-1)!, sys = systemArg(last.argv);
    expect(AGENT_TOOL_NAMES.filter((n) => !have.has(n) && new RegExp(`\\b${n}\\b`).test(sys))).toEqual([]);
    expect(sys).toMatch(/\bset_text\b/); expect(sys).toMatch(/\bset_style\b/); expect(sys).toMatch(/cannot be done in this run/);
    expect(last.stdin).not.toMatch(/get_app_guide|get_canvas_history/);

    await settled();
    await withFixtureDoc(srv.sync.hocuspocus, CANVAS, (doc) => { ids.loose = addText(doc, { frameId: ids.F3, x: 0, y: 200, width: 300, height: 60, text: "mine" }, `agent:chat.${first.start.conversationId}` as never); });
    const was = await snapshot();
    const badCalls = await open(body({ calls: [["set_text", { nodeId: ids.t2, text: "outside" }], ["set_text", { nodeId: ids.loose, text: "owned" }], ["set_style", { nodeIds: [ids.F1], style: { background: "#112233" } }], ["set_text", { nodeId: ids.locked, text: "locked" }], ["set_style", { nodeIds: [ids.t1, ids.t3], style: { color: "#ff0000" } }]] }, [ids.F1], { parallel: true, conversationId: first.start.conversationId }));
    const r = results(await badCalls.stream.rest());
    expect(r.map((x) => [x.name, x.ok])).toEqual([["set_text", false], ["set_text", false], ["set_style", false], ["set_text", false], ["set_style", false]]);
    expect(r[3]!.error).toMatch(/is locked/); expect(await snapshot()).toBe(was);

    const outTool = await open(body({ calls: [["place_item", { itemId: "u_" + "b".repeat(32) }]] }, [ids.F1], { parallel: true }));
    expect((await outTool.stream.rest()).at(-1)).toMatchObject({ type: "error", code: "tool_violation" });
    expect(await snapshot()).toBe(was);

    await settled();
    expect((await (await open(body({ bare: ["set_text"], calls: [["set_text", { nodeId: ids.t1, text: "after bare" }]], answer: "fenced ok" }, [ids.F1], { parallel: true }))).stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "fenced ok" });
    await settled();
    const bareOut = await (await open(body({ bare: ["place_item"], answer: "LEAKED" }, [ids.F1], { parallel: true }))).stream.rest();
    expect(bareOut.at(-1)).toEqual({ type: "error", code: "tool_violation", message: "The agent was stopped: it called a tool outside Stash House." });
    expect(JSON.stringify(bareOut)).not.toContain("LEAKED");

    await settled();
    const b0 = await open(body({ answer: "b0" }, [ids.F2], { parallel: true }));
    await b0.stream.rest();
    const store = agentStore(fixtureScope());
    store.setAgentSession(b0.start.conversationId, first.start.model, store.agentSession(first.start.conversationId)!.sessionId);
    const hold = barrier(), A = await open(body({ hold: hold.path, answer: "A again" }, [ids.F1], { parallel: true, conversationId: first.start.conversationId }));
    await reached(hold);
    await refusedWith(await send(body({ answer: "B again" }, [ids.F2], { parallel: true, conversationId: b0.start.conversationId })), 409, "busy", /resume the same CLI session/);
    hold.release(); expect((await A.stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "A again" });
  });

  it("releases frame on Stop, timeout, pre-start abort, spawn failure, sourceSet throw, and lingering CLI cleanup", { timeout: 60_000 }, async () => {
    for (const kind of ["stop", "timeout"] as const) {
      const hA = barrier(), hB = barrier(), ac = new AbortController();
      if (kind === "timeout") process.env.STASH_AGENT_TIMEOUT_MS = "4000";
      try {
        const A = await open(body({ hold: hA.path }, [ids.F1], { parallel: true }), ac.signal);
        await reached(hA); delete process.env.STASH_AGENT_TIMEOUT_MS;
        const B = await open(body({ hold: hB.path, calls: [["set_text", { nodeId: ids.t2, text: `two ${next()}` }]] }, [ids.F2], { parallel: true }));
        await reached(hB);
        if (kind === "stop") ac.abort();
        expect(await A.stream.until((e) => e.type === "error")).toMatchObject({ code: kind === "stop" ? "stopped" : "timeout" });
        expect(await A.stream.next()).toBeNull();
        for (let i = 0; i < 200 && canvasReservations(SCOPE).has(ids.F1); i++) await sleep(20);
        expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F2, B.start.runId]]));
        await settled();
        expect((await (await open(body({ answer: "C" }, [ids.F1], { parallel: true }))).stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "C" });
        hB.release(); hA.release(); expect((await B.stream.rest()).at(-1)).toMatchObject({ type: "done" }); await settled();
      } finally { delete process.env.STASH_AGENT_TIMEOUT_MS; hA.release(); hB.release(); }
    }

    const gone = new AbortController(); gone.abort();
    const seen: ChatEvent[] = [];
    for await (const e of runChat(fixtureScope(), ChatRequestSchema.parse(body({}, [ids.F1], { parallel: true })), { apiBase: srv.origin, signal: gone.signal, fenceFrameId: ids.F1 })) seen.push(e);
    expect(seen.at(-1)).toMatchObject({ type: "error", code: "stopped" });
    expect(canvasReservations(SCOPE).size).toBe(0);

    const bad = join(dir, "bad-cli.mjs"); writeFileSync(bad, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    process.env.STASH_CLAUDE_BIN = bad;
    expect((await ndjson(await chat.POST(post(`${srv.origin}/api/agent/chat`, body({}, [ids.F1], { parallel: true })))).rest()).at(-1)).toMatchObject({ type: "error", code: "spawn_failed" });

    const hB2 = barrier(), B2 = await open(body({ hold: hB2.path, calls: [["set_text", { nodeId: ids.t2, text: "after throw" }]] }, [ids.F2], { parallel: true }));
    await reached(hB2);
    fail.sourceSet = true; const rFail = await send(body({ answer: "never" }, [ids.F1], { parallel: true })); fail.sourceSet = false;
    await refusedWith(rFail, 500, "agent_error", /could not start/);
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F2, B2.start.runId]]));
    hB2.release(); await B2.stream.rest(); await settled();

    const linger = await open(body({ answer: "A", linger: 1500 }, [ids.F1], { parallel: true }));
    await linger.stream.until((e) => e.type === "done");
    expect(canvasReservations(SCOPE)).toEqual(new Map([[ids.F1, linger.start.runId]]));
    await refusedWith(await send(body({}, [ids.F1], { parallel: true })), 409, "busy", /already working on this frame/);
    expect([await linger.stream.next(), canvasReservations(SCOPE).size]).toEqual([null, 0]);
  });

  it("holds frame in settlingFrames until descendant process group exits (normal, SIGKILL, Stop, broad, watchdog, unsignalled)", { timeout: 60_000 }, async () => {
    async function settlingCase(termDelay: number | "ignore", doStop = false) {
      const pf = pidFile(), ac = new AbortController(), hold = doStop ? barrier() : undefined;
      const A = await open(body({ answer: "A", descendant: { pidFile: pf, termDelay }, ...(hold ? { hold: hold.path } : {}) }, [ids.F1], { parallel: true }), ac.signal);
      if (doStop) { await reached(hold!); ac.abort(); expect(await A.stream.until((e) => e.type === "error")).toMatchObject({ code: "stopped" }); }
      else expect(await A.stream.until((e) => e.type === "done")).toMatchObject({ type: "done", answer: "A" });
      const pid = readPid(pf);
      expect([alive(pid), await A.stream.next()]).toEqual([true, null]);
      for (let i = 0; i < 200 && agentGlobals().runs.size; i++) await sleep(20);
      expect(settlingFrames(SCOPE)).toEqual(new Map([[ids.F1, A.start.runId]]));
      await refusedWith(await send(body({ answer: "too soon" }, [ids.F1], { parallel: true })), 409, "busy", /^the last run on this frame is finishing up/);
      expect((await (await open(body({ answer: "B" }, [ids.F2], { parallel: true, conversationId: A.start.conversationId }))).stream.rest()).at(-1)).toMatchObject({ type: "done", answer: "B" });
      await settled(); expect(alive(pid)).toBe(false); hold?.release();
    }
    await settlingCase(1500);
    const t0 = Date.now(); await settlingCase("ignore"); expect(Date.now() - t0).toBeGreaterThanOrEqual(2000);
    await settlingCase(1500, true);

    const pfB = pidFile();
    expect((await (await open(body({ answer: "A", descendant: { pidFile: pfB, termDelay: 1500 } }, [ids.F1]))).stream.rest()).at(-1)).toMatchObject({ type: "done" });
    expect(settlingFrames(SCOPE).size).toBe(0);
    const pidB = readPid(pfB);
    expect((await (await open(body({ answer: "B" }, [ids.F1]))).stream.rest()).at(-1)).toMatchObject({ type: "done" });
    for (let i = 0; i < 400 && alive(pidB); i++) await sleep(10);

    async function orphanGroup() {
      const pf = pidFile();
      const member = `require("node:fs").writeFileSync(${JSON.stringify(pf)},String(process.pid));process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`;
      const leader = spawn(process.execPath, ["-e", `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(member)}],{stdio:"ignore"}).unref()`], { detached: true, stdio: "ignore" });
      await new Promise((r) => leader.on("exit", r));
      for (let i = 0; i < 200 && !existsSync(pf); i++) await sleep(10);
      return { pgid: leader.pid!, member: readPid(pf) };
    }
    const g1 = await orphanGroup(); process.kill(-g1.pgid, "SIGKILL");
    holdFrameUntilGroupGone({ runId: "r_watchdog", scope: SCOPE, frameId: ids.F3 }, g1.pgid);
    await settled(); expect(alive(g1.member)).toBe(false);

    const g2 = await orphanGroup();
    holdFrameUntilGroupGone({ runId: "r_unsignalled", scope: SCOPE, frameId: ids.F3 }, g2.pgid);
    await sleep(2000);
    expect(settlingFrames(SCOPE)).toEqual(new Map([[ids.F3, "r_unsignalled"]]));
    await refusedWith(await send(body({}, [ids.F3], { parallel: true })), 409, "busy", /^the last run on this frame is finishing up: send again in a moment$/);
    await settled(); expect(alive(g2.member)).toBe(false);
  });

  it.each(["stop", "reload one", "reload both"])("dock client holds A with point and restores chats after %s", { timeout: 30_000 }, async (mode) => {
    const { getSession, openThread, resetAgentAuthority, restoreThread, sendTarget, startChat, stopChat } = await import("@/agent-ui/store");
    const { turnText } = await import("@/agent-ui/thread");
    const list = await import("@/app/api/agent/conversations/route");
    const scope = { type: "canvas", canvasId: CANVAS } as const;
    const hA = barrier(), hB = barrier(), fetchReal = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (typeof url !== "string" || !url.startsWith("/api/agent/")) return fetchReal(url, init);
      const req = new Request(srv.origin + url, init);
      if (url === "/api/agent/chat") return send(JSON.parse(String(init?.body)), init?.signal ?? undefined);
      if (url.startsWith("/api/agent/conversations?")) return list.GET(req);
      const params = Promise.resolve({ id: new URL(req.url).pathname.split("/").pop()! });
      return init?.method === "PATCH" ? conv.PATCH(req, { params }) : conv.GET(req, { params });
    });
    const session = () => getSession(scope), reply = () => { const t = session().turns.at(-1); return t?.role === "assistant" ? turnText(t) : ""; };
    const launch = (id: string, name: string, script: Script) => startChat(scope, JSON.stringify(script), { surface: "canvas", itemIds: [], selectedNodeIds: [id] }, {
      ...sendTarget(scope), frame: { id, name },
      ...(id === ids.F1 && { point: { mark: { frameId: id, width: 1080, height: 1080, x: 950, y: 950 }, check: () => null, accepted: () => {} } }),
    });
    try {
      const a = launch(ids.F1, "First", { hold: hA.path, answer: "Never" });
      await reached(hA);
      await vi.waitFor(() => expect(session().conversationId).toBeTruthy(), { timeout: 8000 });
      const c1 = session().conversationId!;
      const b = launch(ids.F2, "Second", { hold: hB.path, calls: [["set_text", { nodeId: ids.t2, text: "Edited in parallel" }]], answer: "Second finished" });
      expect(b).not.toBeNull();
      await vi.waitFor(() => expect(session().conversationId).not.toBe(c1), { timeout: 8000 });
      const c2 = session().conversationId!;
      await reached(hB);
      if (mode === "reload both") {
        resetAgentAuthority(); await Promise.all([a, b]);
        for (const id of [c1, c2]) {
          await vi.waitFor(async () => expect((await history(id)).at(-1)?.events.at(-1)).toMatchObject({ code: "stopped" }));
          await openThread(scope, id);
          expect(session().turns.at(-1)).toMatchObject({ status: "stopped" });
          expect([session().busy, session().frames.length]).toEqual([false, 0]);
        }
        return;
      }
      hB.release(); await b;
      expect([await textOf(ids.t2), canvasReservations(SCOPE).has(ids.F1)]).toEqual(["Edited in parallel", true]);
      expect(reply()).toContain("Second finished");
      if (mode === "reload one") resetAgentAuthority(); else stopChat(scope);
      await a;
      await vi.waitFor(async () => expect((await history(c1)).at(-1)?.events.at(-1)).toMatchObject({ code: "stopped" }));
      resetAgentAuthority(); await restoreThread(scope);
      await openThread(scope, c1); expect(session().turns.at(-1)).toMatchObject({ status: "stopped" }); expect(reply()).not.toContain("Second finished");
      await openThread(scope, c2); expect(session().turns.at(-1)).toMatchObject({ status: "done" }); expect(reply()).toBe("Second finished");
      expect(session().threads?.find((t) => t.id === c2)?.title).toBe("Second");
    } finally { hA.release(); hB.release(); resetAgentAuthority(); vi.unstubAllGlobals(); }
  });

  it("re-exports FRAME_SETTLING_MESSAGE live from @/frame-settling", async () => {
    const client: { FRAME_SETTLING_MESSAGE: string } = await import("@/frame-settling");
    const server = await import("@/agent-server/fence");
    const spy = vi.spyOn(client, "FRAME_SETTLING_MESSAGE", "get").mockReturnValue("Changed wording");
    try { expect(server.FRAME_SETTLING_MESSAGE).toBe("Changed wording"); } finally { spy.mockRestore(); }
  });
});
