// @vitest-environment node
/**
 * Run activity and run-end cleanup (fixback D items 8, 9, 11c). The idle limit counts the run's activity: CLI output,
 * pushed events, and web requests that carry the run's id (scopedRoute), which hold it while they are in flight. The
 * ceiling stays unconditional. After the run ends the scope is freed quickly, even when a child holds the CLI's pipes.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("run-activity");
const chat = await import("@/app/api/agent/chat/route");
const estimate = await import("@/app/api/generate/estimate/route");
const { scopedRoute } = await import("@/lib/auth/route-boundary");
const { settleJobs } = await import("@/agent-server/state");

const LIB = { type: "library" } as const;
const CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A test route through the same hook every run-bearing request passes. */
const slow = scopedRoute("/api/test/slow", "POST", async (req: Request) => {
  await sleep(Number(new URL(req.url).searchParams.get("ms")));
  return Response.json({ ok: true });
});
const slowReq = (runId: string, ms: number) => slow(new Request(`http://127.0.0.1:5351/api/test/slow?ms=${ms}`, { method: "POST", headers: { "x-stash-agent-run": runId } }));

async function start(message: string, limits: { idle: number; ceiling: number }) {
  process.env.STASH_CLAUDE_BIN = FAKE("paced");
  process.env.STASH_AGENT_IDLE_MS = String(limits.idle);
  process.env.STASH_AGENT_TIMEOUT_MS = String(limits.ceiling);
  const started = Date.now();
  const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX }));
  expect(res.status).toBe(200);
  const stream = ndjson(res);
  const first = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
  expect(first.type).toBe("start");
  return { runId: first.runId, started, rest: async () => [first, ...(await stream.rest())] };
}
const endLines = (spy: { mock: { calls: unknown[][] } }, runId: string) =>
  spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end ") && l.includes(runId)).map((l) => JSON.parse(l.slice("[agent] run end ".length)) as Record<string, unknown>);

afterEach(() => {
  delete process.env.STASH_AGENT_IDLE_MS;
  delete process.env.STASH_AGENT_TIMEOUT_MS;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the idle limit counts the run's web requests (item 8)", () => {
  it("an estimate request of the run resets the idle clock: a CLI quiet for longer than the idle limit is not cut", async () => {
    // Neon's replay, scaled for timing slack: idle 1200, the estimate at 700, the CLI answers at about 1500.
    const run = await start("pace wait 1500", { idle: 1200, ceiling: 8000 });
    await sleep(700);
    const res = await estimate.POST(new Request("http://127.0.0.1:5351/api/generate/estimate", {
      method: "POST",
      headers: { "content-type": "application/json", "x-stash-agent-run": run.runId },
      body: JSON.stringify({ mode: "generate", prompt: "a warm palette", sources: [] }),
    }));
    expect(res.status).toBe(200);
    const events = await run.rest();
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Done waiting." });
  });

  it("a request longer than the idle limit holds the run while in flight; the run then ends normally", async () => {
    const run = await start("pace wait 2600", { idle: 800, ceiling: 8000 });
    await sleep(300);
    const req = slowReq(run.runId, 1800);
    const events = await run.rest();
    expect((await req).status).toBe(200);
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Done waiting." });
  });

  it("the ceiling still cuts a run with a request in flight", async () => {
    const run = await start("pace silent", { idle: 600, ceiling: 1500 });
    await sleep(200);
    const req = slowReq(run.runId, 3000);
    const events = await run.rest();
    const ms = Date.now() - run.started;
    expect(events.at(-1)).toMatchObject({ type: "error", code: "timeout", reason: "ceiling" });
    expect(ms).toBeLessThan(2800);
    await req;
  });

  it("a request for a run that is not live changes nothing", async () => {
    const res = await slowReq(`r_${"0".repeat(32)}`, 1);
    expect(res.status).toBe(200);
  });
});

