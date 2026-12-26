// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MOTION_STUDIO_LIMITS, MOTION_TOOL_NAMES, motionModelEntry, type MotionToolName } from "@stash/schema";
import { agyConfig, agyHookScript } from "@/agent-server/drivers/agy";
import { checkCodexInventory, codexConfigToml, handleCodex, lockedCatalog } from "@/agent-server/drivers/codex";
import type { Sink } from "@/agent-server/drivers/types";
import { motionSurface } from "@/agent-server/motion/surfaces";

const MCP = { command: "/usr/bin/node", args: ["/x/mcp.mjs"], env: {} }, later = () => Date.now() + 60_000;
describe("motion runs through the chat drivers", () => {
  it("Codex gets the motion server alone, at effort high on the priority tier", () => {
    const s = motionSurface(motionModelEntry("gpt-6.3-astra"), later()), toml = codexConfigToml({ model: "gpt-6.3-astra", catalogPath: "/h/c.json", mcp: MCP, server: s.server, effort: s.codex.effort, tier: s.codex.tier });
    for (const line of ['model_reasoning_effort = "high"', 'service_tier = "priority"', "[mcp_servers.stash_motion]"]) expect(toml).toContain(line);
    expect(toml).not.toContain("[mcp_servers.stash]");
    const allowed = new Set(MOTION_TOOL_NAMES);
    expect(checkCodexInventory(["mcp__stash_motion/motion_get_brief"], allowed, undefined, s)).toEqual(["motion_get_brief"]);
    expect(() => checkCodexInventory(["mcp__stash/save_items", "mcp__stash_motion/motion_get_brief"], allowed, undefined, s)).toThrow();
    const seen: unknown[][] = [], sink = new Proxy({} as Sink<MotionToolName>, { get: (_t, k) => (...a: unknown[]) => void seen.push([k, ...a]) });
    handleCodex(MOTION_TOOL_NAMES, s)({ type: "item.started", item: { id: "a", type: "mcp_tool_call", server: "stash", tool: "save_items" } }, sink);
    expect(seen[0]![0]).toBe("violation");
  });
  it("no other provider's model gets the tools in the form only OpenAI reads, listed by the CLI or not", () => {
    const own = { slug: "gpt-6.3-astra", use_responses_lite: true }, native = { slug: "deepseek-flash", use_responses_lite: true };
    for (const models of [[own], [own, native]]) expect(lockedCatalog({ models }, "deepseek-flash", "gpt-6.3-astra").models[0]).toMatchObject({ slug: "deepseek-flash", use_responses_lite: false });
    expect(lockedCatalog({ models: [own] }, "gpt-6.3-astra").models[0]!.use_responses_lite).toBe(true);
  });
  it("starts no DeepSeek job without a whole second left, since its wrapper reads 0 as no limit", () => {
    const env = (ms: number) => motionSurface(motionModelEntry("deepseek-flash"), Date.now() + ms).codex.env!();
    expect(() => env(900)).toThrow(/no time left/); expect(env(5500)).toEqual({ ZS_DEEPSEEK_LIMIT_S: "5" });
  });
  it("lets Antigravity open every picture a run can be given, from each tool that gives one", () => {
    const s = motionSurface(motionModelEntry("gemini-4-neon-high"), later());
    expect([...s.sight].sort()).toEqual(["motion_get_brief", "motion_patch_spec", "motion_submit_spec", "motion_view_frames"]); expect([s.imageReads, motionSurface(motionModelEntry("gemini-4-neon-high"), later(), 95).imageReads]).toEqual([320, 380]);
  });
  it("Antigravity's guard lets a maximum-size hand-in through and nothing from chat", () => {
    const s = motionSurface(motionModelEntry("gemini-4-neon-high"), later()), dir = mkdtempSync(join(tmpdir(), "motion-hook-")), hook = join(dir, "hook.mjs");
    try {
      writeFileSync(hook, agyHookScript(["motion_submit_spec"], undefined, undefined, s));
      const decide = (name: string, args: unknown = {}) => JSON.parse(spawnSync(process.execPath, [hook], { input: JSON.stringify({ toolCall: { name, args } }), encoding: "utf8" }).stdout).decision;
      expect([decide("mcp_stash_motion_motion_submit_spec", { spec: "\u0001".repeat(MOTION_STUDIO_LIMITS.maxBytes) }), decide("mcp_stash_view_items"), decide("mcp_stash_motion_motion_patch_spec"), decide("run_command")]).toEqual(["allow", "deny", "deny", "deny"]);
      expect(agyConfig(["motion_submit_spec"], false, s.server).userSettings.globalPermissionGrants.allow).toEqual(["mcp(stash_motion/motion_submit_spec)"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
