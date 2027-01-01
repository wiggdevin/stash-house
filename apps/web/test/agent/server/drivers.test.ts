// @vitest-environment node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentToolName } from "@stash/schema";
import { AGY_MAX_IMAGE_READS, AGY_MAX_PLAN_STEPS, agySightRule, agyBrain, agyConfig, agyDriver, agyHookScript, agySettings, handleAgy, isOffloadedImage, planRefusal, removeOffloadedCopies, shellWord } from "@/agent-server/drivers/agy";
import { handleClaude } from "@/agent-server/drivers/claude";
import { checkCodexInventory, codexConfigToml, codexToolNames, codexTools, handleCodex, lockedCatalog } from "@/agent-server/drivers/codex";
import type { Sink } from "@/agent-server/drivers/types";

type Call = [keyof Sink, ...unknown[]];
const recorder = () => { const calls: Call[] = []; return { calls, sink: new Proxy({} as Sink, { get: (_t, k) => (...a: unknown[]) => void calls.push([k as keyof Sink, ...a]) }) }; };
const THREAD = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b", TOOLS: AgentToolName[] = ["search_library", "get_canvas", "view_items"], MCP = { command: "/usr/bin/node", args: ["/x/mcp-main.js"], env: { STASH_DB: "/tmp/db" } };
const MSG_CALLED = "The agent was stopped: it called a tool outside Stash House.", MSG_REACHED = "The agent was stopped: it reached for a tool outside Stash House.", MSG_REPORTED = "The agent was stopped: it reported a tool outside Stash House.";

