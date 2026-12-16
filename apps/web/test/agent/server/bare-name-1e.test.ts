// @vitest-environment node
/**
 * 1E: a Stash tool called by its bare name (a model slip the lab saw on the first message of a fresh thread) is left
 * for the CLI to refuse ("No such tool available"); the same session goes on and the model calls it by its full name.
 * Such a call starts nothing, sends no chat event and leaves one log line and one telemetry row. The ninth in one run
 * stops it. Everything else still stops at once: built-ins, another server's tool, a Stash tool this run does not
 * allow, and an init that lists a bare name. A chat to a canvas that is not registered is refused before admission in
 * open mode too.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("bare-name");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs, agentGlobals, agentStore } = await import("@/agent-server/state");
const { telemetry } = await import("@/agent-server/telemetry");
const { PERSONAL_WORKSPACE_ID } = await import("@stash/data");
const { CORRECTIVE_TURN } = await import("@/agent-server/drivers/claude");
const { NAMES_FAILED } = await import("@/agent-server/runner");

const work = join(dir, "agent-work");
const LIB = { type: "library" } as const;
const CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const OUTSIDE = "The agent was stopped: it called a tool outside Stash House.";
const REPORTED = "The agent was stopped: it reported a tool outside Stash House.";
let tokens = 0;

/** One turn with the bare-name fake; returns the events, the [agent] log lines, the CLI starts and the run's telemetry. */
async function turn(name: string, mode: string, prefix = "") {
  const token = `t${++tokens}`;
  process.env.STASH_CLAUDE_BIN = FAKE("bare-name");
  const warn = vi.spyOn(console, "warn");
  const runsFile = join(work, "runs.jsonl");
  const before = existsSync(runsFile) ? readFileSync(runsFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
  try {
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: `${prefix}name:${name} mode:${mode} token:${token}`, context: CTX }));
    expect(res.status).toBe(200);
    const events = await ndjson(res).rest();
    const lines = warn.mock.calls.map((a) => a.map(String).join(" ")).filter((l) => l.startsWith("[agent]"));
    const file = join(work, `attempt-${token}.txt`);
    const starts = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    const runId = (events[0] as Extract<ChatEvent, { type: "start" }>).runId;
    const rows = telemetry(PERSONAL_WORKSPACE_ID).list({ limit: 100 }).filter((r) => r.runId === runId && r.kind === "tool");
    const argv = readFileSync(join(work, "runs.jsonl"), "utf8").trim().split("\n")
      .map((l) => JSON.parse(l) as { argv: string[]; stdin: string }).find((x) => x.stdin.includes(`token:${token}`))?.argv ?? [];
    // Every CLI start of this turn, the corrective attempt included (its stdin is the corrective turn, not the message).
    const launches = readFileSync(runsFile, "utf8").trim().split("\n").slice(before).map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
    const stored = agentStore(fixtureScope()).listMessages((events[0] as Extract<ChatEvent, { type: "start" }>).conversationId);
    const reply = stored.filter((m) => m.role === "assistant").at(-1);
    return { events, lines, starts, rows, argv, launches, reply };
  } finally {
    warn.mockRestore();
  }
}
const chatNames = (events: ChatEvent[]) => events.flatMap((e) => (e.type === "tool_call" || e.type === "tool_result" ? [`${e.type}:${e.name}`] : []));

afterAll(async () => {
  await settleJobs();
});