describe("idle re-arm and the run-end line (item 11c)", () => {
  it("a run that goes quiet after steady output is cut as idle, not left to the ceiling", async () => {
    const run = await start("pace burst 150 6", { idle: 600, ceiling: 6000 });
    const events = await run.rest();
    const ms = Date.now() - run.started;
    expect(events.at(-1)).toMatchObject({ type: "error", code: "timeout", reason: "idle" });
    expect(ms).toBeGreaterThan(1300);
    expect(ms).toBeLessThan(4000);
  }, 10_000);

  it("the run-end line counts the run's tool calls", async () => {
    const spy = vi.spyOn(console, "info");
    const run = await start("pace tool", { idle: 600, ceiling: 4000 });
    const events = await run.rest();
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Searched." });
    expect(endLines(spy, run.runId)).toEqual([expect.objectContaining({ runId: run.runId, reason: "finished", toolCalls: 1 })]);
  });
});

describe("run-end cleanup (item 9)", () => {
  it("Stop with a child in its own group holding stdout: a send 3.2 s later is admitted", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("paced");
    process.env.STASH_AGENT_IDLE_MS = "60000";
    process.env.STASH_AGENT_TIMEOUT_MS = "120000";
    const ac = new AbortController();
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace detach", context: CTX }, {}, ac.signal));
    expect(res.status).toBe(200);
    // The partial reply is no signal: the runner holds text that comes before a tool call (fix batch 3).
    const ready = join(dir, "agent-work", "detach.ready");
    const readyBy = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < readyBy) await sleep(20);
    expect(existsSync(ready)).toBe(true);
    ac.abort();
    await sleep(3200);
    const next = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX }));
    expect(next.status).toBe(200);
    expect((await ndjson(next).rest()).at(-1)).toMatchObject({ type: "done" });
  }, 20_000);

  it("Stop while a child of the CLI's group needs 1 s after SIGTERM to finish a write: the write lands, a send 3.2 s later is admitted", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("paced");
    process.env.STASH_AGENT_IDLE_MS = "60000";
    process.env.STASH_AGENT_TIMEOUT_MS = "120000";
    const ready = join(dir, "agent-work", "termwrite.ready");
    const done = join(dir, "agent-work", "termwrite.done");
    const ac = new AbortController();
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace termwrite", context: CTX }, {}, ac.signal));
    expect(res.status).toBe(200);
    // termwrite.ready is the signal; the partial reply is held (fix batch 3).
    const readyBy = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < readyBy) await sleep(20);
    expect(existsSync(ready)).toBe(true);
    ac.abort();
    const stoppedAt = Date.now();
    while (!existsSync(done) && Date.now() - stoppedAt < 2500) await sleep(50);
    expect(existsSync(done)).toBe(true);
    await sleep(Math.max(0, 3200 - (Date.now() - stoppedAt)));
    const next = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX }));
    expect(next.status).toBe(200);
    expect((await ndjson(next).rest()).at(-1)).toMatchObject({ type: "done" });
  }, 20_000);

  it("pace orphan: the next turn 500 ms after done is admitted", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("paced");
    process.env.STASH_AGENT_IDLE_MS = "60000";
    process.env.STASH_AGENT_TIMEOUT_MS = "120000";
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace orphan", context: CTX }));
    const stream = ndjson(res);
    let e: ChatEvent | null;
    while ((e = await stream.next()) && e.type !== "done");
    expect(e).toMatchObject({ type: "done", answer: "Done." });
    // The dock sends as soon as it sees done; it does not wait for the stream to close.
    await sleep(500);
    const next = await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX }));
    expect(next.status).toBe(200);
    expect((await ndjson(next).rest()).at(-1)).toMatchObject({ type: "done" });
    await stream.rest();
  }, 20_000);

  it("a CLI that takes 3.8 s to save after its answer still finishes saving, and the answer is stored", async () => {
    const marker = join(dir, "agent-work", "slowsave.done");
    rmSync(marker, { force: true });
    const run = await start("pace slowsave", { idle: 60_000, ceiling: 120_000 });
    const events = await run.rest();
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Saved later." });
    const until = Date.now() + 6000;
    while (!existsSync(marker) && Date.now() < until) await sleep(100);
    expect(existsSync(marker)).toBe(true);
    const conv = await import("@/app/api/agent/conversations/[id]/route");
    const id = (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    const body = (await (await conv.GET(new Request("http://127.0.0.1:5351/api/agent/conversations/x?scope=library"), { params: Promise.resolve({ id }) })).json()) as { messages: { role: string; text: string }[] };
    expect(body.messages.at(-1)).toMatchObject({ role: "assistant", text: "Saved later." });
  }, 20_000);
});