describe("codex & claude drivers", () => {
  it("codex reads a tool's own words back from a result it shortened for being over 1 MB", () => {
    const said = '[untrusted synthetic]\n{"note":"a \\"quoted\\" note, C:\\\\tmp","shown":[{"itemId":"syn-1"},{"itemId":"syn-2"}],"skipped":[]}';
    const whole = JSON.stringify({ content: [{ type: "text", text: said }, { type: "image", data: "A".repeat(1_200_000), mimeType: "image/jpeg" }] });
    const shortened = `${whole.slice(0, 500_000)}…170000 tokens truncated…${whole.slice(-500_000)}`;
    const heard = (text: string) => { const r = recorder(); handleCodex(TOOLS)({ type: "item.completed", item: { id: "i", type: "mcp_tool_call", server: "stash", tool: "view_items", status: "completed", result: { content: [{ type: "text", text }] } } }, r.sink); return r.calls.at(-1); };
    expect(heard(shortened)).toEqual(["toolResult", "i", true, said]);
    // Nothing to read back: the words themselves were cut, or the result was never shortened.
    const cut = '{"content":[{"type":"text","text":"words that never en';
    expect([heard(cut), heard(said)]).toEqual([["toolResult", "i", true, cut], ["toolResult", "i", true, said]]);
    // Long words that lost their closing quote are given up on at once, not after trying every way to split them.
    const longCut = `{"content":[{"type":"text","text":"${"a\\\\n words ".repeat(20_000)}`, from = performance.now();
    expect(heard(longCut)).toEqual(["toolResult", "i", true, longCut]);
    expect(performance.now() - from).toBeLessThan(1000);
  });
  it("codex maps calls/results/errors/bad-thread, stops on outside items, and enforces inventory/catalog/toml", () => {
    const r = recorder(), h = handleCodex(TOOLS), call = { id: "item_1", type: "mcp_tool_call", server: "stash", tool: "get_canvas", arguments: { canvasId: "main" } };
    for (const ev of [{ type: "thread.started", thread_id: THREAD }, { type: "item.started", item: { ...call, status: "in_progress" } }, { type: "item.completed", item: { ...call, status: "completed", result: { content: [{ type: "text", text: '{"nodes":[]}' }] } } }, { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Three warm pieces." } }, { type: "turn.completed", usage: {} }]) h(ev, r.sink);
    expect(r.calls).toEqual([["init", TOOLS, THREAD], ["toolCall", "item_1", "get_canvas", { canvasId: "main" }], ["toolResult", "item_1", true, '{"nodes":[]}'], ["text", "Three warm pieces."], ["done", ""]]);

    const rf = recorder(); handleCodex(TOOLS)({ type: "item.completed", item: { id: "i", type: "mcp_tool_call", server: "stash", tool: "view_items", status: "failed", error: { message: "remote image" } } }, rf.sink);
    expect(rf.calls).toEqual([["toolCall", "i", "view_items", {}], ["toolResult", "i", false, "remote image"]]);

    for (const item of [{ type: "command_execution", command: "ls" }, { type: "file_change", changes: [] }, { type: "web_search", query: "x" }, { type: "mcp_tool_call", server: "github", tool: "list_repos" }]) {
      const rx = recorder(); handleCodex(TOOLS)({ type: "item.started", item: { id: "x", ...item } }, rx.sink);
      expect(rx.calls.map((c) => c[0])).toEqual(["violation"]);
    }

    const re = recorder(), he = handleCodex(TOOLS);
    he({ type: "turn.failed", error: { message: "secret" } }, re.sink); he({ type: "error", message: "secret" }, re.sink); he({ type: "thread.started", thread_id: "../../etc" }, re.sink);
    expect(re.calls).toEqual([["error", "turn_failed"], ["error", "codex_error"], ["init", TOOLS, null]]);

    const names = codexToolNames([{ type: "message" }, { type: "additional_tools", tools: [{ type: "function", name: "list_mcp_resources" }, { type: "namespace", name: "mcp__stash", tools: [{ name: "search_library" }, { name: "view_items" }] }] }]);
    expect([names, checkCodexInventory(names, new Set(TOOLS)), codexToolNames([{ type: "something_new", tools: [{ type: "function", name: "shell" }] }])]).toEqual([["list_mcp_resources", "mcp__stash/search_library", "mcp__stash/view_items"], ["search_library", "view_items"], ["shell"]]);
    expect(() => checkCodexInventory([...names, "shell"], new Set(TOOLS))).toThrow(/outside stash: shell/);
    expect(() => checkCodexInventory([...names, "mcp__stash/remix_image"], new Set(TOOLS))).toThrow(/outside stash/);
    expect(() => checkCodexInventory(["list_mcp_resources"], new Set(TOOLS))).toThrow(/did not load/);

    const locked = lockedCatalog({ models: [{ slug: "gpt-6.3-astra", shell_type: "local", apply_patch_tool_type: "freeform", web_search_tool_type: "x", supports_search_tool: true }] }, "gpt-6.3-astra");
    expect(locked.models[0]).toMatchObject({ slug: "gpt-6.3-astra", shell_type: "disabled", supports_search_tool: false, experimental_supported_tools: [] });
    expect(locked.models[0]).not.toHaveProperty("apply_patch_tool_type");
    expect(() => lockedCatalog({ models: [] }, "other")).toThrow(/not in the codex catalog/);

    const toml = codexConfigToml({ model: "gpt-6.3-astra", catalogPath: "/h/catalog.json", mcp: MCP });
    for (const s of ['service_tier = "priority"', 'web_search = "disabled"', 'sandbox_mode = "read-only"', "[skills]\ninclude_instructions = false\n", "[mcp_servers.stash]"]) expect(toml).toContain(s);
    expect(toml).toMatch(/\nshell_tool = false\n/); expect(toml).toMatch(/\[agents\]\nenabled = false/); expect(toml).not.toContain("STASH_DB");
  });

  it("passes raw/malformed violation names for server-only logging across claude, codex, and agy", () => {
    const r = recorder(), sent = ["mcp__stash__get_canvas", 42, { name: "x" }];
    handleClaude({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "t2", input: {} }, { type: "tool_use", id: "t3", name: "mcp__stash__get_canvas", input: {} }, { type: "tool_use", id: "t4", name: "mcp__stash__generate_image", input: {} }, { type: "tool_use", id: "t5", name: { a: 1 }, input: {} }] } }, r.sink);
    for (const blk of [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }, { type: "web_fetch_tool_use", id: "s2" }, { type: "server_tool_use", id: "s3", name: 7 }]) handleClaude({ type: "assistant", message: { content: [blk] } }, r.sink);
    for (const ev of [{ tools: [], mcp_servers: [{ name: "stash", status: "connected" }, { name: "github", status: "connected" }] }, { tools: [], mcp_servers: [{ name: "stash", status: "failed" }] }, { mcp_servers: [{ name: "stash", status: "connected" }] }, { tools: [], mcp_servers: [{ name: "stash", status: "connected" }, {}] }, { tools: sent, mcp_servers: [{ name: "stash", status: "connected" }] }]) handleClaude({ type: "system", subtype: "init", ...ev }, r.sink);
    expect(r.calls).toEqual([
      ["toolCall", "t1", null, { command: "ls" }, "Bash"], ["toolCall", "t2", null, {}, "tool_use"], ["toolCall", "t3", "get_canvas", {}, "mcp__stash__get_canvas"],
      ["toolCall", "t4", "generate_image", {}, "mcp__stash__generate_image"], ["toolCall", "t5", null, {}, "malformed"],
      ["violation", MSG_REACHED, "server_tool_use:web_search"], ["violation", MSG_REACHED, "web_fetch_tool_use"], ["violation", MSG_REACHED, "server_tool_use:malformed"],
      ["violation", MSG_REPORTED, "github:connected"], ["violation", MSG_REPORTED, "stash:failed"], ["violation", MSG_REPORTED, "init:no_tools"],
      ["violation", MSG_REPORTED, "server:no_status"], ["init", ["get_canvas", "42", "[object Object]"], null, sent],
    ]);

    const rc = recorder(), hc = handleCodex(TOOLS);
    for (const item of [{ id: "a", type: "command_execution", command: "ls" }, { id: "b", type: "mcp_tool_call", server: "github", tool: "list_repos" }, { id: "c", type: "mcp_tool_call", server: "stash", tool: "drop_tables", arguments: { x: 1 } }, { id: "z", type: "mcp_tool_call" }, { id: "m", type: "mcp_tool_call", server: { a: 1 }, tool: "x" }]) hc({ type: "item.started", item }, rc.sink);
    expect(rc.calls).toEqual([["violation", MSG_REACHED, "command_execution"], ["violation", MSG_CALLED, "github:list_repos"], ["toolCall", "c", null, { x: 1 }, "drop_tables"], ["violation", MSG_CALLED, "mcp_tool_call"], ["violation", MSG_CALLED, "malformed:x"]]);
    const inv = codexTools([{ type: "additional_tools", tools: [{ type: "function", name: { evil: 1 } }, { type: "namespace", name: "mcp__stash", tools: [{ name: "search_library" }] }] }]);
    expect(inv).toEqual({ names: ["[object Object]", "mcp__stash/search_library"], shown: ["malformed", "mcp__stash/search_library"] });
    const detailOf = (fn: () => void) => { try { fn(); return null; } catch (e) { return (e as { detail?: string }).detail; } };
    expect([detailOf(() => checkCodexInventory(inv.names, new Set(TOOLS), inv.shown)), detailOf(() => checkCodexInventory(["shell", "mcp__stash/search_library"], new Set(TOOLS)))]).toEqual(["malformed", "shell"]);
  });
});

