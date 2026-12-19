// @vitest-environment node
/**
 * Run limits (E1): an idle limit (nothing from the CLI for STASH_AGENT_IDLE_MS) and a hard ceiling
 * (STASH_AGENT_TIMEOUT_MS). Fake `claude` scripts pace their output (fake-claude/paced.mjs); the limits are scaled
 * down so the runs take seconds. The real defaults are checked through the config.
 */
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("run-limits");
const chat = await import("@/app/api/agent/chat/route");
const { agentServerConfig } = await import("@/agent-server/config");
const { settleJobs } = await import("@/agent-server/state");

const LIB = { type: "library" } as const;
const CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;

async function run(message: string, limits: { idle: number; ceiling: number }) {
  process.env.STASH_CLAUDE_BIN = FAKE("paced");
  process.env.STASH_AGENT_IDLE_MS = String(limits.idle);
  process.env.STASH_AGENT_TIMEOUT_MS = String(limits.ceiling);
  const started = Date.now();
  const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX }));
  expect(res.status).toBe(200);
  const events = await ndjson(res).rest();
  return { events, ms: Date.now() - started, last: events.at(-1) as ChatEvent };
}

afterEach(() => {
  delete process.env.STASH_AGENT_IDLE_MS;
  delete process.env.STASH_AGENT_TIMEOUT_MS;
});

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("run limit settings", () => {
  it("defaults: idle 5 minutes, ceiling 30 minutes", () => {
    const c = agentServerConfig({ STASH_GEN_PROVIDER: "mock" });
    expect(c.idleMs).toBe(300_000);
    expect(c.runTimeoutMs).toBe(1_800_000);
  });

  it("blank, zero or invalid values fall back; the idle limit is never above the ceiling", () => {
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_AGENT_IDLE_MS: "0", STASH_AGENT_TIMEOUT_MS: "x" })).toMatchObject({ idleMs: 300_000, runTimeoutMs: 1_800_000 });
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_AGENT_IDLE_MS: "", STASH_AGENT_TIMEOUT_MS: "" })).toMatchObject({ idleMs: 300_000, runTimeoutMs: 1_800_000 });
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_AGENT_IDLE_MS: "900000", STASH_AGENT_TIMEOUT_MS: "600000" })).toMatchObject({ idleMs: 600_000, runTimeoutMs: 600_000 });
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_AGENT_TIMEOUT_MS: "120000" })).toMatchObject({ idleMs: 120_000, runTimeoutMs: 120_000 });
    // Past the longest Node timer a delay fires at once: such a value falls back too.
    expect(agentServerConfig({ STASH_GEN_PROVIDER: "mock", STASH_AGENT_IDLE_MS: "2147483648", STASH_AGENT_TIMEOUT_MS: "2147483648" })).toMatchObject({ idleMs: 300_000, runTimeoutMs: 1_800_000 });
  });
});

describe("run limits (scaled: idle 600 ms, ceiling 4 s)", () => {
  it("a run with an event every 150 ms for 3 s (longer than five idle limits) finishes", async () => {
    const { last, ms } = await run("pace steady 150 20", { idle: 600, ceiling: 4000 });
    expect(last).toMatchObject({ type: "done", answer: "Done pacing." });
    expect(ms).toBeGreaterThan(3000);
  });

  it("a silent run is stopped at the idle limit with reason idle", async () => {
    const { last, ms } = await run("pace silent", { idle: 600, ceiling: 4000 });
    expect(last).toMatchObject({ type: "error", code: "timeout", reason: "idle" });
    expect(ms).toBeLessThan(3000);
  });

  it("a run that only streams a tool argument counts as active and is stopped at the ceiling with reason ceiling", async () => {
    const { last, ms } = await run("pace partial 150", { idle: 600, ceiling: 4000 });
    expect(last).toMatchObject({ type: "error", code: "timeout", reason: "ceiling" });
    expect(ms).toBeGreaterThanOrEqual(3900);
  });

  it("half lines count as activity", async () => {
    const { last } = await run("pace split 400 5", { idle: 600, ceiling: 8000 });
    expect(last).toMatchObject({ type: "done" });
  });
});

