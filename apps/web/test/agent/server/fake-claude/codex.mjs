#!/usr/bin/env node
// A fake `codex` (no network, no model): `debug models` prints a catalog, `debug prompt-input` prints a stash-only
// inventory, `exec` records its argv and stdin to codex-runs.jsonl in its cwd and prints one turn with a search_library call.
import { appendFileSync } from "node:fs";
import { readStdin } from "./lib.mjs";

const THREAD = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

if (args[0] === "debug" && args[1] === "models") {
  out({ models: [{ slug: "gpt-6.3-astra", shell_type: "local", apply_patch_tool_type: "freeform", supports_search_tool: true }] });
} else if (args[0] === "debug" && args[1] === "prompt-input") {
  const tools = ["search_library", "get_item", "view_items"].map((name) => ({ name }));
  out([{ type: "additional_tools", tools: [{ type: "function", name: "list_mcp_resources" }, { type: "namespace", name: "mcp__stash", tools }] }]);
} else if (args[0] === "exec") {
  const stdin = await readStdin();
  appendFileSync("codex-runs.jsonl", JSON.stringify({ argv: args, stdin }) + "\n");
  const call = { id: "item_1", type: "mcp_tool_call", server: "stash", tool: "search_library", arguments: { q: "blue" } };
  out({ type: "thread.started", thread_id: THREAD });
  out({ type: "turn.started" });
  out({ type: "item.started", item: { ...call, status: "in_progress" } });
  out({ type: "item.completed", item: { ...call, status: "completed", result: { content: [{ type: "text", text: '{"total":0,"items":[]}' }] } } });
  out({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Codex answer." } });
  out({ type: "turn.completed", usage: {} });
} else {
  process.exit(2);
}