describe("1E: a bare Stash tool name is left for the CLI to refuse, and the run goes on", () => {
  it("(1) a bare search_library, the CLI's refusal, then the full name: the run answers in one start", async () => {
    const r = await turn("search_library", "tolerate");
    expect(r.starts).toBe(1);
    expect(r.events.at(-1)).toMatchObject({ type: "done", answer: "Done after a bare name." });
    // No chat event for the bare call or its refusal; the full-name call shows as usual.
    expect(chatNames(r.events)).toEqual(["tool_call:search_library", "tool_result:search_library"]);
    expect(r.events.find((e) => e.type === "tool_result")).toMatchObject({ callId: "toolu_f", ok: true });
    expect(JSON.stringify(r.events)).not.toContain("INPUT_MARKER_1E");
    expect(JSON.stringify(r.events)).not.toContain("No such tool");
    expect(r.lines).toContain("[agent] bare tool name ignored search_library");
    expect(r.lines.some((l) => l.includes("tool call rejected"))).toBe(false);
    // One failed row for the bare call (the log keeps a generic reason), one ok row for the full-name call.
    expect(r.rows.map((x) => [x.tool, x.ok]).reverse()).toEqual([
      ["search_library", false],
      ["search_library", true],
    ]);
    expect(agentGlobals().busy.size).toBe(0);
  });

  it("eight bare calls are tolerated (then the one corrective attempt, fix batch 2)", async () => {
    const r = await turn("view_items", "bare8/real");
    expect(r.events.at(-1)).toMatchObject({ type: "done", answer: "Second answer." });
    expect(r.lines.filter((l) => l.startsWith("[agent] bare tool name ignored"))).toHaveLength(8);
    // Eight bare rows, the corrective row, the accepted call.
    expect(r.rows.map((x) => x.tool).sort()).toEqual([...Array(8).fill("view_items"), "corrective_attempt", "view_items"].sort());
  });

  it("(2) the ninth bare call stops the run, names the tool and says nothing was changed", async () => {
    const r = await turn("view_items", "bare9");
    expect(r.starts).toBe(1);
    expect(r.events.at(-1)).toEqual({
      type: "error",
      code: "tool_violation",
      message: "The agent was stopped: it called view_items without the Stash House prefix. Nothing was changed. You can send the message again.",
    });
    expect(r.lines.filter((l) => l.startsWith("[agent] bare tool name ignored"))).toHaveLength(8);
    expect(r.lines).toContain("[agent] tool call rejected name=view_items");
    expect(chatNames(r.events)).toEqual([]);
    expect(agentGlobals().busy.size).toBe(0);
  });

  it("(6) a panel run gets the same tolerance", async () => {
    const r = await turn("search_library", "tolerate", "show my chairs as a grid ");
    expect(r.argv.join("\n")).toContain("ItemGrid");
    expect(r.lines).toContain("[agent] bare tool name ignored search_library");
    expect(r.events.some((e) => e.type === "error" && e.code === "tool_violation")).toBe(false);
  });
});

