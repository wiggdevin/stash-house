// @vitest-environment node
/**
 * The Codex and Antigravity drivers, offline: recorded JSON lines go through each handler into a recording sink.
 * Nothing here starts a CLI. Covers the fail-closed checks (inventory, non-stash tools, wrong model) and the
 * isolated settings each run gets (priority tier, features off, stash-only grants and hook).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentToolName } from "@stash/schema";
import { agyConfig, agyHookScript, handleAgy, shellWord } from "@/agent-server/drivers/agy";
import { handleClaude } from "@/agent-server/drivers/claude";
import { checkCodexInventory, codexConfigToml, codexToolNames, handleCodex, lockedCatalog } from "@/agent-server/drivers/codex";
import type { Sink } from "@/agent-server/drivers/types";

type Call = [keyof Sink, ...unknown[]];
function recorder() {
  const calls: Call[] = [];
  const sink = new Proxy({} as Sink, { get: (_t, k) => (...a: unknown[]) => void calls.push([k as keyof Sink, ...a]) });
  return { calls, sink };
}
const THREAD = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
const TOOLS: AgentToolName[] = ["search_library", "get_canvas", "view_items"];
const MCP = { command: "/usr/bin/node", args: ["/x/mcp-main.js"], env: { STASH_DB: "/tmp/db" } };

describe("codex driver", () => {
  it("maps a stash tool call, its result, the answer and the end of the turn", () => {
    const { calls, sink } = recorder();
    const h = handleCodex(TOOLS);
    const call = { id: "item_1", type: "mcp_tool_call", server: "stash", tool: "get_canvas", arguments: { canvasId: "main" } };
    h({ type: "thread.started", thread_id: THREAD }, sink);
    h({ type: "item.started", item: { ...call, status: "in_progress" } }, sink);
    h({ type: "item.completed", item: { ...call, status: "completed", result: { content: [{ type: "text", text: '{"nodes":[]}' }] } } }, sink);
    h({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Three warm pieces." } }, sink);
    h({ type: "turn.completed", usage: {} }, sink);
    expect(calls).toEqual([
      ["init", TOOLS, THREAD],
      ["toolCall", "item_1", "get_canvas", { canvasId: "main" }],
      ["toolResult", "item_1", true, '{"nodes":[]}'],
      ["text", "Three warm pieces."],
      ["done", ""],
    ]);
  });

  it("marks a failed stash call as not ok with the error text", () => {
    const { calls, sink } = recorder();
    const item = { id: "i", type: "mcp_tool_call", server: "stash", tool: "view_items", status: "failed", error: { message: "remote image" } };
    handleCodex(TOOLS)({ type: "item.completed", item }, sink);
    // A completed call with no started event still goes through the allowlist check first.
    expect(calls).toEqual([["toolCall", "i", "view_items", {}], ["toolResult", "i", false, "remote image"]]);
  });

  it("stops the run on a shell command, a file change, a web search or another MCP server", () => {
    for (const item of [
      { type: "command_execution", command: "ls" },
      { type: "file_change", changes: [] },
      { type: "web_search", query: "x" },
      { type: "mcp_tool_call", server: "github", tool: "list_repos" },
    ]) {
      const { calls, sink } = recorder();
      handleCodex(TOOLS)({ type: "item.started", item: { id: "x", ...item } }, sink);
      expect(calls.map((c) => c[0])).toEqual(["violation"]);
    }
  });

  it("reports turn failures and stream errors with fixed log codes", () => {
    const { calls, sink } = recorder();
    const h = handleCodex(TOOLS);
    h({ type: "turn.failed", error: { message: "secret detail" } }, sink);
    h({ type: "error", message: "secret detail" }, sink);
    expect(calls).toEqual([["error", "turn_failed"], ["error", "codex_error"]]);
  });

  it("ignores a thread id that is not a UUID", () => {
    const { calls, sink } = recorder();
    handleCodex(TOOLS)({ type: "thread.started", thread_id: "../../etc" }, sink);
    expect(calls).toEqual([["init", TOOLS, null]]);
  });

  it("accepts only stash tools of the scope plus the MCP resource readers", () => {
    const input = [
      { type: "message" },
      {
        type: "additional_tools",
        tools: [
          { type: "function", name: "list_mcp_resources" },
          { type: "namespace", name: "mcp__stash", tools: [{ name: "search_library" }, { name: "view_items" }] },
        ],
      },
    ];
    const names = codexToolNames(input);
    expect(names).toEqual(["list_mcp_resources", "mcp__stash/search_library", "mcp__stash/view_items"]);
    expect(checkCodexInventory(names, new Set(TOOLS))).toEqual(["search_library", "view_items"]);
    expect(() => checkCodexInventory([...names, "shell"], new Set(TOOLS))).toThrow(/outside stash: shell/);
    expect(() => checkCodexInventory([...names, "mcp__stash/remix_image"], new Set(TOOLS))).toThrow(/outside stash/);
    expect(() => checkCodexInventory(["list_mcp_resources"], new Set(TOOLS))).toThrow(/did not load/);
  });

  it("locks the catalog entry and writes an isolated config on the priority tier", () => {
    const catalog = { models: [{ slug: "gpt-6.2-sol", shell_type: "local", apply_patch_tool_type: "freeform", web_search_tool_type: "x", supports_search_tool: true }] };
    const locked = lockedCatalog(catalog, "gpt-6.2-sol");
    expect(locked.models[0]).toMatchObject({ slug: "gpt-6.2-sol", shell_type: "disabled", supports_search_tool: false, experimental_supported_tools: [] });
    expect(locked.models[0]).not.toHaveProperty("apply_patch_tool_type");
    expect(locked.models[0]).not.toHaveProperty("web_search_tool_type");
    expect(() => lockedCatalog(catalog, "other")).toThrow(/not in the codex catalog/);

    const toml = codexConfigToml({ model: "gpt-6.2-sol", catalogPath: "/h/catalog.json", mcp: MCP });
    expect(toml).toContain('service_tier = "priority"');
    expect(toml).toContain('web_search = "disabled"');
    expect(toml).toContain('sandbox_mode = "read-only"');
    expect(toml).toMatch(/\nshell_tool = false\n/);
    expect(toml).toMatch(/\[agents\]\nenabled = false/);
    expect(toml).toContain("[mcp_servers.stash]");
    // The MCP server settings (data paths) go on the command line per run, not in the file.
    expect(toml).not.toContain("STASH_DB");
  });
});

describe("antigravity driver", () => {
  const MODEL = "gemini-4-neon-high";
  const CONFIGURED = ["get_canvas", "view_items"] as const;

  it("maps init, a stash tool step, buffered text and the result", () => {
    const { calls, sink } = recorder();
    const h = handleAgy(MODEL, CONFIGURED);
    h({ event: "init", conversation_id: THREAD, init: { model: MODEL, tools: ["read_file", "mcp_stash_get_canvas", "mcp_stash_view_items"] } }, sink);
    const tool = { step_index: 2, step_type: "tool", tool_name: "mcp_stash_get_canvas" };
    h({ event: "step_update", step_update: { ...tool, state: "ACTIVE", tool_info: { name: "mcp_stash_get_canvas", parameters: { canvasId: "main" } } } }, sink);
    h({ event: "step_update", step_update: { ...tool, state: "DONE", tool_info: { output: "{}" } } }, sink);
    h({ event: "step_update", step_update: { step_index: 3, step_type: "agent_response", state: "ACTIVE", text_delta: "Warm " } }, sink);
    h({ event: "step_update", step_update: { step_index: 3, step_type: "agent_response", state: "DONE", text_delta: "reds." } }, sink);
    h({ event: "result", result: { conversation_id: THREAD, status: "SUCCESS", response: "Warm reds." } }, sink);
    expect(calls).toEqual([
      ["init", ["get_canvas", "view_items"], THREAD],
      ["toolCall", "step_2", "get_canvas", { canvasId: "main" }],
      ["toolResult", "step_2", true, "{}"],
      ["delta", "Warm "],
      ["delta", "reds."],
      ["text", "Warm reds."],
      ["session", THREAD],
      ["done", "Warm reds."],
    ]);
  });

  it("passes another MCP server's tools to the runner's allowlist check", () => {
    const { calls, sink } = recorder();
    handleAgy(MODEL, CONFIGURED)({ event: "init", conversation_id: THREAD, init: { model: MODEL, tools: ["mcp_stash_get_canvas", "mcp_github_list"] } }, sink);
    expect(calls).toEqual([["init", ["get_canvas", "mcp_github_list"], THREAD]]);
  });

  it("reports the configured stash tools when init lists built-ins only (agy connects MCP after init)", () => {
    const { calls, sink } = recorder();
    handleAgy(MODEL, CONFIGURED)({ event: "init", conversation_id: THREAD, init: { model: MODEL, tools: ["read_file", "search_web", "run_command"] } }, sink);
    expect(calls).toEqual([["init", ["get_canvas", "view_items"], THREAD]]);
  });

  it("stops the run on a model other than the chosen one", () => {
    const { calls, sink } = recorder();
    handleAgy(MODEL, CONFIGURED)({ event: "init", init: { model: "gemini-3.8-flash", tools: [] } }, sink);
    expect(calls.map((c) => c[0])).toEqual(["violation"]);
  });

  it("stops the run on a built-in tool step (search_web, run_command)", () => {
    for (const name of ["search_web", "run_command", "mcp_github_list"]) {
      const { calls, sink } = recorder();
      handleAgy(MODEL, CONFIGURED)({ event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: name } }, sink);
      expect(calls.map((c) => c[0])).toEqual(["violation"]);
    }
  });

  it("reports a failed tool step and a failed result", () => {
    const { calls, sink } = recorder();
    const h = handleAgy(MODEL, CONFIGURED);
    h({ event: "step_update", step_update: { step_index: 4, step_type: "tool", state: "ERROR", tool_name: "mcp_stash_view_items", tool_info: { error: { message: "remote" } } } }, sink);
    h({ event: "result", result: { status: "CANCELLED" } }, sink);
    h({ event: "result", result: { status: "not a code; with detail" } }, sink);
    expect(calls).toEqual([
      ["toolCall", "step_4", "view_items", {}],
      ["toolResult", "step_4", false, "remote"],
      ["error", "CANCELLED"],
      ["error", "result"],
    ]);
  });

  it("grants only the scope's stash tools and denies commands, files and the web", () => {
    const c = agyConfig(["search_library", "view_items"]).userSettings;
    expect(c.globalPermissionGrants.allow).toEqual(["mcp(stash/search_library)", "mcp(stash/view_items)"]);
    expect(c.globalPermissionGrants.deny).toEqual(expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "read_url(*)"]));
    expect(c.enableTerminalSandbox).toBe(true);
  });

  it("the PreToolUse hook allows the stash tools and denies everything else", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-hook-"));
    const hook = join(dir, "hook.mjs");
    writeFileSync(hook, agyHookScript(["view_items"]));
    const decide = (input: string) => JSON.parse(spawnSync(process.execPath, [hook], { input, encoding: "utf8" }).stdout).decision;
    expect(decide(JSON.stringify({ toolCall: { name: "mcp_stash_view_items" } }))).toBe("allow");
    expect(decide(JSON.stringify({ toolCall: { name: "search_web" } }))).toBe("deny");
    expect(decide(JSON.stringify({ toolCall: { name: "mcp_stash_remix_image" } }))).toBe("deny");
    expect(decide("not json")).toBe("deny");
  });
});

describe("audit 2026-12-09: driver fail-closed gaps", () => {
  it("agy: a tool step without a step index stops the run instead of skipping the allowlist check", () => {
    const { calls, sink } = recorder();
    const h = handleAgy("gemini-4-neon-high", TOOLS);
    h({ event: "step_update", step_update: { step_type: "tool", tool_name: "mcp_stash_search_library", state: "RUNNING" } }, sink);
    expect(calls.map((c) => c[0])).toEqual(["violation"]);
  });

  it("agy: the hook command quotes paths that contain an apostrophe", () => {
    const word = shellWord("/Users/O'Brien/node");
    expect(word).toBe("'/Users/O'\\''Brien/node'");
    const r = spawnSync("/bin/sh", ["-c", `printf %s ${word}`], { encoding: "utf8" });
    expect(r.stdout).toBe("/Users/O'Brien/node");
  });

  it("claude: a server-side tool block stops the run", () => {
    const { calls, sink } = recorder();
    handleClaude({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }] } }, sink);
    expect(calls.map((c) => c[0])).toEqual(["violation"]);
  });

  it("codex: tools in a section of another type are counted, so a built-in there fails the inventory", () => {
    const names = codexToolNames([{ type: "something_new", tools: [{ type: "function", name: "shell" }] }]);
    expect(names).toEqual(["shell"]);
    expect(() => checkCodexInventory([...names, "mcp__stash/search_library"], new Set(TOOLS))).toThrow(/outside stash/);
  });
});
