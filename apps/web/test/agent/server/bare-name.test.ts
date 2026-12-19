// @vitest-environment node
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { FAKE, mcpEnvOf, ndjson, post, readRuns, tempStore } from "./helpers";

const dir = tempStore("bare-name");
const chat = await import("@/app/api/agent/chat/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { telemetry } = await import("@/agent-server/telemetry");
const { PERSONAL_WORKSPACE_ID } = await import("@stash/data");
const { CORRECTIVE_TURN } = await import("@/agent-server/drivers/claude");
const { NAMES_FAILED } = await import("@/agent-server/runner");

const work = join(dir, "agent-work"), LIB = { type: "library" } as const, CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const OUTSIDE = "The agent was stopped: it called a tool outside Stash House.", REPORTED = "The agent was stopped: it reported a tool outside Stash House.";
let tokens = 0;

async function turn(name: string, mode: string, prefix = "") {
  const token = `t${++tokens}`, warn = vi.spyOn(console, "warn"), runsFile = join(work, "runs.jsonl");
  process.env.STASH_CLAUDE_BIN = FAKE("bare-name");
  const before = existsSync(runsFile) ? readRuns(dir).length : 0;
  try {
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: `${prefix}name:${name} mode:${mode} token:${token}`, context: CTX }));
    expect(res.status).toBe(200);
    const events = await ndjson(res).rest(), lines = warn.mock.calls.map((a) => a.map(String).join(" ")).filter((l) => l.startsWith("[agent]"));
    const att = join(work, `attempt-${token}.txt`), start = events[0] as Extract<ChatEvent, { type: "start" }>, launches = readRuns(dir).slice(before);
    return {
      events, lines, launches, runId: start.runId, starts: existsSync(att) ? Number(readFileSync(att, "utf8")) : 0,
      rows: telemetry(PERSONAL_WORKSPACE_ID).list({ limit: 100 }).filter((r) => r.runId === start.runId && r.kind === "tool"),
      argv: launches.find((x) => x.stdin.includes(`token:${token}`))?.argv ?? [],
      reply: agentStore(fixtureScope()).listMessages(start.conversationId).filter((m) => m.role === "assistant").at(-1),
    };
  } finally { warn.mockRestore(); }
}
const chatNames = (events: ChatEvent[]) => events.flatMap((e) => (e.type === "tool_call" || e.type === "tool_result" ? [`${e.type}:${e.name}`] : []));
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