describe("fix batch 2: a turn whose calls all used short names never ends as done", () => {
  const corrective = (r: Awaited<ReturnType<typeof turn>>) => r.launches.slice(1);

  it("short names then text, then real calls on the corrective attempt: one done with the second answer", async () => {
    const r = await turn("search_library", "bare2/real");
    expect(r.starts).toBe(2);
    expect(r.launches).toHaveLength(2);
    const [second] = corrective(r);
    expect(second!.argv.slice(second!.argv.indexOf("--resume"), second!.argv.indexOf("--resume") + 2)).toEqual(["--resume", "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a"]);
    expect(second!.stdin).toBe(CORRECTIVE_TURN);
    expect(r.launches[0]!.argv).not.toContain("--resume");
    const done = r.events.filter((e) => e.type === "done");
    expect(done).toHaveLength(1);
    expect(r.events.at(-1)).toMatchObject({ type: "done", answer: "Second answer." });
    // The first attempt's text is held: not in the stream, the stored reply or the answer.
    expect(JSON.stringify(r.events)).not.toContain("FIRST_HELD");
    expect(r.reply?.text).toBe("Second answer.");
    expect(JSON.stringify(r.reply)).not.toContain("FIRST_HELD");
    expect(r.events.filter((e) => e.type === "tools")).toHaveLength(1);
    expect(chatNames(r.events)).toEqual(["tool_call:search_library", "tool_result:search_library"]);
    expect(r.lines.filter((l) => l.startsWith("[agent] corrective attempt"))).toHaveLength(1);
    expect(r.rows.filter((x) => x.tool === "corrective_attempt")).toHaveLength(1);
    expect(agentGlobals().busy.size).toBe(0);
  });

  it("short names on both attempts: the error, no done, nothing of either attempt shown", async () => {
    const r = await turn("search_library", "bare2/bare");
    expect(r.launches).toHaveLength(2);
    expect(r.events.some((e) => e.type === "done")).toBe(false);
    expect(r.events.at(-1)).toEqual({ type: "error", code: "agent_error", message: NAMES_FAILED });
    expect(NAMES_FAILED).toBe("The agent could not call its tools this time. Nothing was changed. Send the message again.");
    expect(JSON.stringify(r.events)).not.toMatch(/FIRST_HELD|STILL_BARE/);
    expect(JSON.stringify(r.reply)).not.toMatch(/FIRST_HELD|STILL_BARE/);
    expect(r.lines.filter((l) => l.startsWith("[agent] bare tool name ignored"))).toHaveLength(3);
    expect(agentGlobals().busy.size).toBe(0);
  });

  it("a full-name report_friction is no accepted call: the corrective attempt still runs", async () => {
    const r = await turn("search_library", "friction/real");
    expect(r.launches).toHaveLength(2);
    expect(r.events.at(-1)).toMatchObject({ type: "done", answer: "Second answer." });
    expect(JSON.stringify(r.events)).not.toContain("FIRST_HELD");
  });

  it("a panel turn whose calls all used short names keeps its own check: an error, never done", async () => {
    const r = await turn("search_library", "bare2/real", "show my chairs as a grid ");
    expect(r.launches).toHaveLength(1);
    expect(r.events.some((e) => e.type === "done")).toBe(false);
    expect(r.events.at(-1)).toEqual({ type: "error", code: "agent_error", message: "The agent returned a different panel than requested." });
  });

  it("a write before the short-name call: no corrective attempt, the run ends as it does today", async () => {
    const r = await turn("search_library", "write/real");
    expect(r.launches).toHaveLength(1);
    expect(r.events.find((e) => e.type === "tool_call")).toMatchObject({ name: expect.stringMatching(/^(generate_image|remix_image)$/) });
    expect(r.events.at(-1)).toMatchObject({ type: "done", answer: "Done after a write." });
    expect(r.lines.some((l) => l.startsWith("[agent] corrective attempt"))).toBe(false);
  });
});

describe("fix batch 3: first-attempt text, friction reports and the call budget across the corrective attempt", () => {
  const texts = (events: ChatEvent[]) => events.filter((e) => e.type === "text_delta" || e.type === "text");

  it("\"Let me look.\" before a short-name call never reaches the stream, the answer or the stored message", async () => {
    for (const [mode, end] of [["look/bare", "error"], ["look/real", "done"]] as const) {
      const r = await turn("search_library", mode);
      expect(r.launches).toHaveLength(2);
      expect(r.events.at(-1)).toMatchObject({ type: end });
      expect(JSON.stringify(r.events)).not.toContain("Let me");
      expect(JSON.stringify(r.reply)).not.toContain("Let me");
    }
  });

  it("text before an accepted call is still streamed, in order, before the call", async () => {
    const r = await turn("search_library", "lookreal");
    expect(r.launches).toHaveLength(1);
    const types = r.events.map((e) => e.type);
    expect(types).toEqual(["start", "tools", "text_delta", "text_delta", "text", "tool_call", "tool_result", "text", "done"]);
    expect(texts(r.events).map((e) => e.text)).toEqual(["Let me ", "look.", "Let me look.", "Found nothing red."]);
  });

  it("a valid friction report in both attempts writes one row; the resumed launch gets what is left of the budget", async () => {
    const r = await turn("search_library", "report/report");
    expect(r.launches).toHaveLength(2);
    expect(r.events.at(-1)).toMatchObject({ type: "done", answer: "Second answer." });
    const runId = (r.events[0] as Extract<ChatEvent, { type: "start" }>).runId;
    const reports = telemetry(PERSONAL_WORKSPACE_ID).list({ limit: 200 }).filter((x) => x.runId === runId && x.kind === "bug");
    expect(reports).toHaveLength(1);
    expect(r.rows.filter((x) => x.tool === "report_friction")).toHaveLength(2);
    // Attempt 1 dispatched one call to the MCP server (the report; the short name never reached it).
    const budget = (argv: string[]) => (JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!) as { mcpServers: { stash: { env: Record<string, string> } } }).mcpServers.stash.env.STASH_AGENT_MAX_CALLS;
    expect(r.launches.map((l) => budget(l.argv))).toEqual(["60", "59"]);
  });
});

