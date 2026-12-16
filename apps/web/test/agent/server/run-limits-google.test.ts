// @vitest-environment node
/**
 * Run limits in Google mode (E1): the run authority (agent_runs.deadline_at) is the ceiling, and a run that ends
 * earlier, here at the idle limit, ends its sync grants at that moment, well before deadline_at.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { checkSyncGrant, getIdentityStore, liveAgentRun, mintSyncGrant, readAuthSession, recheckSyncGrant, signInGoogle, Store } from "@stash/data";
import { POST } from "@/app/api/agent/chat/route";
import { FAKE, ndjson } from "./helpers";

let dir: string, cookie: string;
beforeEach(() => {
  const parent = resolve("../../.tmp/credential-fixtures");
  mkdirSync(parent, { recursive: true });
  dir = mkdtempSync(join(parent, "limits-"));
  mkdirSync(join(dir, "library"));
  writeFileSync(join(dir, "library/library.json"), '{"version":1,"generated":"fixture","boards":[],"items":[]}');
  for (const [key, value] of Object.entries({
    STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: "https://fixture.test", STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541",
    NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture",
    STASH_OWNER_EMAIL: "fixture@example.test", STASH_CLAUDE_BIN: FAKE("paced"), STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"),
    STASH_STORE_MEDIA: join(dir, "store"), STASH_DATA_HOME: join(dir, "library"), STASH_AGENT_IDLE_MS: "800", STASH_AGENT_CANVAS_READ_MS: "50",
  })) vi.stubEnv(key, value);
  cookie = signInGoogle(getIdentityStore(), "fixture", "fixture@example.test", "fixture@example.test", null)!;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // The fixture folder holds this run's SQLite files (fixback D item 6).
  rmSync(dir, { recursive: true, force: true });
});

const startRun = (message: string) =>
  POST(new Request("https://fixture.test/api/agent/chat", {
    method: "POST",
    headers: { host: "fixture.test", origin: "https://fixture.test", "x-stash-workspace": "personal", "content-type": "application/json", cookie: "__Host-stash_session=" + cookie },
    body: JSON.stringify({ scope: { type: "canvas", canvasId: "one" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message }),
  }));

it("a run stopped at the idle limit loses its sync grant at once, before its deadline", async () => {
  const identity = getIdentityStore();
  const session = readAuthSession(identity, cookie)!;
  const scope = { workspaceId: "personal", userId: session.userId };
  new Store(scope, identity.db).registerCanvas("one", "One");
  const res = await POST(new Request("https://fixture.test/api/agent/chat", {
    method: "POST",
    headers: { host: "fixture.test", origin: "https://fixture.test", "x-stash-workspace": "personal", "content-type": "application/json", cookie: "__Host-stash_session=" + cookie },
    body: JSON.stringify({ scope: { type: "canvas", canvasId: "one" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "pace silent" }),
  }));
  expect(res.status).toBe(200);
  const stream = ndjson(res);
  const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
  expect(start.type).toBe("start");
  const run = liveAgentRun(identity, start.runId)!;
  // Google mode keeps the 300 000 ms run authority (fixback D item 1): no 30-minute bearer.
  expect(run.deadlineAt - Date.now()).toBeLessThanOrEqual(300_000);
  const actor = { ...scope, runId: start.runId, sessionId: session.id, canvasId: "one", purpose: "run" as const, jobId: null };
  const grant = mintSyncGrant(identity, actor, "google")!;
  const admitted = checkSyncGrant(identity, grant.token, "google")!;
  expect(admitted).toMatchObject({ runId: start.runId, purpose: "run" });

  const events = await stream.rest();
  expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: "error", code: "timeout", reason: "idle" });
  const now = Date.now();
  expect(now).toBeLessThan(run.deadlineAt);
  expect(liveAgentRun(identity, start.runId, now)).toBeNull();
  expect(checkSyncGrant(identity, grant.token, "google", true, now)).toBeNull();
  expect(recheckSyncGrant(identity, admitted, "google", now)).toBe(false);
  expect(mintSyncGrant(identity, actor, "google", now)).toBeNull();
});

it("a Google-mode run asked for a 30-minute ceiling is cut at 300 000 ms with reason ceiling, by the authority poll", async () => {
  vi.stubEnv("STASH_AGENT_TIMEOUT_MS", "1800000");
  vi.stubEnv("STASH_AGENT_IDLE_MS", "60000");
  const identity = getIdentityStore();
  const session = readAuthSession(identity, cookie)!;
  new Store({ workspaceId: "personal", userId: session.userId }, identity.db).registerCanvas("one", "One");
  const res = await startRun("pace partial 50");
  expect(res.status).toBe(200);
  const stream = ndjson(res);
  const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
  const row = identity.db.prepare("SELECT created_at, deadline_at FROM agent_runs WHERE id=?").get(start.runId) as { created_at: number; deadline_at: number };
  expect(row.deadline_at - row.created_at).toBe(300_000);
  // Timers stay real: only the clock jumps past the deadline, so the 200 ms authority poll (checkAuthority) sees it.
  const real = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => real() + 300_001);
  const events = await stream.rest();
  expect(events.at(-1)).toEqual({ type: "error", code: "timeout", reason: "ceiling", message: "Stopped at the 5-minute time limit. The work it saved so far is kept." });
}, 20_000);
