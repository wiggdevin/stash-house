// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AgentStore } from "@stash/data";
import type { ChatEvent } from "@stash/schema";
// @ts-expect-error plain .mjs script without types
import { keepLog } from "../../../../../scripts/site-bench/keep-log.mjs";
import { BASE, FAKE, ndjson, post, readRuns, sleep, tempStore } from "./helpers";

const fail = vi.hoisted(() => ({ sourceSet: false }));
vi.mock("@/agent-server/placeholders", async (orig) => {
  const real = await orig<typeof import("@/agent-server/placeholders")>();
  return { ...real, realSourceSet: (...a: Parameters<typeof real.realSourceSet>) => { if (fail.sourceSet) throw new Error("source set failed"); return real.realSourceSet(...a); } };
});

const dir = tempStore("run-lifecycle");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const estimate = await import("@/app/api/generate/estimate/route");
const { scopedRoute } = await import("@/lib/auth/route-boundary");
const { agentServerConfig } = await import("@/agent-server/config");
const { cutOffLine } = await import("@/agent-server/runner");
const { settleJobs } = await import("@/agent-server/state");

const LIB = { type: "library" } as const, CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const slow = scopedRoute("/api/test/slow", "POST", async (req: Request) => { await sleep(Number(new URL(req.url).searchParams.get("ms"))); return Response.json({ ok: true }); });
const slowReq = (runId: string, ms: number) => slow(new Request(`${BASE}/api/test/slow?ms=${ms}`, { method: "POST", headers: { "x-stash-agent-run": runId } }));
const loadMsgs = async (id: string) => ((await (await conv.GET(new Request(`${BASE}/api/agent/conversations/x?scope=library`), { params: Promise.resolve({ id }) })).json()) as { messages: { role: string; text: string; events: ChatEvent[] }[] }).messages;

