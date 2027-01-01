// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionStore } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { MOTION_MODEL_REGISTRY, type MotionRunRequest } from "@stash/schema";
import { POST as call } from "@/app/api/motion/call/route";
import { GET as models } from "@/app/api/motion/models/route";
import { POST as startRoute } from "@/app/api/motion/runs/route";
import { DELETE as stopRoute, GET as statusRoute } from "@/app/api/motion/runs/[id]/route";
import { startMotionLoop } from "@/agent-server/motion/loop";
import { motionRunStatus, startMotionRun, type MotionReport } from "@/agent-server/motion/runner";
import { editProject, openProject, restoreProject } from "@/agent-server/motion/projects";
import { motionGlobals } from "@/agent-server/motion/state";
import { DEEPSEEK_CLEANUP_MS } from "@/agent-server/motion/surfaces";
import { agentGlobals, stopAgentRunsForExit } from "@/agent-server/state";
import { alive, BASE, post, sleep } from "../server/helpers";
import { clip, informed, motion, pageCount, plan, project, removeTemps, scope, send, spec, tempStores } from "./kit";

const CLI = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
let server: Server, apiBase: string;
tempStores("motion-run");
beforeEach(async () => {
  vi.stubEnv("STASH_CLAUDE_BIN", CLI); vi.stubEnv("STASH_DEEPSEEK_BIN", CLI); vi.stubEnv("USER", "tester");
  server = createServer(async (q, s) => {
    const chunks: Buffer[] = []; for await (const c of q) chunks.push(c as Buffer);
    const res = await call(new Request(`http://127.0.0.1:${(server.address() as AddressInfo).port}${q.url}`, { method: "POST", headers: q.headers as Record<string, string>, body: Buffer.concat(chunks) }));
    s.writeHead(res.status, { "content-type": "application/json" }); s.end(await res.text());
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const r of motionGlobals().runs.values()) { r.stop("stopped"); await r.settled; }
  server.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); removeTemps();
});
const req = (projectId: string, over: Partial<MotionRunRequest> = {}): MotionRunRequest => ({ projectId, model: "claude-opus-5-6", role: "maker", baseRevision: 0, selection: null, instruction: "", ...over });
const until = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { if (i > 500) throw new Error("waited too long"); await sleep(20); } };
const see = (runId: string) => motionRunStatus(scope(), runId)! as { run: NonNullable<ReturnType<typeof motionRunStatus>>["run"]; report: MotionReport };
const go = async (r: MotionRunRequest) => { const h = startMotionRun(scope(), r, { apiBase }); await h.settled; return see(h.runId); };
/** Marks a run as having been given everything, as soon as it exists. */
const inform = (runId: string) => { const m = motion(); for (const p of m.run(runId)!.pagesNeeded) m.gavePage(runId, p); m.gaveFrames(runId, [0]); };
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }), at = (id: string, method: string) => new Request(`${BASE}/api/motion/runs/${id}`, { method });
/** A Codex-style run that waits, with the pids of its CLI, the CLI's child, the guard, and the MCP server, which the guard puts in a group of its own. */
async function hanging(over: Record<string, unknown> = {}) {
  const p = project(), dir = plan("deepseek", { calls: [["motion_get_brief", { page: 1 }]], hang: true, ...over }), h = startMotionRun(scope(), req(p.id, { model: "deepseek-flash" }), { apiBase });
  await until(() => existsSync(join(dir, "pids.json")));
  const mcp = Number(readFileSync(join(dir, `pids-${h.runId}`), "utf8")), pids = [...(JSON.parse(readFileSync(join(dir, "pids.json"), "utf8")) as number[]), mcp];
  expect(pids.map(alive)).toEqual([true, true, true, true]);
  expect(() => process.kill(-mcp, 0)).not.toThrow();
  return { p, dir, h, pids, mcp };
}