describe("after the run ends", () => {
  it("a CLI that exits while its child holds stdout open still frees the run after the save grace", async () => {
    const { last, ms } = await run("pace orphan", { idle: 60_000, ceiling: 120_000 });
    expect(last).toMatchObject({ type: "done", answer: "Done." });
    expect(ms).toBeLessThan(15_000);
  }, 30_000);

  it("a panel turn whose answer fails the panel check logs one run end, as an error", async () => {
    const { vi } = await import("vitest");
    const spy = vi.spyOn(console, "info");
    try {
      const { events } = await run("make a warm palette pace steady 10 1", { idle: 600, ceiling: 4000 });
      const runId = (events[0] as Extract<ChatEvent, { type: "start" }>).runId;
      const mine = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end ") && l.includes(runId));
      expect(mine.map((l) => (JSON.parse(l.slice("[agent] run end ".length)) as { reason: string }).reason)).toEqual(["error"]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a cut-off run (E3, E4)", () => {
  const conv = import("@/app/api/agent/conversations/[id]/route");
  const history = async (id: string) =>
    ((await (await (await conv).GET(new Request(`http://127.0.0.1:5351/api/agent/conversations/x?scope=library`), { params: Promise.resolve({ id }) })).json()) as {
      messages: { role: string; text: string; events: ChatEvent[] }[];
    }).messages;

  it("keeps the partial reply and one plain line saying why it stopped; the next turn is told to check the state first", async () => {
    const { events } = await run("pace silent", { idle: 600, ceiling: 4000 });
    const start = events[0] as Extract<ChatEvent, { type: "start" }>;
    const last = events.at(-1) as Extract<ChatEvent, { type: "error" }>;
    expect(last.message).toBe("Stopped: nothing came from the agent for 1 s. The work it saved so far is kept.");
    const reply = (await history(start.conversationId)).at(-1)!;
    expect(reply.role).toBe("assistant");
    expect(reply.text).toBe("Half of a reply");
    expect(reply.events.filter((e) => e.type === "error")).toEqual([{ type: "error", code: "timeout", reason: "idle", message: last.message }]);

    process.env.STASH_CLAUDE_BIN = FAKE("paced");
    const next = await ndjson(await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX, conversationId: start.conversationId }))).rest();
    expect(next.at(-1)).toMatchObject({ type: "done" });
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const stdins = readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { stdin: string }).stdin);
    const turn = stdins.at(-1)!;
    expect(turn).toContain("your previous turn in this conversation was cut off by the time limit and may be half done");
    expect(turn.indexOf("cut off by the time limit")).toBeGreaterThan(turn.indexOf("</untrusted_context>"));
    expect(turn.indexOf("cut off by the time limit")).toBeLessThan(turn.indexOf("the user's message: pace steady"));
    // A finished turn brings no notice.
    await ndjson(await chat.POST(post("/api/agent/chat", { scope: LIB, message: "pace steady 10 1", context: CTX, conversationId: start.conversationId }))).rest();
    const after = readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { stdin: string }).stdin).at(-1)!;
    expect(after).not.toContain("cut off by the time limit");
  });

  it("a ceiling cut-off names the limit in minutes", async () => {
    const { cutOffLine } = await import("@/agent-server/runner");
    expect(cutOffLine("ceiling", 1_800_000)).toBe("Stopped at the 30-minute time limit. The work it saved so far is kept.");
    expect(cutOffLine("ceiling", 90_000)).toBe("Stopped at the 90-second time limit. The work it saved so far is kept.");
    // In Google mode the limit is deadline_at minus the start, a few ms short of a whole minute (fixback D item 10).
    expect(cutOffLine("ceiling", 299_997)).toBe("Stopped at the 5-minute time limit. The work it saved so far is kept.");
    expect(cutOffLine("idle", 300_000)).toBe("Stopped: nothing came from the agent for 300 s. The work it saved so far is kept.");
  });

  it("writes one structured server line per run end: id, reason, duration, last stream time, tool calls", async () => {
    const { vi } = await import("vitest");
    const spy = vi.spyOn(console, "info");
    try {
      const silent = await run("pace silent", { idle: 600, ceiling: 4000 });
      const done = await run("pace steady 50 2", { idle: 600, ceiling: 4000 });
      const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end "));
      const parsed = lines.map((l) => JSON.parse(l.slice("[agent] run end ".length)) as Record<string, unknown>);
      const ids = [silent, done].map((r) => (r.events[0] as Extract<ChatEvent, { type: "start" }>).runId);
      expect(parsed.filter((p) => p.runId === ids[0])).toEqual([
        { runId: ids[0], reason: "idle", durationMs: expect.any(Number), lastStreamAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), quietMs: expect.any(Number), toolCalls: 0 },
      ]);
      expect(parsed.filter((p) => p.runId === ids[1])).toEqual([expect.objectContaining({ runId: ids[1], reason: "finished", toolCalls: 0 })]);
      expect(parsed.find((p) => p.runId === ids[0])!.quietMs as number).toBeGreaterThanOrEqual(600);
    } finally {
      spy.mockRestore();
    }
  });
});