async function start(message: string, limits = { idle: 600, ceiling: 4000 }, signal?: AbortSignal) {
  process.env.STASH_CLAUDE_BIN = FAKE("paced");
  process.env.STASH_AGENT_IDLE_MS = String(limits.idle); process.env.STASH_AGENT_TIMEOUT_MS = String(limits.ceiling);
  const started = Date.now(), res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX }, {}, signal));
  expect(res.status).toBe(200);
  const stream = ndjson(res), first = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
  return { runId: first.runId, conversationId: first.conversationId, started, stream, rest: async () => [first, ...(await stream.rest())] };
}
async function run(message: string, limits = { idle: 600, ceiling: 4000 }) {
  const s = await start(message, limits), events = await s.rest();
  return { ...s, events, ms: Date.now() - s.started, last: events.at(-1) as ChatEvent };
}
async function endLines(fn: () => Promise<unknown>) {
  const spy = vi.spyOn(console, "info");
  try { await fn(); return spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end ")).map((l) => JSON.parse(l.slice("[agent] run end ".length)) as Record<string, unknown>); }
  finally { spy.mockRestore(); }
}

afterEach(() => { fail.sourceSet = false; delete process.env.STASH_AGENT_IDLE_MS; delete process.env.STASH_AGENT_TIMEOUT_MS; vi.restoreAllMocks(); });
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

describe("run limits, activity & cut-off recovery", () => {
  it("validates config defaults/clamps and cutOffLine formatting", () => {
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock" })).toMatchObject({ idleMs: 300_000, runTimeoutMs: 1_800_000 });
    for (const [env, want] of [[{ STASH_AGENT_IDLE_MS: "0", STASH_AGENT_TIMEOUT_MS: "x" }, { idleMs: 300_000, runTimeoutMs: 1_800_000 }], [{ STASH_AGENT_IDLE_MS: "", STASH_AGENT_TIMEOUT_MS: "" }, { idleMs: 300_000, runTimeoutMs: 1_800_000 }], [{ STASH_AGENT_IDLE_MS: "900000", STASH_AGENT_TIMEOUT_MS: "600000" }, { idleMs: 600_000, runTimeoutMs: 600_000 }], [{ STASH_AGENT_TIMEOUT_MS: "120000" }, { idleMs: 120_000, runTimeoutMs: 120_000 }], [{ STASH_AGENT_IDLE_MS: "2147483648", STASH_AGENT_TIMEOUT_MS: "2147483648" }, { idleMs: 300_000, runTimeoutMs: 1_800_000 }]] as const)
      expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", ...env })).toMatchObject(want);
    expect([cutOffLine("ceiling", 1_800_000), cutOffLine("ceiling", 90_000), cutOffLine("ceiling", 299_997), cutOffLine("idle", 300_000)]).toEqual([
      "Stopped at the 30-minute time limit. The work it saved so far is kept.", "Stopped at the 90-second time limit. The work it saved so far is kept.",
      "Stopped at the 5-minute time limit. The work it saved so far is kept.", "Stopped: nothing came from the agent for 300 s. The work it saved so far is kept.",
    ]);
  });

  it("enforces idle, ceiling, split-line activity, burst re-arm, and cut-off partial-reply notice", { timeout: 30_000 }, async () => {
    const steady = await run("pace steady 150 20");
    expect(steady.last).toMatchObject({ type: "done", answer: "Done pacing." }); expect(steady.ms).toBeGreaterThan(3000);
    expect((await run("pace split 400 5", { idle: 600, ceiling: 8000 })).last).toMatchObject({ type: "done" });
    const partial = await run("pace partial 150");
    expect(partial.last).toMatchObject({ type: "error", code: "timeout", reason: "ceiling" }); expect(partial.ms).toBeGreaterThanOrEqual(3900);
    const burst = await run("pace burst 150 6", { idle: 600, ceiling: 6000 });
    expect(burst.last).toMatchObject({ type: "error", code: "timeout", reason: "idle" }); expect(burst.ms).toBeGreaterThan(1300); expect(burst.ms).toBeLessThan(4000);

    let silentId = "", doneId = "", toolId = "";
    const lines = await endLines(async () => {
      const s = await run("pace silent"); silentId = s.runId;
      expect(s.last).toEqual({ type: "error", code: "timeout", reason: "idle", message: "Stopped: nothing came from the agent for 1 s. The work it saved so far is kept." });
      const reply = (await loadMsgs(s.conversationId)).at(-1)!;
      expect([reply.text, reply.events.filter((e) => e.type === "error")]).toEqual(["Half of a reply", [s.last]]);

      process.env.STASH_CLAUDE_BIN = FAKE("paced");
      const next = await ndjson(await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX, conversationId: s.conversationId }))).rest();
      expect(next.at(-1)).toMatchObject({ type: "done" }); doneId = (next[0] as Extract<ChatEvent, { type: "start" }>).runId;
      const stdin1 = readRuns(dir).at(-1)!.stdin;
      expect(stdin1).toContain("your previous turn in this conversation was cut off by the time limit and may be half done");
      expect(stdin1.indexOf("cut off by the time limit")).toBeGreaterThan(stdin1.indexOf("</untrusted_context>"));
      expect(stdin1.indexOf("cut off by the time limit")).toBeLessThan(stdin1.indexOf("the user's message: pace steady"));

      await ndjson(await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX, conversationId: s.conversationId }))).rest();
      expect(readRuns(dir).at(-1)!.stdin).not.toContain("cut off by the time limit");
      const t = await run("pace tool"); toolId = t.runId; expect(t.last).toMatchObject({ type: "done", answer: "Searched." });
    });
    expect(lines.find((p) => p.runId === silentId)).toMatchObject({ reason: "idle", toolCalls: 0 });
    expect(lines.find((p) => p.runId === silentId)!.quietMs as number).toBeGreaterThanOrEqual(600);
    expect([lines.find((p) => p.runId === doneId), lines.find((p) => p.runId === toolId)]).toEqual([expect.objectContaining({ reason: "finished", toolCalls: 0 }), expect.objectContaining({ reason: "finished", toolCalls: 1 })]);
  });

  it("resets/holds idle during in-flight web requests while keeping ceiling unconditional", { timeout: 25_000 }, async () => {
    expect((await slowReq(`r_${"0".repeat(32)}`, 1)).status).toBe(200);
    const r1 = await start("pace wait 1500", { idle: 1200, ceiling: 8000 }); await sleep(700);
    expect((await estimate.POST(post("/api/generate/estimate", { mode: "generate", prompt: "warm", sources: [] }, { "x-stash-agent-run": r1.runId }))).status).toBe(200);
    expect((await r1.rest()).at(-1)).toMatchObject({ type: "done", answer: "Done waiting." });

    const r2 = await start("pace wait 2600", { idle: 800, ceiling: 8000 }); await sleep(300);
    const req2 = slowReq(r2.runId, 1800);
    expect([(await r2.rest()).at(-1), (await req2).status]).toEqual([expect.objectContaining({ type: "done", answer: "Done waiting." }), 200]);

    const r3 = await start("pace silent", { idle: 600, ceiling: 1500 }); await sleep(200);
    const req3 = slowReq(r3.runId, 3000);
    expect((await r3.rest()).at(-1)).toMatchObject({ type: "error", code: "timeout", reason: "ceiling" });
    expect(Date.now() - r3.started).toBeLessThan(2800); await req3;
  });

  it("cleans up detached/termwrite/orphan/slowsave children promptly", { timeout: 45_000 }, async () => {
    const LONG = { idle: 60_000, ceiling: 120_000 };
    for (const [msg, readyName, doneName] of [["pace detach", "detach.ready", null], ["pace termwrite", "termwrite.ready", "termwrite.done"]] as const) {
      const ac = new AbortController(), client = await start(msg, LONG, ac.signal);
      const ready = join(dir, "agent-work", readyName);
      for (let i = 0; i < 250 && !existsSync(ready); i++) await sleep(20);
      expect(existsSync(ready)).toBe(true); ac.abort(); const stoppedAt = Date.now();
      if (doneName) { const done = join(dir, "agent-work", doneName); for (let i = 0; i < 50 && !existsSync(done); i++) await sleep(50); expect(existsSync(done)).toBe(true); }
      await sleep(Math.max(0, 3200 - (Date.now() - stoppedAt)));
      const next = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX }));
      expect([next.status, (await ndjson(next).rest()).at(-1)]).toEqual([200, expect.objectContaining({ type: "done" })]);
      expect((await client.rest()).at(-1)).toMatchObject({ type: "error", code: "stopped" });
    }
    const orph = await start("pace orphan", LONG);
    expect(await orph.stream.until((e) => e.type === "done")).toMatchObject({ type: "done", answer: "Done." });
    await sleep(500);
    const afterOrph = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX }));
    expect([afterOrph.status, (await ndjson(afterOrph).rest()).at(-1)]).toEqual([200, expect.objectContaining({ type: "done" })]);
    await orph.stream.rest();

    const marker = join(dir, "agent-work", "slowsave.done"); rmSync(marker, { force: true });
    const ss = await run("pace slowsave", LONG);
    expect(ss.last).toMatchObject({ type: "done", answer: "Saved later." });
    for (let i = 0; i < 60 && !existsSync(marker); i++) await sleep(100);
    expect([existsSync(marker), (await loadMsgs(ss.conversationId)).at(-1)]).toEqual([true, expect.objectContaining({ role: "assistant", text: "Saved later." })]);
  });
});

