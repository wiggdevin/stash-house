// @vitest-environment node
/**
 * The Codex and Antigravity drivers, offline: recorded JSON lines go through each handler into a recording sink.
 * Nothing here starts a CLI. Covers the fail-closed checks (inventory, non-stash tools, wrong model) and the
 * isolated settings each run gets (priority tier, features off, stash-only grants and hook).
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentToolName } from "@stash/schema";
import {
  AGY_MAX_IMAGE_READS,
  AGY_MAX_PLAN_STEPS,
  AGY_SIGHT_RULE,
  agyBrain,
  agyConfig,
  agyDriver,
  agyHookScript,
  planRefusal,
  agySettings,
  handleAgy,
  isOffloadedImage,
  shellWord,
} from "@/agent-server/drivers/agy";
import { handleClaude } from "@/agent-server/drivers/claude";
import { checkCodexInventory, codexConfigToml, codexToolNames, codexTools, handleCodex, lockedCatalog } from "@/agent-server/drivers/codex";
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
    const catalog = { models: [{ slug: "gpt-6.3-astra", shell_type: "local", apply_patch_tool_type: "freeform", web_search_tool_type: "x", supports_search_tool: true }] };
    const locked = lockedCatalog(catalog, "gpt-6.3-astra");
    expect(locked.models[0]).toMatchObject({ slug: "gpt-6.3-astra", shell_type: "disabled", supports_search_tool: false, experimental_supported_tools: [] });
    expect(locked.models[0]).not.toHaveProperty("apply_patch_tool_type");
    expect(locked.models[0]).not.toHaveProperty("web_search_tool_type");
    expect(() => lockedCatalog(catalog, "other")).toThrow(/not in the codex catalog/);

    const toml = codexConfigToml({ model: "gpt-6.3-astra", catalogPath: "/h/catalog.json", mcp: MCP });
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
      ["init", ["get_canvas", "view_items"], THREAD, ["mcp_stash_get_canvas", "mcp_stash_view_items"]],
      ["toolCall", "step_2", "get_canvas", { canvasId: "main" }, "mcp_stash_get_canvas"],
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
    expect(calls).toEqual([["init", ["get_canvas", "mcp_github_list"], THREAD, ["mcp_stash_get_canvas", "mcp_github_list"]]]);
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
      ["toolCall", "step_4", "view_items", {}, "mcp_stash_view_items"],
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

describe("ENG-865: each driver stop passes what was called, for the log only", () => {
  const MSG_CALLED = "The agent was stopped: it called a tool outside Stash House.";
  const MSG_REACHED = "The agent was stopped: it reached for a tool outside Stash House.";
  const MSG_REPORTED = "The agent was stopped: it reported a tool outside Stash House.";

  it("claude: an unknown tool_use passes its raw name; a stash call passes none", () => {
    const { calls, sink } = recorder();
    handleClaude({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } }, sink);
    handleClaude({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", input: {} }] } }, sink);
    handleClaude({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "mcp__stash__get_canvas", input: {} }] } }, sink);
    expect(calls).toEqual([
      ["toolCall", "t1", null, { command: "ls" }, "Bash"],
      ["toolCall", "t2", null, {}, "tool_use"],
      ["toolCall", "t3", "get_canvas", {}, "mcp__stash__get_canvas"],
    ]);
  });

  it("claude: a server tool block passes its type and name; init with another server passes that server", () => {
    const { calls, sink } = recorder();
    handleClaude({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }] } }, sink);
    handleClaude({ type: "assistant", message: { content: [{ type: "web_fetch_tool_use", id: "s2" }] } }, sink);
    handleClaude({ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "stash", status: "connected" }, { name: "github", status: "connected" }] }, sink);
    handleClaude({ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "stash", status: "failed" }] }, sink);
    handleClaude({ type: "system", subtype: "init", mcp_servers: [{ name: "stash", status: "connected" }] }, sink);
    expect(calls).toEqual([
      ["violation", MSG_REACHED, "server_tool_use:web_search"],
      ["violation", MSG_REACHED, "web_fetch_tool_use"],
      ["violation", MSG_REPORTED, "github:connected"],
      ["violation", MSG_REPORTED, "stash:failed"],
      ["violation", MSG_REPORTED, "init:no_tools"],
    ]);
  });

  it("codex: an item type, another server, an unknown stash tool and an inventory refusal each carry the name", () => {
    const { calls, sink } = recorder();
    const h = handleCodex(TOOLS);
    h({ type: "item.started", item: { id: "a", type: "command_execution", command: "ls" } }, sink);
    h({ type: "item.started", item: { id: "b", type: "mcp_tool_call", server: "github", tool: "list_repos" } }, sink);
    h({ type: "item.started", item: { id: "c", type: "mcp_tool_call", server: "stash", tool: "drop_tables", arguments: { x: 1 } } }, sink);
    expect(calls).toEqual([
      ["violation", MSG_REACHED, "command_execution"],
      ["violation", MSG_CALLED, "github:list_repos"],
      ["toolCall", "c", null, { x: 1 }, "drop_tables"],
    ]);
    let err: unknown;
    try {
      checkCodexInventory(["shell", "mcp__stash/search_library"], new Set(TOOLS));
    } catch (e) {
      err = e;
    }
    expect((err as { detail?: string }).detail).toBe("shell");
  });

  it("agy: a built-in step, a step without an index and an unknown stash tool carry the name", () => {
    const { calls, sink } = recorder();
    const h = handleAgy("gemini-4-neon-high", TOOLS);
    h({ event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "run_command" } }, sink);
    h({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE" } }, sink);
    h({ event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "mcp_stash_drop_tables", tool_info: { parameters: { x: 1 } } } }, sink);
    expect(calls).toEqual([
      ["violation", MSG_REACHED, "run_command"],
      ["violation", "The agent was stopped: it reported a tool step it could not account for.", "tool"],
      ["toolCall", "step_2", null, { x: 1 }, "mcp_stash_drop_tables"],
    ]);
  });
});

describe("ENG-865: a stop with no name logs the item or a fixed word, never an empty name", () => {
  it("codex: an mcp call with neither server nor tool passes its item type; claude: a nameless server passes a fixed word", () => {
    const { calls, sink } = recorder();
    handleCodex(TOOLS)({ type: "item.started", item: { id: "z", type: "mcp_tool_call" } }, sink);
    handleClaude({ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "stash", status: "connected" }, {}] }, sink);
    expect(calls).toEqual([
      ["violation", "The agent was stopped: it called a tool outside Stash House.", "mcp_tool_call"],
      ["violation", "The agent was stopped: it reported a tool outside Stash House.", "server:no_status"],
    ]);
  });
});

describe("ENG-865 review: the log gets what the CLI sent, and `malformed` for a non-string", () => {
  it("WARN 1: a non-string inventory entry reaches the log as malformed (claude init, codex inventory)", () => {
    const { calls, sink } = recorder();
    const sent = ["mcp__stash__get_canvas", 42, { name: "x" }];
    handleClaude({ type: "system", subtype: "init", tools: sent, mcp_servers: [{ name: "stash", status: "connected" }] }, sink);
    // The allowlist input keeps its coercion; the original entries ride along for the log only.
    expect(calls).toEqual([["init", ["get_canvas", "42", "[object Object]"], null, sent]]);
    const inv = codexTools([{ type: "additional_tools", tools: [{ type: "function", name: { evil: 1 } }, { type: "namespace", name: "mcp__stash", tools: [{ name: "search_library" }] }] }]);
    expect(inv).toEqual({ names: ["[object Object]", "mcp__stash/search_library"], shown: ["malformed", "mcp__stash/search_library"] });
    let err: unknown;
    try {
      checkCodexInventory(inv.names, new Set(TOOLS), inv.shown);
    } catch (e) {
      err = e;
    }
    expect((err as { detail?: string }).detail).toBe("malformed");
  });

  it("WARN 2: a known stash tool passes its raw name beside the mapped one (claude and agy)", () => {
    const { calls, sink } = recorder();
    handleClaude({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "mcp__stash__generate_image", input: {} }] } }, sink);
    handleAgy("gemini-4-neon-high", TOOLS)({ event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "ACTIVE", tool_name: "mcp_stash_generate_image" } }, sink);
    expect(calls).toEqual([
      ["toolCall", "t", "generate_image", {}, "mcp__stash__generate_image"],
      ["toolCall", "step_3", "generate_image", {}, "mcp_stash_generate_image"],
    ]);
  });

  it("a non-string name in a stream refusal is malformed, not a coerced string", () => {
    const { calls, sink } = recorder();
    handleClaude({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: { a: 1 }, input: {} }] } }, sink);
    handleClaude({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "s", name: 7 }] } }, sink);
    handleCodex(TOOLS)({ type: "item.started", item: { id: "c", type: "mcp_tool_call", server: { a: 1 }, tool: "x" } }, sink);
    handleAgy("gemini-4-neon-high", TOOLS)({ event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: { a: 1 } } }, sink);
    expect(calls).toEqual([
      ["toolCall", "t", null, {}, "malformed"],
      ["violation", "The agent was stopped: it reached for a tool outside Stash House.", "server_tool_use:malformed"],
      ["violation", "The agent was stopped: it called a tool outside Stash House.", "malformed:x"],
      ["violation", "The agent was stopped: it reached for a tool outside Stash House.", "malformed"],
    ]);
  });
});

describe("agy plan checklist: update_steps is an internal step (2026-12-15)", () => {
  const MODEL = "gemini-4-neon-high";
  const REACHED = "The agent was stopped: it reached for a tool outside Stash House.";
  /** The update_steps call from the Neon lab run that was stopped (transcript step 15). */
  const PLAN = {
    steps: [
      { status: "in_progress", title: "Create 4 iPhone mockup frames" },
      { status: "pending", title: "Build Command and Fleet screens" },
      { status: "pending", title: "Link screen flow and review renders" },
    ],
  };
  /** The step_update keys and types Neon really sent (lab-neon3 run 1, 2026-12-15): ACTIVE, then ERROR from the hook. */
  const neonPlan = (idx: number, state: "ACTIVE" | "ERROR") => ({
    event: "step_update",
    step_update: {
      conversation_id: "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b",
      step_index: idx,
      state,
      step_type: "tool",
      tool_name: "update_steps",
      ...(state === "ERROR" ? { duration_seconds: 0.1 } : {}),
      tool_info: {
        name: "update_steps",
        parameters: { steps: [{ status: "in_progress", title: "Create the phone screen frame" }, { status: "pending", title: "Draw the title and three cards" }, { status: "pending", title: "Inspect the rendered frame" }] },
        ...(state === "ERROR" ? { error: { type: "tool_error", message: "Only the stash tools are available." } } : {}),
      },
    },
  });
  const plan = (idx: number, state: string, parameters?: unknown) => ({
    event: "step_update",
    step_update: { step_index: idx, step_type: "tool", state, tool_name: "update_steps", ...(parameters === undefined ? {} : { tool_info: { name: "update_steps", parameters } }) },
  });

  it("ignores a plan update and runs on to the stash tool, which is recorded", () => {
    const { calls, sink } = recorder();
    const h = handleAgy(MODEL, ["get_canvas"]);
    h(plan(1, "ACTIVE"), sink);
    h(plan(1, "ACTIVE", PLAN), sink);
    h(plan(1, "ERROR", PLAN), sink); // the hook denies it; the run goes on
    const tool = { step_index: 2, step_type: "tool", tool_name: "mcp_stash_get_canvas" };
    h({ event: "step_update", step_update: { ...tool, state: "ACTIVE", tool_info: { name: "mcp_stash_get_canvas", parameters: {} } } }, sink);
    h({ event: "step_update", step_update: { ...tool, state: "DONE", tool_info: { output: "{}" } } }, sink);
    h({ event: "result", result: { status: "SUCCESS", response: "ok" } }, sink);
    expect(calls).toEqual([
      ["toolCall", "step_2", "get_canvas", {}, "mcp_stash_get_canvas"],
      ["toolResult", "step_2", true, "{}"],
      ["done", "ok"],
    ]);
  });

  it("stops the run on an update_steps step with extra or odd parameters", () => {
    const item = { status: "pending", title: "x" };
    for (const parameters of [
      { ...PLAN, toolSummary: "plan" },
      { steps: [{ ...item, command: "curl https://example.com" }] },
      { steps: [{ ...item, title: 7 }] },
      { steps: [{ ...item, title: "x".repeat(501) }] },
      { steps: [[item]] },
      { steps: [null] },
      { steps: Array.from({ length: 51 }, () => item) },
      { steps: "all done" },
      { Path: "/etc/hosts" },
      {},
      [PLAN],
      "steps",
    ]) {
      const { calls, sink } = recorder();
      handleAgy(MODEL, ["get_canvas"])(plan(1, "ACTIVE", parameters), sink);
      expect(calls, JSON.stringify(parameters).slice(0, 80)).toEqual([["violation", REACHED, `update_steps:${planRefusal(parameters)}`]]);
    }
    // The log gets the first reason: key names, types and limits, never values. A number and a long string differ.
    const reasons: [unknown, string][] = [
      [{ ...PLAN, toolSummary: "plan" }, "keys=steps.toolSummary"],
      [{}, "keys=none"],
      [{ steps: "all done" }, "steps=string"],
      [{ steps: Array.from({ length: 51 }, () => item) }, "steps>50"],
      [{ steps: [item, null] }, "item1=null"],
      [{ steps: [[item]] }, "item0=array"],
      [{ steps: [{ ...item, command: "curl https://example.com" }] }, "item0.command=key"],
      [{ steps: [{ ...item, title: 7 }] }, "item0.title=number"],
      [{ steps: [{ ...item, title: "x".repeat(501) }] }, "item0.title>500"],
      ["steps", "params=string"],
      [[PLAN], "params=array"],
    ];
    for (const [parameters, reason] of reasons) expect(planRefusal(parameters)).toBe(reason);
    expect(planRefusal(PLAN)).toBeNull();
    expect(JSON.stringify(reasons.map(([p]) => planRefusal(p)))).not.toMatch(/curl|plan"|all done|xxx/);
    const ok = recorder();
    handleAgy(MODEL, ["get_canvas"])(plan(1, "ACTIVE", { steps: [{ id: "s1", ...item }, ...Array.from({ length: 49 }, () => item)] }), ok.sink);
    expect(ok.calls).toEqual([]);
  });

  it("ignores the step_update shape Neon really sent (lab-neon3 run 1, 2026-12-15)", () => {
    const { calls, sink } = recorder();
    const h = handleAgy(MODEL, ["get_canvas"]);
    h(neonPlan(4, "ACTIVE"), sink);
    h(neonPlan(4, "ERROR"), sink);
    expect(calls).toEqual([]);
  });

  it("logs each ignored plan step once, as a count with no plan text", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { calls, sink } = recorder();
      const h = handleAgy(MODEL, ["get_canvas"]);
      h(plan(3, "ACTIVE"), sink);
      h(plan(3, "DONE", PLAN), sink);
      h(plan(5, "ACTIVE", PLAN), sink);
      expect(calls).toEqual([]);
      expect(warn.mock.calls).toEqual([["[agent] plan step ignored n=1"], ["[agent] plan step ignored n=2"]]);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps every other non-stash tool a violation", () => {
    for (const name of ["run_command", "search_web", "update_step", "Update_steps", "mcp_github_update_steps"]) {
      const { calls, sink } = recorder();
      handleAgy(MODEL, ["get_canvas"])({ event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: name, tool_info: { parameters: PLAN } } }, sink);
      expect(calls).toEqual([["violation", REACHED, name]]);
    }
  });

  it("caps plan updates per run by step, not by event", () => {
    expect(AGY_MAX_PLAN_STEPS).toBe(30);
    const { calls, sink } = recorder();
    const h = handleAgy(MODEL, ["get_canvas"]);
    for (let idx = 1; idx <= AGY_MAX_PLAN_STEPS; idx++) {
      h(neonPlan(idx, "ACTIVE"), sink);
      h(neonPlan(idx, "ERROR"), sink);
    }
    expect(calls).toEqual([]);
    h(neonPlan(AGY_MAX_PLAN_STEPS + 1, "ACTIVE"), sink);
    expect(calls).toEqual([["violation", "The agent was stopped: it updated its plan more than 30 times in one run.", "update_steps"]]);
  });
});