describe("a change by a person while a run is at work", () => {
  it.each(["edit", "restore"] as const)("ends the run at once on %s, says why, and shows the run only while it lives", async (kind) => {
    const p = project(), r = informed(p.id); await send(r, "motion_submit_spec", { baseRevision: 0, spec: spec() }); motion().endRun(r.run.id, "done");
    const dir = plan("deepseek", { calls: [["motion_get_brief", { page: 1 }]], hang: true, tools: ["motion_get_brief", "motion_view_frames", "motion_patch_spec"] }), loop = startMotionLoop(scope(), { projectId: p.id, maker: "deepseek-flash", auditor: null, baseRevision: 1, selection: ["other"], instruction: "Make it blue" }, { apiBase });
    await until(() => existsSync(join(dir, "pids.json")));
    expect(openProject(scope(), p.id).run).toEqual({ id: loop.id, input: { baseRevision: 1, lineup: [{ model: "deepseek-flash", role: "maker" }], instruction: "Make it blue", selection: ["other"], fixRounds: 1 }, startedAt: loop.startedAt });
    if (kind === "edit") editProject(scope(), p.id, 1, { op: "color", parts: ["other"], prop: "color", value: "#0000ff" }); else restoreProject(scope(), p.id, 1);
    expect(see(loop.id).report.error).toEqual({ code: "stale", message: expect.stringContaining("The project was changed to revision 2 while this run worked from revision 1, so its result was not kept.") });
    expect(openProject(scope(), p.id)).toMatchObject({ revision: 2, run: null });
    await loop.settled; expect([see(loop.id).run.status, see(loop.id).report.pending]).toEqual(["failed", { database: false, processes: 0 }]);
  }, 20_000);
});

