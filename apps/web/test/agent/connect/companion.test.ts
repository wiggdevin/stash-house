import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentToolName } from "@stash/schema";
import { runJob } from "../../../../../tools/agent-connect/companion";
import { grokDriver, handleGrok, verifyGrokIsolation } from "../../../../../tools/agent-connect/grok";
import { agyDriver, handleAgy } from "../../../src/agent-server/drivers/agy";
import { handleClaude } from "../../../src/agent-server/drivers/claude";
import { handleCodex } from "../../../src/agent-server/drivers/codex";
import type { Driver, Sink } from "../../../src/agent-server/drivers/types";

const echoArgs = (events: unknown[]) => ["-e", `for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e))`];
const sink = () => ({ init: vi.fn(), session: vi.fn(), delta: vi.fn(), text: vi.fn(), toolCall: vi.fn(), toolResult: vi.fn(), done: vi.fn(), error: vi.fn(), violation: vi.fn() }) satisfies Sink;
const allowed = new Set<AgentToolName>(["search_library", "get_item"]);

describe("companion drivers (Claude, Codex, Agy, Grok)", () => {
  it.each([
    ["Claude", "claude-sonnet-5-6", { type: "library" as const }, "Find a reference", "I found a reference.",
      [{ type: "system", subtype: "init", tools: ["mcp__stash__search_library"], mcp_servers: [{ name: "stash", status: "connected" }] }, { type: "assistant", message: { content: [{ type: "text", text: "I found a reference." }] } }, { type: "result", subtype: "success", result: "I found a reference." }],
      () => handleClaude, (i: Parameters<Driver["prepare"]>[0]) => { expect(i.allowed.has("search_library")).toBe(true); expect(i.allowed.has("remove_nodes") || i.allowed.has("build_site")).toBe(false); expect(JSON.stringify(i.mcp)).not.toContain("fixture-token"); }],
    ["Codex", "gpt-6.3-astra", { type: "canvas" as const }, "Arrange a frame", "I arranged the frame.",
      [{ type: "thread.started", thread_id: "a1b2c3d4-1234-1234-1234-123456789012" }, { type: "item.completed", item: { type: "agent_message", text: "I arranged the frame." } }, { type: "turn.completed" }],
      () => handleCodex(["create_frame"]), (i: Parameters<Driver["prepare"]>[0]) => { expect(i.allowed.has("create_frame")).toBe(true); for (const n of ["build_site", "read_site", "change_site", "rebuild_site_section", "view_frame"] as const) expect(i.allowed.has(n)).toBe(false); }],
    ["Antigravity", "gemini-4-neon-high", { type: "library" as const }, "Find a reference", "Reference found.",
      [{ event: "init", init: { model: "gemini-4-neon-high", tools: ["mcp_stash_search_library"] } }, { event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "Reference found." } }, { event: "result", result: { status: "SUCCESS", response: "Reference found." } }],
      () => handleAgy("gemini-4-neon-high", ["search_library"]), () => {}],
  ])("runs restricted %s driver and parses its event stream", async (label, model, scope, message, expected, events, getHandle, check) => {
    const driver: Driver = { label, async prepare(i) { expect(i.model).toBe(model); check(i); return { launch: { bin: process.execPath, args: echoArgs(events), env: { NODE_ENV: "test" }, cwd: i.workRoot, stdin: i.prompt }, handle: getHandle() }; } };
    expect(await runJob(driver, model as Parameters<typeof runJob>[1], "http://127.0.0.1:5340", { id: "job", message, token: "fixture-token", scope })).toEqual({ ok: true, text: expected });
  });

  it("prepares isolated Agy and Grok homes with scoped MCP grants and disabled imports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-drivers-test-")), home = join(dir, "fake-home");
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true }); mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), "{}", { mode: 0o600 });
    const bin = join(dir, "fake-grok");
    writeFileSync(bin, `#!${process.execPath}\nconst fs=require("node:fs");const disabled=fs.readFileSync(process.env.GROK_HOME+"/config.toml","utf8").includes('disabled = ["old-fixture"]');console.log(JSON.stringify({mcpServers:[{name:"stash"}],plugins:[{name:"old-fixture",enabled:!disabled}],hooks:[],projectInstructions:[]}));`, { mode: 0o700 });
    vi.stubEnv("HOME", home); vi.stubEnv("STASH_GROK_BIN", bin);
    try {
      const agy = await agyDriver.prepare({ model: "gemini-4-neon-high", resume: null, system: "Rules", prompt: "Synthetic", workRoot: dir, conversationId: "fixture", allowed: new Set(["search_library"]), own: new Set(), stopped: () => false, mcp: { command: process.execPath, args: ["bridge.mjs"], env: { STASH_CONNECT_SETTINGS: "fixture-file" } } });
      const cfgDir = join(dir, "agy", "fixture", ".gemini", "config"), cfg = JSON.parse(readFileSync(join(cfgDir, "config.json"), "utf8"));
      expect(cfg.userSettings.globalPermissionGrants.allow).toEqual(["mcp(stash/search_library)"]);
      expect(cfg.userSettings.globalPermissionGrants.deny).toEqual(expect.arrayContaining(["command(*)", "read_file(*)"]));
      expect(cfg.userSettings.enableTerminalSandbox).toBe(true);
      expect(readFileSync(join(cfgDir, "stash-hook.mjs"), "utf8")).toMatch(/mcp_stash_search_library[\s\S]*decision: "deny"/);
      expect(agy.launch.args).toContain("--sandbox"); expect(agy.launch.args).not.toContain("--dangerously-skip-permissions");

      const work = join(dir, "work-root"); mkdirSync(work);
      const grok = await grokDriver.prepare({ model: "grok-4.7", resume: null, system: "Rules", prompt: "Synthetic request", workRoot: work, conversationId: "fixture", allowed, own: new Set(), stopped: () => false, mcp: { command: process.execPath, args: ["bridge.mjs"], env: { STASH_CONNECT_SETTINGS: "fixture-file" } } });
      expect(grok.launch.env).toMatchObject({ GROK_DISABLE_API_KEY_AUTH: "1", GROK_HOME: join(work, "grok-home") });
      expect(grok.launch.env.XAI_API_KEY).toBeUndefined();
      expect(grok.launch.args).toEqual(expect.arrayContaining(["search_tool,use_tool", "read-only", "--no-subagents", "--leader-socket", "--deny"]));
      expect(grok.launch.args).not.toContain("--always-approve"); expect(grok.launch.args).not.toContain("Synthetic request");
      const gCfg = readFileSync(join(work, "grok-home", "config.toml"), "utf8");
      expect(gCfg).toContain('disabled = ["old-fixture"]'); expect(gCfg).toContain("mcps = false");
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("verifies Grok isolation and maps/fails closed on Grok streams", () => {
    const isolated = { mcpServers: [{ name: "stash" }, { name: "legacy", compatibilityStatus: "disabled" }], plugins: [{ name: "old", enabled: false }], hooks: [{ compatibilityStatus: "disabled" }], projectInstructions: [{ compatibilityStatus: "disabled" }] };
    expect(() => verifyGrokIsolation(isolated)).not.toThrow();
    for (const bad of [{ mcpServers: [{ name: "stash" }, { name: "other" }] }, { plugins: [{ name: "old", enabled: true }] }, { hooks: [{}] }, { projectInstructions: [{}] }, { plugins: [{ name: "old" }] }, { mcpServers: undefined }]) {
      expect(() => verifyGrokIsolation({ ...isolated, ...bad })).toThrow();
    }
    const s = sink(), h = handleGrok(allowed);
    h({ type: "available_commands", tools: [{ name: "search_tool" }, { name: "use_tool" }] }, s); expect(s.init).not.toHaveBeenCalled();
    h({ type: "available_commands", tools: [{ name: "search_tool" }, { name: "use_tool" }, { name: "stash__search_library" }] }, s);
    h({ type: "tool_call", toolName: "search_tool", rawInput: { query: "stash" }, toolCallId: "d" }, s);
    h({ type: "tool_call", toolName: "use_tool", rawInput: { tool_name: "stash__search_library", tool_input: { q: "test" } }, toolCallId: "c" }, s);
    h({ type: "tool_call_update", toolCallId: "c", status: "completed" }, s);
    h({ type: "text", data: "0" }, s); h({ type: "end", stopReason: "end_turn" }, s);
    expect(s.init).toHaveBeenCalledWith(["search_library"], null); expect(s.toolCall).toHaveBeenCalledWith("c", "search_library", { q: "test" });
    expect(s.toolResult).toHaveBeenCalledWith("c", true, ""); expect(s.done).toHaveBeenCalledWith("0"); expect(s.violation).not.toHaveBeenCalled();

    const s2 = sink(); handleGrok(allowed)({ type: "available_commands", tools: [{ name: "stash__search_library" }, { name: "other__tool" }] }, s2); expect(s2.violation).toHaveBeenCalled();
    const s3 = sink(), h3 = handleGrok(allowed); h3({ type: "available_commands", tools: [{ name: "stash__search_library" }, { name: "use_tool" }] }, s3);
    h3({ type: "tool_call", toolName: "use_tool", rawInput: { tool_name: "stash__remove_nodes" }, toolCallId: "c" }, s3); expect(s3.violation).toHaveBeenCalled(); expect(s3.toolCall).not.toHaveBeenCalled();
    const s4 = sink(); handleGrok(allowed)({ type: "future_tool_event", toolCallId: "u" }, s4); expect(s4.violation).toHaveBeenCalled();
  });
});