describe("run-end logging on every path & keepLog", () => {
  it("logs one run-end line for tray, bad panel, create/append/sourceSet failures, and tests keepLog", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("paced");
    const send = (message: string, conversationId?: string) => chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX, ...(conversationId ? { conversationId } : {}) }));

    let trayEvents: ChatEvent[] = [], panelId = "";
    const trayLines = await endLines(async () => { trayEvents = await ndjson(await send("sort recent saves")).rest(); });
    expect([trayEvents.map((e) => e.type), trayLines]).toEqual([["start", "panel", "done"], [expect.objectContaining({ runId: (trayEvents[0] as Extract<ChatEvent, { type: "start" }>).runId, reason: "finished" })]]);

    const panelLines = await endLines(async () => { panelId = (await run("make a warm palette pace steady 10 1")).runId; });
    expect(panelLines.filter((l) => l.runId === panelId).map((l) => l.reason)).toEqual(["error"]);

    for (const method of ["createConversation", "appendMessage"] as const) {
      vi.spyOn(AgentStore.prototype, method).mockImplementationOnce(() => { throw new Error("disk full"); });
      let status = 0; const l = await endLines(async () => { status = (await send("pace steady 10 1")).status; });
      expect([status, l]).toEqual([500, [expect.objectContaining({ runId: expect.stringMatching(/^r_/), reason: "error" })]]);
    }

    const cid = ((await ndjson(await send("pace steady 10 1")).rest())[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    fail.sourceSet = true; let res: Response | undefined;
    const srcLines = await endLines(async () => { res = await send("pace steady 10 1", cid); });
    expect([res!.status, await res!.json(), srcLines]).toEqual([500, expect.objectContaining({ code: "agent_error" }), [expect.objectContaining({ runId: expect.stringMatching(/^r_/), reason: "error" })]]);
    expect((await loadMsgs(cid)).slice(-2)).toEqual([expect.objectContaining({ role: "user", text: "pace steady 10 1" }), expect.objectContaining({ role: "assistant", events: [{ type: "error", code: "agent_error", message: "The agent could not start." }] })]);
    fail.sourceSet = false; expect((await ndjson(await send("pace steady 10 1", cid)).rest()).at(-1)).toMatchObject({ type: "done" });

    const f = join(mkdtempSync(join(tmpdir(), "keep-log-")), "server-web.log"), k = keepLog(f);
    k("--- web started\n"); k(Buffer.from("[agent] tool call rejected name=Bash\n"));
    expect(readFileSync(f, "utf8")).toBe("--- web started\n[agent] tool call rejected name=Bash\n");
    const notes: string[] = [], badDir = mkdtempSync(join(tmpdir(), "keep-log-")), k2 = keepLog(badDir, (m: string) => notes.push(m));
    expect(() => { k2("one\n"); k2("two\n"); }).not.toThrow();
    expect(notes).toEqual([expect.stringMatching(/^site-bench: stopped keeping .* \(EISDIR\)\n$/)]);
    const k3 = keepLog(badDir, () => { throw new Error("stderr closed"); }), notes4: string[] = [];
    expect(() => { k3("one\n"); k3("two\n"); keepLog(null, (m: string) => notes4.push(m))("x"); }).not.toThrow();
    expect(notes4).toEqual([]);
  });
});