describe("agy sight: the one pinned read_file path (2026-12-12)", () => {
  const HOME = "/w/agy/conv";
  const BRAIN = agyBrain(HOME);
  const CONV = "dd5e6a13-fc22-4a59-a12b-7867c70bb202";
  const IMG = `${BRAIN}/${CONV}/.system_generated/steps/2/media_0.jpg`;

  it("accepts only an offloaded image under the brain dir", () => {
    expect(isOffloadedImage(IMG, [BRAIN])).toBe(true);
    expect(isOffloadedImage(`file://${IMG}`, [BRAIN])).toBe(true);
    for (const bad of [
      `${BRAIN}/${CONV}/.system_generated/steps/2/../../../../secret.txt`,
      `${BRAIN}/${CONV}/.system_generated/logs/transcript.jsonl`,
      `${BRAIN}/${CONV}/.system_generated/steps/2/media_0.jpg.txt`,
      `${BRAIN}/not-a-uuid/.system_generated/steps/2/media_0.jpg`,
      `${BRAIN}/../config/config.json`,
      `/w/agy/other/.gemini/antigravity-cli/brain/${CONV}/.system_generated/steps/2/media_0.jpg`,
      "/etc/hosts",
      "relative/media_0.jpg",
      `${IMG}\0`,
      "",
      null,
      42,
    ]) expect(isOffloadedImage(bad, [BRAIN])).toBe(false);
  });

  it("a sight run treats an image read as an internal step and stops on any other read", () => {
    const { calls, sink } = recorder();
    const h = handleAgy("gemini-4-neon-high", ["view_items"], [BRAIN]);
    h({ event: "step_update", step_update: { step_index: 4, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: IMG } } } }, sink);
    h({ event: "step_update", step_update: { step_index: 4, step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: IMG } } } }, sink);
    expect(calls).toEqual([]);
    h({ event: "step_update", step_update: { step_index: 5, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "/etc/hosts" } } } }, sink);
    expect(calls).toEqual([["violation", "The agent was stopped: it tried to open a file that is not a viewed image.", "read_file"]]);
  });

  it("without sight every read_file stays a violation; image reads are capped", () => {
    const blind = recorder();
    handleAgy("gemini-4-neon-high", ["search_library"])({ event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: IMG } } } }, blind.sink);
    expect(blind.calls.map((c) => c[0])).toEqual(["violation"]);
    const { calls, sink } = recorder();
    const h = handleAgy("gemini-4-neon-high", ["view_items"], [BRAIN]);
    for (let k = 0; k <= AGY_MAX_IMAGE_READS; k++) h({ event: "step_update", step_update: { step_index: 10 + k, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: IMG } } } }, sink);
    expect(calls.map((c) => c[0])).toEqual(["violation"]);
  });

  it("a sight run keeps every deny but the read_file ones; settings pin the read glob and deny work, edits, writes", () => {
    const deny = agyConfig(["view_items"], true).userSettings.globalPermissionGrants.deny;
    expect(deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "read_url(*)", "download_url(*)", "execute_url(*)"]));
    expect(deny).not.toContain("read_file(*)");
    expect(deny).not.toContain("read_file(/)");
    expect(agySettings([HOME], [`${HOME}/work`])).toEqual({
      permissions: {
        allow: [`read_file(${BRAIN}/*/.system_generated/steps/**)`],
        deny: [`read_file(${HOME}/work/**)`, `read_file(${HOME}/work)`, "edit_file(*)", "write_file(*)"],
      },
    });
  });

  it("the hook requires this run’s image digest and rejects unrelated aliases and symlinks", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-sight-")));
    try {
      const brain = agyBrain(join(dir, "home"));
      const steps = join(brain, CONV, ".system_generated", "steps", "2");
      mkdirSync(steps, { recursive: true });
      writeFileSync(join(steps, "media_0.jpg"), "x");
      writeFileSync(join(dir, "secret.txt"), "MARKER");
      symlinkSync(join(dir, "secret.txt"), join(steps, "media_1.jpg"));
      symlinkSync(join(dir, "home"), join(dir, "linked"));
      const hook = join(dir, "hook.mjs");
      const receipts = join(dir, "receipts");
      writeFileSync(receipts, "");
      writeFileSync(hook, agyHookScript(["view_items"], brain, receipts));
      const decide = (Path: string, name = "read_file") =>
        JSON.parse(spawnSync(process.execPath, [hook], { input: JSON.stringify({ toolCall: { name, args: { Path } } }), encoding: "utf8" }).stdout).decision;
      expect(decide(join(steps, "media_0.jpg"))).toBe("deny");
      writeFileSync(receipts, createHash("sha256").update("x").digest("hex"));
      writeFileSync(join(steps, "media_2.jpg"), "some other image");
      expect(decide(join(steps, "media_2.jpg"))).toBe("deny");
      expect(decide(join(steps, "media_0.jpg"))).toBe("allow");
      expect(decide(`file://${join(steps, "media_0.jpg")}`)).toBe("allow");
      expect(decide(join(agyBrain(join(dir, "linked")), CONV, ".system_generated", "steps", "2", "media_0.jpg"))).toBe("deny");
      expect(decide(join(steps, "media_1.jpg"))).toBe("deny"); // a symlink out of the brain dir
      expect(decide(join(dir, "secret.txt"))).toBe("deny");
      expect(decide(join(steps, "..", "..", "..", "..", "..", "..", "secret.txt"))).toBe("deny");
      expect(decide(join(steps, "media_9.jpg"))).toBe("deny"); // missing file
      expect(decide(join(steps, "media_0.jpg"), "write_file")).toBe("deny");
      writeFileSync(hook, agyHookScript(["view_items"]));
      expect(decide(join(steps, "media_0.jpg"))).toBe("deny"); // no brain: no reads at all
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cannot complete a sight run with an unopened or substituted image", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-verify-")));
    try {
      const brain = agyBrain(dir), receipts = join(dir, "hashes");
      const steps = join(brain, CONV, ".system_generated", "steps", "2");
      mkdirSync(steps, { recursive: true });
      const file = join(steps, "media_0.jpg");
      writeFileSync(receipts, createHash("sha256").update("current").digest("hex"));
      for (const data of [null, "stale", "current"]) {
        const { calls, sink } = recorder();
        const h = handleAgy("gemini-4-neon-high", ["view_items"], [brain], receipts);
        if (data) {
          writeFileSync(file, data);
          h({ event: "step_update", step_update: { step_index: 10, step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { parameters: { Path: file } } } }, sink);
        }
        h({ event: "result", result: { status: "SUCCESS", response: "ok" } }, sink);
        expect(calls[0]?.[0]).toBe(data === "current" ? "done" : "violation");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // agy signs in through ~/Library/Keychains, which only macOS has.
  it.skipIf(process.platform !== "darwin")("prepare adds accept-edits, the pinned settings and the sight rule only when the scope can view", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-prepare-")));
    const base = { model: "gemini-4-neon-high", resume: null, system: "Fixed rules", prompt: "Synthetic request", workRoot: dir, own: new Set<string>(), stopped: () => false, mcp: MCP };
    try {
      const seeing = await agyDriver.prepare({ ...base, conversationId: "see", allowed: new Set<AgentToolName>(["view_items"]) } as never);
      const args = seeing.launch.args;
      expect(args.slice(args.indexOf("--mode"), args.indexOf("--mode") + 2)).toEqual(["--mode", "accept-edits"]);
      const home = join(dir, "agy", "see");
      expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual(agySettings([home], [join(home, "work")]));
      expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).toContain(AGY_SIGHT_RULE);
      const receipts = () => JSON.parse(readFileSync(join(home, ".gemini/config/mcp_config.json"), "utf8")).mcpServers.stash.env.STASH_AGY_VIEWS;
      const first = receipts();
      writeFileSync(first, "old-image");
      seeing.dispose?.();
      const resumed = await agyDriver.prepare({ ...base, conversationId: "see", resume: CONV, allowed: new Set<AgentToolName>(["view_items"]) } as never);
      expect(resumed.launch.args).toContain(CONV);
      expect(receipts()).not.toBe(first);
      expect(readFileSync(receipts(), "utf8")).toBe("");
      expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).toContain("For an earlier image call the view tool again");
      resumed.dispose?.();
      const blind = await agyDriver.prepare({ ...base, conversationId: "blind", allowed: new Set<AgentToolName>(["search_library"]) } as never);
      expect(blind.launch.args).not.toContain("--mode");
      expect(blind.launch.args).not.toContain("--settings");
      expect(readFileSync(join(dir, "agy", "blind", ".gemini", "GEMINI.md"), "utf8")).not.toContain(AGY_SIGHT_RULE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