describe("motion runner", () => {
  it.skipIf(!resolveFfmpeg())("runs the CLI with the motion server only, and stores what it hands in after reading everything", async () => {
    const p = project(undefined, clip()), pages = Array.from({ length: pageCount(p) }, (_, i) => i + 1), hand = ["motion_submit_spec", { baseRevision: 0, spec: spec() }], dir = plan("claude", { calls: [hand, ...pages.map((page) => ["motion_get_brief", { page }]), ["motion_view_frames", { timesMs: [0, 500] }], hand] });
    const s = await go(req(p.id));
    expect([s.run.status, s.report.error, s.report.stored, s.report.lastRefused, s.report.exit]).toEqual(["done", null, { revision: 1, audit: false, answers: false }, null, { code: 0, signal: null }]);
    expect(s.report.calls.map((c) => [c.tool, c.ok])).toEqual([["motion_submit_spec", false], ...pages.map(() => ["motion_get_brief", true]), ["motion_view_frames", true], ["motion_submit_spec", true]]);
    expect(s.report.calls[0]!.problem).toContain("Not stored: this run has not read");
    expect(s.run).toMatchObject({ writes: 1, calls: pages.length + 3, pagesRead: pages, framesSeen: [[0, 500]] });
    expect([s.report.callsTotal, s.report.callsOmitted, s.report.pending]).toEqual([pages.length + 3, 0, { database: false, processes: 0 }]);
    expect(motion().version(p.id, 1)!.origin).toMatchObject({ runId: s.run.id, model: "claude-opus-5-6", tool: "motion_submit_spec" });
    expect(existsSync(join(dirname(process.env.STASH_DB!), "agent-run-credentials", s.run.id))).toBe(false);
    expect(readFileSync(join(dir, "results.json"), "utf8")).toContain("Stored as revision 1");
  });
  it("fails a run that hands in nothing, one that did not read, and one that reports another tool", async () => {
    const p = project(); plan("claude", { calls: [] });
    expect(await go(req(p.id))).toMatchObject({ run: { status: "failed" }, report: { stored: null, error: { code: "nothing_stored" } } });
    plan("claude", { calls: [["motion_get_brief", { page: 1 }], ["motion_submit_spec", { baseRevision: 0, spec: spec() }]] });
    const claudePages = pageCount(p), claudeWant = claudePages === 2 ? "brief page 2" : `pages 2 to ${claudePages}`;
    expect(await go(req(p.id))).toMatchObject({ run: { status: "failed", writes: 0 }, report: { stored: null, error: { code: "nothing_stored" }, lastRefused: { tool: "motion_submit_spec", problem: expect.stringContaining(claudeWant) } } });
    // Keep a genuine multi-page refusal test using a larger brief so `pages 2 to N` is exercised.
    const big = project(Array.from({ length: 4 }, (_, i) => `section ${i} ${"x".repeat(12_000)}`));
    plan("claude", { calls: [["motion_get_brief", { page: 1 }], ["motion_submit_spec", { baseRevision: 0, spec: spec() }]] });
    expect(await go(req(big.id))).toMatchObject({ run: { status: "failed", writes: 0 }, report: { stored: null, error: { code: "nothing_stored" }, lastRefused: { tool: "motion_submit_spec", problem: expect.stringContaining(`pages 2 to ${pageCount(big)}`) } } });
    expect(motion().project(p.id)!.revision).toBe(0);
    plan("claude", { calls: [], extraTools: ["Bash"] });
    expect((await go(req(p.id))).report.error!.code).toBe("tool_violation");
  });
  it("keeps what was stored apart from how the CLI ended", async () => {
    const p = project(), stored = { baseRevision: 0, spec: spec() }, dir = plan("claude", { calls: [], delayMs: 300, exit: 0 });
    // Stored, then a refused hand-in, then a clean end that exits badly.
    plan("claude", { delayMs: 500, calls: [["motion_submit_spec", stored], ["motion_submit_spec", stored]], exit: 3 });
    const a = startMotionRun(scope(), req(p.id), { apiBase }); inform(a.runId); await a.settled;
    expect(see(a.runId)).toMatchObject({ run: { status: "done" }, report: { stored: { revision: 1 }, exit: { code: 3 }, error: { code: "agent_error", message: expect.stringContaining("exit 3") }, lastRefused: { tool: "motion_submit_spec" } } });
    // Stored, then gone without a last message.
    plan("claude", { delayMs: 500, calls: [["motion_submit_spec", { ...stored, baseRevision: 1 }]], cutOff: true });
    const c = startMotionRun(scope(), req(p.id, { baseRevision: 1 }), { apiBase }); inform(c.runId); await c.settled;
    expect(see(c.runId)).toMatchObject({ run: { status: "done" }, report: { stored: { revision: 2 }, lastRefused: null, exit: { code: 0 }, error: { code: "agent_error", message: expect.stringContaining("before it finished") } } });
    // Stored, then stopped. Claude starts the MCP server in its own group.
    plan("claude", { delayMs: 500, calls: [["motion_submit_spec", { ...stored, baseRevision: 2 }]], hang: true });
    const b = startMotionRun(scope(), req(p.id, { baseRevision: 2 }), { apiBase }); inform(b.runId);
    await until(() => existsSync(join(dir, "pids.json")));
    const pids = JSON.parse(readFileSync(join(dir, "pids.json"), "utf8")) as number[]; expect(pids.map(alive)).toEqual([true, true, true]);
    const res = await stopRoute(at(b.runId, "DELETE"), ctx(b.runId));
    expect(pids.map(alive)).toEqual([false, false, false]);
    expect([res.status, await res.json()]).toMatchObject([200, { run: { status: "stopped" }, report: { stored: { revision: 3 }, error: { code: "stopped" } } }]);
  }, 20_000);
  it("stops every process group before DELETE answers, and accepts nothing afterwards", async () => {
    const { p, dir, h, pids } = await hanging(), credential = join(dirname(process.env.STASH_DB!), "agent-run-credentials", h.runId, "credential"), token = readFileSync(credential, "utf8");
    inform(h.runId);
    const res = await stopRoute(at(h.runId, "DELETE"), ctx(h.runId));
    expect(pids.map(alive)).toEqual([false, false, false, false]);
    expect([res.status, await res.json()]).toMatchObject([200, { run: { status: "stopped" }, report: { settledAt: expect.any(Number), pending: { processes: 0 } } }]);
    expect(readdirSync(dir).filter((f) => f.startsWith("pids-"))).toEqual([]);
    expect(await send({ run: { id: h.runId }, token }, "motion_submit_spec", { baseRevision: 0, spec: spec() })).toMatchObject({ status: 409, code: "stopped" });
    expect(motion().project(p.id)!.revision).toBe(0);
  });
  it("sends KILL to processes that ignore TERM, and says so while they live", async () => {
    const { h, pids } = await hanging({ stubborn: true }), r = motionGlobals().runs.get(h.runId)!;
    r.stop("stopped"); await sleep(300);
    expect([r.report.status, r.report.settledAt, alive(pids[0]!)]).toEqual(["stopped", null, true]);
    await h.settled;
    expect(pids.map(alive)).toEqual([false, false, false, false]);
  }, 20_000);
  it("does not call a run closed until the database has it closed", async () => {
    const p = project(), real = MotionStore.prototype.endRun; plan("claude", { calls: [] });
    let broken = true;
    const end = vi.spyOn(MotionStore.prototype, "endRun").mockImplementation(function (this: MotionStore, ...a) { if (broken) throw new Error("database is locked"); return real.apply(this, a); });
    const h = startMotionRun(scope(), req(p.id), { apiBase }), report = motionGlobals().runs.get(h.runId)!.report;
    await until(() => end.mock.calls.length >= 3);
    expect([report.status, report.settledAt, report.pending.database, motion().run(h.runId)!.status]).toEqual(["running", null, true, "running"]);
    broken = false; await h.settled;
    expect([report.status, report.pending.database, motion().run(h.runId)!.status]).toEqual(["failed", false, "failed"]);
  });
  it("stops with the server, and refuses new runs then", async () => {
    const a = await hanging();
    try {
      stopAgentRunsForExit();
      expect(motion().run(a.h.runId)!.status).toBe("stopped");
      expect((await startRoute(post("/api/motion/runs", { projectId: a.p.id, model: "claude-opus-5-6", baseRevision: 0 }))).status).toBe(503);
      await a.h.settled; expect(a.pids.map(alive)).toEqual([false, false, false, false]);
    } finally { agentGlobals().shuttingDown = false; }
  });
  it("sends KILL at once when the server's process ends", async () => {
    const b = await hanging({ stubborn: true });
    motionGlobals().runs.get(b.h.runId)!.exit();
    await until(() => !b.pids.some(alive)); await b.h.settled;
    expect(see(b.h.runId).report).toMatchObject({ stored: null, exit: { signal: "SIGKILL" } });
  }, 20_000);
  it("ends a run at its deadline, and leaves none open when its folder cannot be used", async () => {
    const p = project(); plan("claude", { calls: [], hang: true });
    const h = startMotionRun(scope(), req(p.id), { apiBase, deadlineMs: 1500 }); await h.settled;
    expect(see(h.runId)).toMatchObject({ run: { status: "expired" }, report: { error: { code: "deadline" } } });
    const s = scope(), start = vi.spyOn(MotionStore.prototype, "startRun"); vi.stubEnv("STASH_DATA_HOME", dirname(process.env.STASH_DB!));
    expect(() => startMotionRun(s, req(p.id), { apiBase })).toThrow();
    expect(start).not.toHaveBeenCalled();
  });
});