describe("1E: every other refused name still stops at once, with the unchanged words", () => {
  // (3) built-ins, (4) another server's tool by a Stash name, a Stash tool this library run does not allow (full or
  // bare), and a name that is no Stash tool at all.
  for (const name of ["Bash", "Read", "WebFetch", "ToolSearch", "mcp__other__x", "mcp__other__view_items", "mcp__stash__place_item", "place_item", "mcp__stash__drop_tables"]) {
    it(`${name}: one start, the unchanged sentence, the name only in the server log`, async () => {
      const r = await turn(name, "always");
      expect(r.starts).toBe(1);
      expect(r.lines).toContain(`[agent] tool call rejected name=${name}`);
      expect(r.lines.some((l) => l.includes("bare tool name ignored"))).toBe(false);
      expect(r.events.at(-1)).toEqual({ type: "error", code: "tool_violation", message: OUTSIDE });
      expect(JSON.stringify(r.events)).not.toContain(name);
      expect(JSON.stringify(r.events)).not.toContain("INPUT_MARKER_1E");
      expect(agentGlobals().busy.size).toBe(0);
    });
  }

  it("(7) an init that lists a bare Stash name is a violation", async () => {
    const r = await turn("view_items", "init-bare");
    expect(r.events.at(-1)).toEqual({ type: "error", code: "tool_violation", message: REPORTED });
    expect(r.lines.some((l) => /^\[agent\] tool inventory rejected .*name=view_items$/.test(l))).toBe(true);
    expect(JSON.stringify(r.events)).not.toContain("LEAKED");
  });
});

describe("1E: a chat to a canvas that is not registered is refused before admission (open mode)", () => {
  it("404 not_found, no CLI starts and nothing is stored", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("bare-name");
    const before = readFileSync(join(work, "runs.jsonl"), "utf8");
    const res = await chat.POST(post("/api/agent/chat", {
      scope: { type: "canvas", canvasId: "c_not_registered" },
      message: "name:search_library mode:tolerate token:canvas",
      context: { surface: "canvas", selectedNodeIds: [], itemIds: [] },
    }));
    expect(res.status).toBe(404);
    expect(JSON.parse((await res.text()).trim())).toEqual({ type: "error", code: "not_found", message: "canvas not found" });
    expect(readFileSync(join(work, "runs.jsonl"), "utf8")).toBe(before);
    expect(agentGlobals().busy.size).toBe(0);
  });

  it("item 5: the canvas is checked before the parallel frame check and the mark check (404, not 503 or 400)", async () => {
    const missing = { scope: { type: "canvas", canvasId: "c_not_registered" }, message: "hi", context: { surface: "canvas", selectedNodeIds: ["f_1"], itemIds: [] } };
    for (const extra of [{ parallel: true }, { mark: { frameId: "f_1", width: 1080, height: 1080, x: 10, y: 10 } }]) {
      const res = await chat.POST(post("/api/agent/chat", { ...missing, ...extra }));
      expect(res.status).toBe(404);
      expect(JSON.parse((await res.text()).trim())).toEqual({ type: "error", code: "not_found", message: "canvas not found" });
    }
  });
});
