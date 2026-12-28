// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { FAKE, ndjson, post, readRuns, tempStore } from "./helpers";

// The CLIs keep a chat's first system prompt when they resume it. Each message must still run under its own rules.
const dir = tempStore("resumed-rules"), realHome = process.env.HOME;
fixtureScope("other", "c_setup");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs } = await import("@/agent-server/state");

const SESSION = "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a", THREAD = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
const CANVAS = { scope: { type: "canvas", canvasId: "c_setup" }, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } };
const ON = "is on for this message", OFF = "is off for this message";
const mode = (rules: string) => [rules.includes(ON), rules.includes(OFF)];
const claudeRuns = () => readRuns<{ argv: string[]; stdin: string }>(dir);
const codexRuns = () => readRuns<{ argv: string[]; stdin: string; rules?: string; rulesFile?: string; rulesMode?: number }>(dir, "agent-work/codex-home/work/codex-runs.jsonl");
const send = async (body: Record<string, unknown>) => ndjson(await chat.POST(post("/api/agent/chat", { ...CANVAS, message: "is it on?", ...body }))).rest();
const idOf = (events: ChatEvent[]) => (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;

beforeEach(() => {
  const home = mkdtempSync(join(dir, "home-"));
  mkdirSync(join(home, ".codex")); writeFileSync(join(home, ".codex", "auth.json"), "{}");
  process.env.HOME = home; process.env.STASH_CLAUDE_BIN = FAKE("ok"); process.env.STASH_CODEX_BIN = FAKE("codex");
});
afterEach(() => { process.env.HOME = realHome; });
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

describe("rules of a resumed chat", () => {
  it("Claude: turns off the CLI's system prompt snapshot on the first message and on every resume", async () => {
    const conversationId = idOf(await send({ autonomous: true }));
    for (const autonomous of [false, true]) await send({ conversationId, autonomous });
    const made = claudeRuns().slice(-3);
    expect(made.map((r) => r.argv.includes("--resume") && r.argv.at(-1))).toEqual([false, SESSION, SESSION]);
    for (const r of made) expect(r.argv[r.argv.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
    expect(made.map((r) => mode(r.argv[r.argv.indexOf("--append-system-prompt") + 1]!))).toEqual([[true, false], [false, true], [true, false]]);
  });

  it("Codex: gives each message its own rules in the instructions file, which a resume reads again", async () => {
    const model = "gpt-6.3-astra", conversationId = idOf(await send({ model, autonomous: true }));
    for (const autonomous of [false, false, true]) await send({ model, conversationId, autonomous });
    const made = codexRuns().slice(-4);
    expect(made.map((r) => r.argv[1] === "resume" && r.argv.at(-2))).toEqual([false, THREAD, THREAD, THREAD]);
    expect(made.map((r) => mode(r.rules ?? ""))).toEqual([[true, false], [false, true], [false, true], [true, false]]);
    for (const r of made) {
      expect(r.rules!.startsWith("Codex base text.\n")).toBe(true);
      // Text sent as developer instructions is stored in the thread and outranks what a later message says.
      expect(r.argv.join(" ")).not.toContain("developer_instructions");
      expect(r.stdin).not.toContain("Autonomous mode");
      expect(r.rulesMode).toBe(0o600);
      expect(existsSync(r.rulesFile!)).toBe(false);
    }
    expect(new Set(made.map((r) => r.rulesFile)).size).toBe(4);
  });

  it("Claude: a CLI too old for the flag says to update, and the chat keeps its session", async () => {
    const conversationId = idOf(await send({}));
    process.env.STASH_CLAUDE_BIN = FAKE("old-cli");
    expect((await send({ conversationId })).at(-1)).toMatchObject({ type: "error", code: "spawn_failed", message: expect.stringContaining("claude update") });
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    await send({ conversationId });
    expect(claudeRuns().at(-1)!.argv.slice(-2)).toEqual(["--resume", SESSION]);
  });
});