describe("bare tool names, corrective attempts & violation stops", () => {
  it("tolerates up to 8 bare calls, stops on the 9th, and applies to panel turns", async () => {
    const r = await turn("search_library", "tolerate");
    expect([r.starts, r.events.at(-1), chatNames(r.events), r.rows.map((x) => [x.tool, x.ok]).reverse(), agentGlobals().busy.size]).toEqual([1, expect.objectContaining({ type: "done", answer: "Done after a bare name." }), ["tool_call:search_library", "tool_result:search_library"], [["search_library", false], ["search_library", true]], 0]);
    expect(r.events.find((e) => e.type === "tool_result")).toMatchObject({ callId: "toolu_f", ok: true });
    expect(JSON.stringify(r.events)).not.toMatch(/INPUT_MARKER_1E|No such tool/);
    expect(r.lines).toContain("[agent] bare tool name ignored search_library"); expect(r.lines.some((l) => l.includes("tool call rejected"))).toBe(false);

    const r8 = await turn("view_items", "bare8/real");
    expect([r8.events.at(-1), r8.lines.filter((l) => l.startsWith("[agent] bare tool name ignored")).length, r8.rows.map((x) => x.tool).sort()]).toEqual([expect.objectContaining({ type: "done", answer: "Second answer." }), 8, [...Array(8).fill("view_items"), "corrective_attempt", "view_items"].sort()]);

    const r9 = await turn("view_items", "bare9");
    expect([r9.starts, r9.events.at(-1), r9.lines.filter((l) => l.startsWith("[agent] bare tool name ignored")).length, chatNames(r9.events), agentGlobals().busy.size]).toEqual([1, { type: "error", code: "tool_violation", message: "The agent was stopped: it called view_items without the Stash House prefix. Nothing was changed. You can send the message again." }, 8, [], 0]);
    expect(r9.lines).toContain("[agent] tool call rejected name=view_items");

    const rp = await turn("search_library", "tolerate", "show my chairs as a grid ");
    expect(rp.argv.join("\n")).toContain("ItemGrid"); expect(rp.lines).toContain("[agent] bare tool name ignored search_library");
    expect(rp.events.some((e) => e.type === "error" && e.code === "tool_violation")).toBe(false);
  });

  it("runs one corrective attempt when all calls were short names, holds pre-call text, tracks budget, and respects writes/panels", async () => {
    const r = await turn("search_library", "bare2/real"), second = r.launches[1]!;
    expect([r.starts, r.launches.length, second.argv.slice(second.argv.indexOf("--resume"), second.argv.indexOf("--resume") + 2), second.stdin, r.launches[0]!.argv.includes("--resume"), r.events.filter((e) => e.type === "done").length, r.events.at(-1), r.reply?.text, r.events.filter((e) => e.type === "tools").length, chatNames(r.events), r.lines.filter((l) => l.startsWith("[agent] corrective attempt")).length, r.rows.filter((x) => x.tool === "corrective_attempt").length]).toEqual([2, 2, ["--resume", "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a"], CORRECTIVE_TURN, false, 1, expect.objectContaining({ type: "done", answer: "Second answer." }), "Second answer.", 1, ["tool_call:search_library", "tool_result:search_library"], 1, 1]);
    expect(JSON.stringify(r.events) + JSON.stringify(r.reply)).not.toContain("FIRST_HELD");

    const rb = await turn("search_library", "bare2/bare");
    expect([rb.launches.length, rb.events.some((e) => e.type === "done"), rb.events.at(-1), NAMES_FAILED, rb.lines.filter((l) => l.startsWith("[agent] bare tool name ignored")).length]).toEqual([2, false, { type: "error", code: "agent_error", message: NAMES_FAILED }, "The agent could not call its tools this time. Nothing was changed. Send the message again.", 3]);
    expect(JSON.stringify(rb.events) + JSON.stringify(rb.reply)).not.toMatch(/FIRST_HELD|STILL_BARE/);

    const rf = await turn("search_library", "friction/real");
    expect([rf.launches.length, rf.events.at(-1)]).toEqual([2, expect.objectContaining({ type: "done", answer: "Second answer." })]);
    expect(JSON.stringify(rf.events)).not.toContain("FIRST_HELD");

    const rp = await turn("search_library", "bare2/real", "show my chairs as a grid ");
    expect([rp.launches.length, rp.events.at(-1)]).toEqual([1, { type: "error", code: "agent_error", message: "The agent returned a different panel than requested." }]);

    const rw = await turn("search_library", "write/real");
    expect([rw.launches.length, rw.events.find((e) => e.type === "tool_call"), rw.events.at(-1), rw.lines.some((l) => l.startsWith("[agent] corrective attempt"))]).toEqual([1, expect.objectContaining({ name: expect.stringMatching(/^(generate_image|remix_image)$/) }), expect.objectContaining({ type: "done", answer: "Done after a write." }), false]);

    for (const [mode, end] of [["look/bare", "error"], ["look/real", "done"]] as const) {
      const rl = await turn("search_library", mode);
      expect([rl.launches.length, rl.events.at(-1)]).toEqual([2, expect.objectContaining({ type: end })]);
      expect(JSON.stringify(rl.events) + JSON.stringify(rl.reply)).not.toContain("Let me");
    }
    const rlr = await turn("search_library", "lookreal");
    expect([rlr.launches.length, rlr.events.map((e) => e.type), rlr.events.filter((e) => e.type === "text_delta" || e.type === "text").map((e) => e.text)]).toEqual([1, ["start", "tools", "text_delta", "text_delta", "text", "tool_call", "tool_result", "text", "done"], ["Let me ", "look.", "Let me look.", "Found nothing red."]]);

    const rr = await turn("search_library", "report/report");
    expect([rr.launches.length, rr.events.at(-1), telemetry(PERSONAL_WORKSPACE_ID).list({ limit: 200 }).filter((x) => x.runId === rr.runId && x.kind === "bug").length, rr.rows.filter((x) => x.tool === "report_friction").length, rr.launches.map((l) => mcpEnvOf(l.argv).STASH_AGENT_MAX_CALLS)]).toEqual([2, expect.objectContaining({ type: "done", answer: "Second answer." }), 1, 2, ["60", "59"]]);
  });

  it.each(["Bash", "Read", "WebFetch", "ToolSearch", "mcp__other__x", "mcp__other__view_items", "mcp__stash__place_item", "place_item", "mcp__stash__drop_tables"])("stops immediately on disallowed tool %s", async (name) => {
    const r = await turn(name, "always");
    expect([r.starts, r.lines.some((l) => l.includes("bare tool name ignored")), r.events.at(-1), agentGlobals().busy.size]).toEqual([1, false, { type: "error", code: "tool_violation", message: OUTSIDE }, 0]);
    expect(r.lines).toContain(`[agent] tool call rejected name=${name}`);
    expect(JSON.stringify(r.events)).not.toContain(name); expect(JSON.stringify(r.events)).not.toContain("INPUT_MARKER_1E");
  });

  it("stops on init-bare inventory violation and refuses unregistered canvas before parallel/mark checks", async () => {
    const ri = await turn("view_items", "init-bare");
    expect([ri.events.at(-1), ri.lines.some((l) => /^\[agent\] tool inventory rejected .*name=view_items$/.test(l)), JSON.stringify(ri.events).includes("LEAKED")]).toEqual([{ type: "error", code: "tool_violation", message: REPORTED }, true, false]);

    const before = readFileSync(join(work, "runs.jsonl"), "utf8"), base = { scope: { type: "canvas", canvasId: "c_not_registered" }, message: "hi", context: { surface: "canvas", selectedNodeIds: ["f_1"], itemIds: [] } };
    for (const extra of [{}, { parallel: true }, { mark: { frameId: "f_1", width: 1080, height: 1080, x: 10, y: 10 } }]) {
      const res = await chat.POST(post("/api/agent/chat", { ...base, ...extra }));
      expect([res.status, JSON.parse((await res.text()).trim())]).toEqual([404, { type: "error", code: "not_found", message: "canvas not found" }]);
    }
    expect([readFileSync(join(work, "runs.jsonl"), "utf8"), agentGlobals().busy.size]).toEqual([before, 0]);
  });
});