const GOOGLE = { STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: "https://fixture.test", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture", STASH_OWNER_EMAIL: "fixture@example.test", STASH_WEB_PORT: "5550", STASH_SYNC_URL: "ws://127.0.0.1:5551", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5551" };
describe("a private server", () => {
  it("runs no provider and answers none of the motion routes", async () => {
    const p = project(), s = scope(), r = informed(p.id); for (const [k, v] of Object.entries(GOOGLE)) vi.stubEnv(k, v);
    expect(MOTION_MODEL_REGISTRY.map((m) => m.runner).sort()).toEqual(["agy-cli", "claude-cli", "codex-cli", "deepseek-cli"]);
    for (const m of MOTION_MODEL_REGISTRY) expect(() => startMotionRun(s, req(p.id, { model: m.id }), { apiBase })).toThrow(/private server/);
    const answers = [
      await models(new Request(`${BASE}/api/motion/models`)), await startRoute(post("/api/motion/runs", req(p.id))), await statusRoute(at(r.run.id, "GET"), ctx(r.run.id)), await stopRoute(at(r.run.id, "DELETE"), ctx(r.run.id)),
      await call(post("/api/motion/call", { tool: "motion_get_brief", input: { page: 1 } }, { "x-stash-motion-run": r.run.id, "x-stash-motion-credential": r.token })),
    ];
    expect(answers.map((a) => a.status).filter((n) => n < 400 || n >= 500)).toEqual([]);
    for (const k of Object.keys(GOOGLE)) vi.stubEnv(k, k === "STASH_AUTH_MODE" ? "open" : undefined);
    expect(motion().run(r.run.id)).toMatchObject({ status: "running", calls: 0 });
  });
});

describe("DeepSeek", () => {
  it("is never an auditor, in the route and in the runner", async () => {
    const p = project(); await send(informed(p.id), "motion_submit_spec", { baseRevision: 0, spec: spec() });
    const body = { projectId: p.id, model: "deepseek-flash", role: "auditor", baseRevision: 1 };
    expect((await startRoute(post("/api/motion/runs", body))).status).toBe(400);
    expect(() => startMotionRun(scope(), req(p.id, { model: "deepseek-flash", role: "auditor", baseRevision: 1 }), { apiBase })).toThrow(/cannot be an auditor/);
  });
  it("shows why it is not available", async () => {
    vi.stubEnv("STASH_DEEPSEEK_BIN", "");
    const list = ((await (await models(new Request(`${BASE}/api/motion/models`))).json()) as { models: { id: string; available: boolean; reason: string | null }[] }).models;
    expect(list.find((m) => m.id === "deepseek-flash")).toMatchObject({ available: false, reason: expect.stringContaining("STASH_DEEPSEEK_BIN") });
    expect(() => startMotionRun(scope(), req(project().id, { model: "deepseek-flash" }), { apiBase })).toThrow(/not set up/);
  });
  it("gives every wrapper job only the time that is left, without a login or a service tier, and names its refusals", async () => {
    const p = project(), dir = plan("deepseek", { exit: 2, debugDelayMs: 1200 }), flash = req(p.id, { model: "deepseek-flash" }), s = await go(flash);
    expect(s.report.error!.code).toBe("refused");
    expect(s.run.deadlineAt - s.run.createdAt).toBe(20 * 60_000 - DEEPSEEK_CLEANUP_MS);
    // Two delayed preparation steps: what they took is gone from the allowance.
    const spent = s.report.launchedAt! - s.report.startedAt; expect(spent).toBeGreaterThan(2400);
    const [a, b, c, ...more] = readFileSync(join(dir, "limits.txt"), "utf8").trim().split("\n").map(Number) as [number, number, number];
    expect(more).toEqual([]); expect([a <= 1180, a > b, b > c, Math.abs(1180 - spent / 1000 - c) < 2]).toEqual([true, true, true, true]);
    const home = join(dir, "codex-home"), toml = readFileSync(join(home, "config.toml"), "utf8"), catalog = JSON.parse(readFileSync(join(home, "catalog.json"), "utf8")) as { models: Record<string, unknown>[] };
    expect(toml).toContain("mcp_servers.stash_motion"); expect(toml).not.toContain("service_tier"); expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(catalog.models).toHaveLength(1); expect(catalog.models[0]).toMatchObject({ slug: "deepseek-flash", input_modalities: ["text", "image"], use_responses_lite: false });
    plan("deepseek", { exit: 124 });
    expect(await go(flash)).toMatchObject({ run: { status: "expired" }, report: { error: { code: "time_limit" } } });
  });
  it("shows a bad exit after the last message, and keeps no files of the run", async () => {
    const p = project(), flash = req(p.id, { model: "deepseek-flash" }), item = { id: "a", type: "mcp_tool_call", server: "stash_motion", tool: "motion_submit_spec", arguments: { spec: "\u00e9".repeat(300_000) } };
    const events = [{ type: "thread.started", thread_id: "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b" }, { type: "item.started", item }, { type: "item.completed", item: { ...item, status: "failed", error: { message: "no" } } }, { type: "turn.completed" }], dir = plan("deepseek", { exit: 0, events });
    expect((await go(flash)).report).toMatchObject({ error: { code: "nothing_stored" }, calls: [{ tool: "motion_submit_spec", ok: false, problem: "no" }], lastRefused: { problem: "no" } });
    for (const [exit, code] of [[124, "time_limit"], [2, "refused"]] as const) { plan("deepseek", { exit, events }); expect((await go(flash)).report).toMatchObject({ exit: { code: exit }, error: { code }, calls: [{ ok: false }] }); }
    expect(readdirSync(join(dir, "codex-home")).filter((n) => /^(out|rules)-/.test(n))).toEqual([]);
  });
  it("shares one preparation, which ends with the last run that waits for it", async () => {
    const p = project(), dir = plan("deepseek", { debugDelayMs: 40_000 }), file = join(dir, "setup-pids.txt"), flash = req(p.id, { model: "deepseek-flash" });
    const a = startMotionRun(scope(), flash, { apiBase }), b = startMotionRun(scope(), flash, { apiBase });
    await until(() => existsSync(file));
    const pids = readFileSync(file, "utf8").trim().split("\n").map(Number);
    expect(pids).toHaveLength(1);
    await stopRoute(at(a.runId, "DELETE"), ctx(a.runId)); expect(alive(pids[0]!)).toBe(true);
    await stopRoute(at(b.runId, "DELETE"), ctx(b.runId)); expect(alive(pids[0]!)).toBe(false);
    plan("deepseek", { exit: 2 }); expect((await go(flash)).report.error!.code).toBe("refused");
  });
  it("stops a preparation whose answer grows past its limit", async () => {
    const p = project(), dir = plan("deepseek", { flood: true }), s = await go(req(p.id, { model: "deepseek-flash" }));
    expect(s.report.error!.code).toBe("spawn_failed"); expect(s.report.settledAt! - s.report.startedAt).toBeLessThan(10_000);
    expect(readdirSync(join(dir, "codex-home")).filter((n) => n.startsWith("out-"))).toEqual([]);
  });
});
