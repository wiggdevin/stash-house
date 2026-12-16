// @vitest-environment node
/**
 * Fix batch 2, Part A: Opus copies the short tool names of the shared rules (11 of 12 lab replays). The Claude driver
 * appends one line that names the real form as the last line of `--append-system-prompt`. It is Claude only: the
 * shared rules, and so the text Codex and agy receive, never name the `mcp__stash__` form.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentToolName } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("tool-name-line");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs } = await import("@/agent-server/state");
const { claudeDriver, TOOL_NAME_LINE } = await import("@/agent-server/drivers/claude");
const { agyDriver } = await import("@/agent-server/drivers/agy");
const { fencedRules, systemRules } = await import("@/agent-server/runner");
const { frictionInstructions } = await import("@stash/schema");

const PREFIX = "mcp__stash__";
const LIB = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] } } as const;
const realHome = process.env.HOME;
const systemArg = (argv: string[]) => argv[argv.indexOf("--append-system-prompt") + 1]!;
const claudeRuns = () =>
  readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string });

afterAll(async () => {
  process.env.HOME = realHome;
  await settleJobs();
});

describe("Part A: the tool-name line ends the Claude system text", () => {
  it("the exact line, built from the prefix", () => {
    expect(TOOL_NAME_LINE).toBe("Tool names: every tool is called as mcp__stash__<name> (view_items is mcp__stash__view_items). A short name alone fails.");
  });

  it("a real chat run: the last line of --append-system-prompt is the tool-name line, after the friction rules", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const events = await ndjson(await chat.POST(post("/api/agent/chat", { ...LIB, message: "find red things" }))).rest();
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const system = systemArg(claudeRuns().at(-1)!.argv);
    const lines = system.split("\n");
    expect(lines.at(-1)).toBe(TOOL_NAME_LINE);
    expect(lines.at(-1)).toContain(PREFIX);
    // Only once, and everything the runner passes comes before it.
    expect(system.split(TOOL_NAME_LINE)).toHaveLength(2);
    expect(system.indexOf(frictionInstructions.trim().split("\n")[0]!)).toBeLessThan(system.indexOf(TOOL_NAME_LINE));
  });

  it("the driver appends it to any system text, a resumed run too", async () => {
    const base = { model: "claude-opus-5-5", system: "Fixed rules", prompt: "p", workRoot: dir, conversationId: "c", own: new Set(), stopped: () => false, mcp: { command: "node", args: [], env: {} }, allowed: new Set<AgentToolName>(["view_items"]) };
    for (const resume of [null, "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a"]) {
      const run = await claudeDriver.prepare({ ...base, resume } as never);
      expect(systemArg(run.launch.args)).toBe(`Fixed rules\n${TOOL_NAME_LINE}`);
    }
  });
});

describe("Part A: Codex and agy never get the mcp__stash__ form", () => {
  const canvas = { scope: { type: "canvas", canvasId: "c1" }, message: "make me a site", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as never;
  const library = { scope: { type: "library" }, message: "find red", context: { surface: "library", selectedNodeIds: [], itemIds: [] } } as never;
  const shared = [
    systemRules(canvas, true, true, true),
    systemRules(canvas, false, false, false),
    systemRules(library, true, true, false),
    fencedRules(canvas, "fr_1", new Set<AgentToolName>(["view_frame", "place_item"]), true),
  ].map((s) => `${s}\n${frictionInstructions}`);

  it("the shared rules (every variant the runner passes) hold no mcp__stash__", () => {
    for (const s of shared) expect(s).not.toContain(PREFIX);
  });

  it("agy: GEMINI.md from the shared rules holds no mcp__stash__", async () => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), "agy-names-")));
    try {
      const run = await agyDriver.prepare({ model: "gemini-4-neon-high", resume: null, system: shared[0]!, prompt: "p", workRoot: work, conversationId: "names", own: new Set(), stopped: () => false, mcp: { command: "node", args: [], env: {} }, allowed: new Set<AgentToolName>(["view_items"]) } as never);
      const gemini = readFileSync(join(work, "agy", "names", ".gemini", "GEMINI.md"), "utf8");
      expect(gemini).toContain(shared[0]!.split("\n")[0]!);
      expect(gemini).not.toContain(PREFIX);
      run.dispose?.();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("codex: a real chat run's developer_instructions hold no mcp__stash__", async () => {
    const home = mkdtempSync(join(dir, "home-"));
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    process.env.HOME = home;
    process.env.STASH_CODEX_BIN = FAKE("codex");
    try {
      const events = await ndjson(await chat.POST(post("/api/agent/chat", { ...LIB, model: "gpt-6.3-astra", message: "and blue?" }))).rest();
      expect(events.at(-1)).toMatchObject({ type: "done", answer: "Codex answer." });
      const run = readFileSync(join(dir, "agent-work", "codex-home", "work", "codex-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] }).at(-1)!;
      const dev = run.argv.find((a) => a.startsWith("developer_instructions="))!;
      expect(dev.length).toBeGreaterThan(1000);
      expect(dev).not.toContain(PREFIX);
    } finally {
      process.env.HOME = realHome;
    }
  });
});