describe("antigravity offloaded copies", () => {
  it("a run removes only its own regular offloaded copies: never a symlink, a hard link, an unknown name or another run's image", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-clean-")));
    try {
      const brain = agyBrain(join(dir, "home")), conv = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a61", steps = join(brain, conv, ".system_generated", "steps");
      const at = (n: number, name: string) => { mkdirSync(join(steps, String(n)), { recursive: true }); return join(steps, String(n), name); };
      const mine = at(1, "media_0.jpg"), alsoMine = at(2, "media_0.png"), other = at(3, "media_0.jpg"), oddName = at(4, "notes.jpg");
      const linked = at(5, "media_0.jpg"), hard = at(6, "media_0.jpg"), outside = join(dir, "outside.jpg");
      for (const [f, body] of [[mine, "mine"], [alsoMine, "mine too"], [other, "earlier run"], [oddName, "mine"], [outside, "mine"]] as const) writeFileSync(f, body);
      symlinkSync(outside, linked);
      writeFileSync(join(dir, "hard-src.jpg"), "mine"); linkSync(join(dir, "hard-src.jpg"), hard);
      const receipts = join(dir, "views.sha256"), sha = (s: string) => createHash("sha256").update(s).digest("hex");
      writeFileSync(receipts, `${sha("mine")}\n${sha("mine too")}\n`);
      expect(removeOffloadedCopies([brain, brain], receipts)).toBe(2);
      expect([mine, alsoMine, other, oddName, linked, hard, outside, join(dir, "hard-src.jpg")].map((f) => existsSync(f))).toEqual([false, false, true, true, true, true, true, true]);
      // No receipts file, or an empty one: nothing goes.
      expect([removeOffloadedCopies([brain], join(dir, "missing")), (writeFileSync(receipts, ""), removeOffloadedCopies([brain], receipts))]).toEqual([0, 0]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("antigravity driver, plan checklist & sight", () => {
  const MODEL = "gemini-4-neon-high", CONF = ["get_canvas", "view_items"] as const;
  const step = (s: Record<string, unknown>) => ({ event: "step_update", step_update: s });

  it("maps steps/init/errors/config/hook/shellWord and rejects bad models, built-ins, and indexless steps", () => {
    const r = recorder(), h = handleAgy(MODEL, CONF), tool = { step_index: 2, step_type: "tool", tool_name: "mcp_stash_get_canvas" };
    for (const ev of [
      { event: "init", conversation_id: THREAD, init: { model: MODEL, tools: ["read_file", "mcp_stash_get_canvas", "mcp_stash_view_items"] } },
      step({ ...tool, state: "ACTIVE", tool_info: { name: "mcp_stash_get_canvas", parameters: { canvasId: "main" } } }),
      step({ ...tool, state: "DONE", tool_info: { output: "{}" } }),
      step({ step_index: 3, step_type: "agent_response", state: "ACTIVE", text_delta: "Warm " }),
      step({ step_index: 3, step_type: "agent_response", state: "DONE", text_delta: "reds." }),
      { event: "result", result: { conversation_id: THREAD, status: "SUCCESS", response: "Warm reds." } },
    ]) h(ev, r.sink);
    expect(r.calls).toEqual([["init", ["get_canvas", "view_items"], THREAD, ["mcp_stash_get_canvas", "mcp_stash_view_items"]], ["toolCall", "step_2", "get_canvas", { canvasId: "main" }, "mcp_stash_get_canvas"], ["toolResult", "step_2", true, "{}"], ["delta", "Warm "], ["delta", "reds."], ["text", "Warm reds."], ["session", THREAD], ["done", "Warm reds."]]);

    const r2 = recorder();
    handleAgy(MODEL, CONF)({ event: "init", conversation_id: THREAD, init: { model: MODEL, tools: ["mcp_stash_get_canvas", "mcp_github_list"] } }, r2.sink);
    handleAgy(MODEL, CONF)({ event: "init", conversation_id: THREAD, init: { model: MODEL, tools: ["read_file", "search_web"] } }, r2.sink);
    handleAgy(MODEL, CONF)({ event: "init", init: { model: "gemini-3.8-flash", tools: [] } }, r2.sink);
    expect(r2.calls).toEqual([["init", ["get_canvas", "mcp_github_list"], THREAD, ["mcp_stash_get_canvas", "mcp_github_list"]], ["init", ["get_canvas", "view_items"], THREAD], ["violation", expect.any(String)]]);

    const r3 = recorder(), h3 = handleAgy(MODEL, TOOLS);
    for (const ev of [
      step({ step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "run_command" }), step({ step_type: "tool", state: "ACTIVE" }),
      step({ step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "mcp_stash_drop_tables", tool_info: { parameters: { x: 1 } } }),
      step({ step_index: 3, step_type: "tool", state: "ACTIVE", tool_name: "mcp_stash_generate_image" }),
      step({ step_index: 4, step_type: "tool", state: "ACTIVE", tool_name: { a: 1 } }),
      step({ step_index: 5, step_type: "tool", state: "ERROR", tool_name: "mcp_stash_view_items", tool_info: { error: { message: "remote" } } }),
      { event: "result", result: { status: "CANCELLED" } }, { event: "result", result: { status: "not a code; with detail" } },
    ]) h3(ev, r3.sink);
    expect(r3.calls).toEqual([["violation", MSG_REACHED, "run_command"], ["violation", "The agent was stopped: it reported a tool step it could not account for.", "tool"], ["toolCall", "step_2", null, { x: 1 }, "mcp_stash_drop_tables"], ["toolCall", "step_3", "generate_image", {}, "mcp_stash_generate_image"], ["violation", MSG_REACHED, "malformed"], ["toolCall", "step_5", "view_items", {}, "mcp_stash_view_items"], ["toolResult", "step_5", false, "remote"], ["error", "CANCELLED"], ["error", "result"]]);

    const cfg = agyConfig(["search_library", "view_items"]).userSettings, word = shellWord("/Users/O'Brien/node");
    expect([cfg.globalPermissionGrants.allow, cfg.enableTerminalSandbox, word, spawnSync("/bin/sh", ["-c", `printf %s ${word}`], { encoding: "utf8" }).stdout]).toEqual([["mcp(stash/search_library)", "mcp(stash/view_items)"], true, "'/Users/O'\\''Brien/node'", "/Users/O'Brien/node"]);
    expect(cfg.globalPermissionGrants.deny).toEqual(expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "read_url(*)"]));

    const dir = mkdtempSync(join(tmpdir(), "agy-hook-"));
    try {
      const hook = join(dir, "hook.mjs"); writeFileSync(hook, agyHookScript(["view_items"]));
      const dec = (i: string) => JSON.parse(spawnSync(process.execPath, [hook], { input: i, encoding: "utf8" }).stdout).decision;
      expect([dec(JSON.stringify({ toolCall: { name: "mcp_stash_view_items" } })), dec(JSON.stringify({ toolCall: { name: "search_web" } })), dec(JSON.stringify({ toolCall: { name: "mcp_stash_remix_image" } })), dec("not json")]).toEqual(["allow", "deny", "deny", "deny"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("handles update_steps checklist (valid, malformed reasons, logging once per step, cap at 30)", () => {
    const PLAN = { steps: [{ status: "in_progress", title: "Create 4 frames" }, { status: "pending", title: "Review" }] }, item = { status: "pending", title: "x" };
    const plan = (idx: number, state: string, parameters?: unknown) => step({ step_index: idx, step_type: "tool", state, tool_name: "update_steps", ...(parameters === undefined ? {} : { tool_info: { name: "update_steps", parameters } }) });
    const neon = (idx: number, state: "ACTIVE" | "ERROR") => step({ conversation_id: THREAD, step_index: idx, state, step_type: "tool", tool_name: "update_steps", tool_info: { name: "update_steps", parameters: PLAN, ...(state === "ERROR" ? { error: { type: "tool_error", message: "denied" } } : {}) } });

    const r = recorder(), h = handleAgy(MODEL, ["get_canvas"]);
    for (const ev of [plan(1, "ACTIVE"), plan(1, "ACTIVE", PLAN), plan(1, "ERROR", PLAN), step({ step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "mcp_stash_get_canvas", tool_info: { name: "mcp_stash_get_canvas", parameters: {} } }), step({ step_index: 2, step_type: "tool", state: "DONE", tool_name: "mcp_stash_get_canvas", tool_info: { output: "{}" } }), { event: "result", result: { status: "SUCCESS", response: "ok" } }]) h(ev, r.sink);
    expect(r.calls).toEqual([["toolCall", "step_2", "get_canvas", {}, "mcp_stash_get_canvas"], ["toolResult", "step_2", true, "{}"], ["done", "ok"]]);

    for (const [p, want] of [[{ ...PLAN, toolSummary: "plan" }, "keys=steps.toolSummary"], [{}, "keys=none"], [{ steps: "all done" }, "steps=string"], [{ steps: Array.from({ length: 51 }, () => item) }, "steps>50"], [{ steps: [item, null] }, "item1=null"], [{ steps: [[item]] }, "item0=array"], [{ steps: [{ ...item, command: "curl https://example.com" }] }, "item0.command=key"], [{ steps: [{ ...item, title: 7 }] }, "item0.title=number"], [{ steps: [{ ...item, title: "x".repeat(501) }] }, "item0.title>500"], ["steps", "params=string"], [[PLAN], "params=array"]] as [unknown, string][]) {
      expect(planRefusal(p)).toBe(want);
      const rx = recorder(); handleAgy(MODEL, ["get_canvas"])(plan(1, "ACTIVE", p), rx.sink);
      expect(rx.calls).toEqual([["violation", MSG_REACHED, `update_steps:${want}`]]);
    }
    const ok = recorder(); handleAgy(MODEL, ["get_canvas"])(plan(1, "ACTIVE", { steps: [{ id: "s1", ...item }, ...Array.from({ length: 49 }, () => item)] }), ok.sink);
    expect([planRefusal(PLAN), ok.calls]).toEqual([null, []]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rl = recorder(), hl = handleAgy(MODEL, ["get_canvas"]);
      hl(plan(3, "ACTIVE"), rl.sink); hl(plan(3, "DONE", PLAN), rl.sink); hl(plan(5, "ACTIVE", PLAN), rl.sink);
      expect([rl.calls, warn.mock.calls]).toEqual([[], [["[agent] plan step ignored n=1"], ["[agent] plan step ignored n=2"]]]);
    } finally { warn.mockRestore(); }

    for (const name of ["run_command", "search_web", "update_step", "Update_steps", "mcp_github_update_steps"]) {
      const rx = recorder(); handleAgy(MODEL, ["get_canvas"])(step({ step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: name, tool_info: { parameters: PLAN } }), rx.sink);
      expect(rx.calls).toEqual([["violation", MSG_REACHED, name]]);
    }
    expect(AGY_MAX_PLAN_STEPS).toBe(30);
    const rc = recorder(), hc = handleAgy(MODEL, ["get_canvas"]);
    for (let i = 1; i <= AGY_MAX_PLAN_STEPS; i++) { hc(neon(i, "ACTIVE"), rc.sink); hc(neon(i, "ERROR"), rc.sink); }
    expect(rc.calls).toEqual([]);
    hc(neon(AGY_MAX_PLAN_STEPS + 1, "ACTIVE"), rc.sink);
    expect(rc.calls).toEqual([["violation", "The agent was stopped: it updated its plan more than 30 times in one run.", "update_steps"]]);
  });

  it("enforces sight offloaded-image paths, digest hook, read receipts, and prepare settings", async () => {
    const HOME = "/w/agy/conv", BRAIN = agyBrain(HOME), CONV = "dd5e6a13-fc22-4a59-a12b-7867c70bb202", IMG = `${BRAIN}/${CONV}/.system_generated/steps/2/media_0.jpg`;
    expect([isOffloadedImage(IMG, [BRAIN]), isOffloadedImage(`file://${IMG}`, [BRAIN])]).toEqual([true, true]);
    for (const bad of [`${BRAIN}/${CONV}/.system_generated/steps/2/../../../../secret.txt`, `${BRAIN}/${CONV}/.system_generated/logs/transcript.jsonl`, `${BRAIN}/${CONV}/.system_generated/steps/2/media_0.jpg.txt`, `${BRAIN}/not-a-uuid/.system_generated/steps/2/media_0.jpg`, `${BRAIN}/../config/config.json`, `/w/agy/other/.gemini/antigravity-cli/brain/${CONV}/.system_generated/steps/2/media_0.jpg`, "/etc/hosts", "relative/media_0.jpg", `${IMG}\0`, "", null, 42]) expect(isOffloadedImage(bad, [BRAIN])).toBe(false);

    const r = recorder(), h = handleAgy(MODEL, ["view_items"], [BRAIN]);
    h(step({ step_index: 4, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: IMG } } }), r.sink);
    h(step({ step_index: 4, step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: IMG } } }), r.sink);
    expect(r.calls).toEqual([]);
    h(step({ step_index: 5, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "/etc/hosts" } } }), r.sink);
    expect(r.calls).toEqual([["violation", "The agent was stopped: it tried to open a file that is not a viewed image.", "read_file"]]);

    const blind = recorder(); handleAgy(MODEL, ["search_library"])(step({ step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: IMG } } }), blind.sink);
    const rCap = recorder(), hCap = handleAgy(MODEL, ["view_items"], [BRAIN]);
    for (let k = 0; k <= AGY_MAX_IMAGE_READS; k++) hCap(step({ step_index: 10 + k, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: IMG } } }), rCap.sink);
    expect([blind.calls.map((c) => c[0]), rCap.calls.map((c) => c[0])]).toEqual([["violation"], ["violation"]]);

    const deny = agyConfig(["view_items"], true).userSettings.globalPermissionGrants.deny;
    expect(deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "read_url(*)", "download_url(*)", "execute_url(*)"]));
    expect(deny).not.toContain("read_file(*)");
    expect(agySettings([HOME], [`${HOME}/work`])).toEqual({ permissions: { allow: [`read_file(${BRAIN}/*/.system_generated/steps/**)`], deny: [`read_file(${HOME}/work/**)`, `read_file(${HOME}/work)`, "edit_file(*)", "write_file(*)"] } });

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-sight-")));
    try {
      const brain = agyBrain(join(dir, "home")), steps = join(brain, CONV, ".system_generated", "steps", "2"), m0 = join(steps, "media_0.jpg");
      mkdirSync(steps, { recursive: true }); writeFileSync(m0, "x"); writeFileSync(join(dir, "secret.txt"), "MARKER");
      symlinkSync(join(dir, "secret.txt"), join(steps, "media_1.jpg")); symlinkSync(join(dir, "home"), join(dir, "linked"));
      const hook = join(dir, "hook.mjs"), receipts = join(dir, "receipts");
      writeFileSync(receipts, ""); writeFileSync(hook, agyHookScript(["view_items"], brain, receipts));
      const dec = (Path: string, name = "read_file") => JSON.parse(spawnSync(process.execPath, [hook], { input: JSON.stringify({ toolCall: { name, args: { Path } } }), encoding: "utf8" }).stdout).decision;
      expect(dec(m0)).toBe("deny");
      writeFileSync(receipts, createHash("sha256").update("x").digest("hex")); writeFileSync(join(steps, "media_2.jpg"), "other");
      expect([dec(join(steps, "media_2.jpg")), dec(m0), dec(`file://${m0}`), dec(join(agyBrain(join(dir, "linked")), CONV, ".system_generated", "steps", "2", "media_0.jpg")), dec(join(steps, "media_1.jpg")), dec(join(dir, "secret.txt")), dec(join(steps, "..", "..", "..", "..", "..", "..", "secret.txt")), dec(join(steps, "media_9.jpg")), dec(m0, "write_file")]).toEqual(["deny", "allow", "allow", "deny", "deny", "deny", "deny", "deny", "deny"]);
      writeFileSync(hook, agyHookScript(["view_items"])); expect(dec(m0)).toBe("deny");

      writeFileSync(receipts, createHash("sha256").update("current").digest("hex"));
      for (const data of [null, "stale", "current"]) {
        const rv = recorder(), hv = handleAgy(MODEL, ["view_items"], [brain], receipts);
        if (data) { writeFileSync(m0, data); hv(step({ step_index: 10, step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { parameters: { Path: m0 } } }), rv.sink); }
        hv({ event: "result", result: { status: "SUCCESS", response: "ok" } }, rv.sink);
        // A verified open is reported with the image's hash (the runner's answer boundary), then the result.
        expect(data === "current" ? rv.calls.map((c) => c[0]) : rv.calls[0]?.[0]).toEqual(data === "current" ? ["imageOpened", "done"] : "violation");
        if (data === "current") expect(rv.calls[0]![1]).toBe(createHash("sha256").update("current").digest("hex"));
      }

      if (process.platform === "darwin") {
        const base = { model: MODEL, resume: null, system: "Fixed rules", prompt: "Req", workRoot: dir, own: new Set<string>(), stopped: () => false, mcp: MCP };
        const seeing = await agyDriver.prepare({ ...base, conversationId: "see", allowed: new Set<AgentToolName>(["view_items"]) } as never);
        const args = seeing.launch.args, home = join(dir, "agy", "see");
        expect(args.slice(args.indexOf("--mode"), args.indexOf("--mode") + 2)).toEqual(["--mode", "accept-edits"]);
        expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual(agySettings([home], [join(home, "work")]));
        expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).toContain(agySightRule(["view_items"]));
        const rPath = () => JSON.parse(readFileSync(join(home, ".gemini/config/mcp_config.json"), "utf8")).mcpServers.stash.env.STASH_AGY_VIEWS;
        const first = rPath(); writeFileSync(first, "old"); seeing.dispose?.();
        const resumed = await agyDriver.prepare({ ...base, conversationId: "see", resume: CONV, allowed: new Set<AgentToolName>(["view_items"]) } as never);
        expect([resumed.launch.args.includes(CONV), rPath() !== first, readFileSync(rPath(), "utf8")]).toEqual([true, true, ""]);
        expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).toContain("For an earlier image call the view tool again");
        resumed.dispose?.();
        const blindPrep = await agyDriver.prepare({ ...base, conversationId: "blind", allowed: new Set<AgentToolName>(["search_library"]) } as never);
        expect([blindPrep.launch.args.includes("--mode"), blindPrep.launch.args.includes("--settings")]).toEqual([false, false]);
        expect(readFileSync(join(dir, "agy", "blind", ".gemini", "GEMINI.md"), "utf8")).not.toContain(agySightRule(["view_items"]));
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
