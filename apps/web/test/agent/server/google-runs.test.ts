// @vitest-environment node
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { checkSyncGrant, getIdentityStore, liveAgentRun, mintSyncGrant, readAuthSession, recheckSyncGrant, signInGoogle, startAgentRun, Store } from "@stash/data";
import { createRunCredential } from "@/agent-server/run-credential";
import { runnerAvailability } from "@/agent-server/models";
import { POST } from "@/app/api/agent/chat/route";
import { FAKE, ndjson } from "./helpers";

let dir: string, session: string;

beforeEach(() => {
  const parent = resolve("../../.tmp/credential-fixtures");
  mkdirSync(parent, { recursive: true });
  dir = mkdtempSync(join(parent, "google-"));
  mkdirSync(join(dir, "library"));
  writeFileSync(join(dir, "library/library.json"), '{"version":1,"generated":"fixture","boards":[],"items":[]}');
  for (const [k, v] of Object.entries({
    STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: "https://fixture.test", STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541",
    NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture",
    STASH_OWNER_EMAIL: "fixture@example.test", STASH_CLAUDE_BIN: FAKE("credential-probe"), STASH_DB: join(dir, "stash.db"),
    STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"), STASH_DATA_HOME: join(dir, "library"),
    STASH_AGENT_IDLE_MS: "800", STASH_AGENT_CANVAS_READ_MS: "50",
  })) vi.stubEnv(k, v);
  session = signInGoogle(getIdentityStore(), "fixture", "fixture@example.test", "fixture@example.test", null)!;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const chatReq = (body: Record<string, unknown>, signal?: AbortSignal) =>
  POST(new Request("https://fixture.test/api/agent/chat", {
    method: "POST",
    headers: { host: "fixture.test", origin: "https://fixture.test", "x-stash-workspace": "personal", "content-type": "application/json", cookie: "__Host-stash_session=" + session },
    body: JSON.stringify(body), signal,
  }));
const libChat = (conversationId?: string, signal?: AbortSignal) =>
  chatReq({ scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "Find references", conversationId }, signal);
const canvasChat = (message: string) =>
  chatReq({ scope: { type: "canvas", canvasId: "one" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message });
async function until(check: () => boolean) { for (let i = 0; i < 200; i++) { if (check()) return; await delay(20); } throw Error("timed out"); }
const credDir = () => join(dir, "agent-run-credentials");
const openRuns = () => (getIdentityStore().db.prepare("SELECT count(*) n FROM agent_runs WHERE ended_at IS NULL").get() as { n: number }).n;
async function opened() {
  // The file exists a moment before its words do.
  await until(() => existsSync(join(dir, "probe-ready")) && readFileSync(join(dir, "probe-ready"), "utf8").endsWith("}"));
  const files = readdirSync(credDir());
  expect(files).toHaveLength(1);
  const file = join(credDir(), files[0]!, "credential");
  const token = readFileSync(file, "utf8");
  const probe = JSON.parse(readFileSync(join(dir, "probe-ready"), "utf8"));
  expect(probe.private).toBe(true);
  return { file, token, resume: probe.resume as boolean, pid: probe.pid as number };
}
async function registerFixture() {
  vi.stubEnv("NEXT_RUNTIME", "nodejs"); vi.stubEnv("NEXT_PHASE", undefined);
  const { agentGlobals } = await import("@/agent-server/state");
  const key = Symbol.for("stash.agent.startup"), g = globalThis as Record<symbol, unknown>;
  delete g[key];
  const evs = ["exit", "SIGTERM", "SIGINT"] as const;
  const em = process as unknown as EventEmitter;
  const before = evs.map((e) => new Set(em.listeners(e)));
  await (await import("@/instrumentation")).register();
  const added = evs.map((event, i) => ({ event, listeners: em.listeners(event).filter((fn) => !before[i]!.has(fn)) }));
  return {
    exit: added[0]!.listeners[0]!, sigterm: added[1]!.listeners[0]!,
    cleanup() { for (const { event, listeners } of added) for (const fn of listeners) em.removeListener(event, fn as () => void); delete g[key]; delete agentGlobals().shuttingDown; },
  };
}

describe("Google-mode credentials, hooks & availability fencing", () => {
  it("uses private credential path on launch/resume, removes on success/failure/cancel, and cleans abandoned credentials on startup", async () => {
    const r1 = await libChat(); expect(r1.status).toBe(200);
    const t1 = r1.text(), first = await opened();
    expect(first.resume).toBe(false);
    writeFileSync(join(dir, "probe-finish"), "success");
    const s1 = await t1; expect(s1).not.toContain(first.token); expect(existsSync(first.file)).toBe(false);
    const cid = JSON.parse(s1.split("\n")[0]!).conversationId;
    unlinkSync(join(dir, "probe-ready")); unlinkSync(join(dir, "probe-finish"));

    const r2 = await libChat(cid); expect(r2.status).toBe(200);
    const t2 = r2.text(), resumed = await opened();
    expect(resumed.resume).toBe(true); expect(resumed.file).not.toBe(first.file);
    writeFileSync(join(dir, "probe-finish"), "failure");
    expect(await t2).not.toContain(resumed.token); expect(existsSync(resumed.file)).toBe(false);
    expect(openRuns()).toBe(0);

    unlinkSync(join(dir, "probe-ready")); unlinkSync(join(dir, "probe-finish"));
    const ctl = new AbortController(), rc = await libChat(undefined, ctl.signal);
    const tc = rc.text(), run = await opened();
    ctl.abort();
    expect(await tc).not.toContain(run.token); expect(existsSync(run.file)).toBe(false); expect(openRuns()).toBe(0);

    const id = getIdentityStore(), actor = readAuthSession(id, session)!;
    const { token } = startAgentRun(id, { runId: "r_" + "a".repeat(32), workspaceId: "personal", userId: actor.userId, sessionId: actor.id, canvasId: null, tools: ["list_boards"] }, 300_000);
    const file = createRunCredential(token, "r_" + "a".repeat(32));
    const unrelated = join(dir, "agent-work"); mkdirSync(unrelated, { recursive: true }); writeFileSync(join(unrelated, "fixture"), "preserved");
    const hook = await registerFixture();
    try { expect(existsSync(file)).toBe(false); expect(existsSync(join(unrelated, "fixture"))).toBe(true); expect(openRuns()).toBe(0); }
    finally { hook.cleanup(); }
  });

  it("exit and SIGTERM hooks SIGKILL detached CLI and end authority while preserving other SIGTERM listeners", async () => {
    for (const kind of ["exit", "sigterm"] as const) {
      if (existsSync(join(dir, "probe-ready"))) unlinkSync(join(dir, "probe-ready"));
      const hook = await registerFixture(), ctl = new AbortController(), next = () => {};
      if (kind === "sigterm") process.on("SIGTERM", next);
      const text = (await libChat(undefined, ctl.signal)).text();
      try {
        const run = await opened();
        process.kill(run.pid, 0);
        const kill = vi.spyOn(process, "kill"), exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
        try {
          if (kind === "exit") (hook.exit as (c: number) => void)(0);
          else (hook.sigterm as () => void)();
          expect(kill).toHaveBeenCalledWith(-run.pid, "SIGKILL");
          if (kind === "sigterm") expect(exit).not.toHaveBeenCalled();
        } finally { kill.mockRestore(); exit.mockRestore(); }
        if (kind === "sigterm") expect(process.listeners("SIGTERM")).toContain(next);
        await until(() => { try { process.kill(run.pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } });
        expect(existsSync(run.file)).toBe(false);
        expect(openRuns()).toBe(0);
      } finally { process.removeListener("SIGTERM", next); ctl.abort(); await text; hook.cleanup(); }
    }
  });

  it("fences unverified drivers in Google mode and allows them in open mode", () => {
    const home = join(dir, "fake-home");
    mkdirSync(join(home, ".codex"), { recursive: true }); writeFileSync(join(home, ".codex/auth.json"), "{}");
    mkdirSync(join(home, "Library/Keychains"), { recursive: true });
    vi.stubEnv("STASH_CODEX_BIN", FAKE("credential-probe")); vi.stubEnv("STASH_AGY_BIN", FAKE("credential-probe"));
    for (const r of ["codex-cli", "agy-cli"] as const) expect(runnerAvailability(r, undefined, home)).toEqual({ available: false, reason: "This CLI is not enabled for private run credentials." });
    vi.stubEnv("STASH_AUTH_MODE", "open");
    expect(runnerAvailability("codex-cli", undefined, home).available).toBe(true);
    if (process.platform === "darwin") expect(runnerAvailability("agy-cli", undefined, home).available).toBe(true);
    expect(runnerAvailability("claude-cli", undefined, home).available).toBe(true);
  });
});

describe("Google-mode run limits & authority deadline", () => {
  it("revokes sync grants immediately on idle timeout and cuts 30-min requests at 300s authority deadline", { timeout: 20_000 }, async () => {
    vi.stubEnv("STASH_CLAUDE_BIN", FAKE("paced"));
    const id = getIdentityStore(), sess = readAuthSession(id, session)!;
    const scope = { workspaceId: "personal", userId: sess.userId };
    new Store(scope, id.db).registerCanvas("one", "One");

    const r1 = await canvasChat("pace silent"); expect(r1.status).toBe(200);
    const s1 = ndjson(r1), start1 = (await s1.next()) as Extract<ChatEvent, { type: "start" }>;
    const run1 = liveAgentRun(id, start1.runId)!;
    expect(run1.deadlineAt - Date.now()).toBeLessThanOrEqual(300_000);
    const actor = { ...scope, runId: start1.runId, sessionId: sess.id, canvasId: "one", purpose: "run" as const, jobId: null };
    const grant = mintSyncGrant(id, actor, "google")!;
    const admitted = checkSyncGrant(id, grant.token, "google")!;
    expect(admitted).toMatchObject({ runId: start1.runId, purpose: "run" });
    expect((await s1.rest()).at(-1)).toMatchObject({ type: "error", code: "timeout", reason: "idle" });
    const now = Date.now();
    expect(now).toBeLessThan(run1.deadlineAt);
    expect(liveAgentRun(id, start1.runId, now)).toBeNull();
    expect(checkSyncGrant(id, grant.token, "google", true, now)).toBeNull();
    expect(recheckSyncGrant(id, admitted, "google", now)).toBe(false);
    expect(mintSyncGrant(id, actor, "google", now)).toBeNull();

    vi.stubEnv("STASH_AGENT_TIMEOUT_MS", "1800000"); vi.stubEnv("STASH_AGENT_IDLE_MS", "60000");
    const r2 = await canvasChat("pace partial 50"); expect(r2.status).toBe(200);
    const s2 = ndjson(r2), start2 = (await s2.next()) as Extract<ChatEvent, { type: "start" }>;
    const row = id.db.prepare("SELECT created_at, deadline_at FROM agent_runs WHERE id=?").get(start2.runId) as { created_at: number; deadline_at: number };
    expect(row.deadline_at - row.created_at).toBe(300_000);
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + 300_001);
    expect((await s2.rest()).at(-1)).toEqual({ type: "error", code: "timeout", reason: "ceiling", message: "Stopped at the 5-minute time limit. The work it saved so far is kept." });
  });
});
