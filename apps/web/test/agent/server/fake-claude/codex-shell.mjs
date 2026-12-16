#!/usr/bin/env node
// ENG-865: a fake `codex` whose inventory offers a built-in shell next to the stash tools. The run must refuse it in
// prepare (spawn_failed, unchanged) and log the tool's name; `exec` must never run.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

if (args[0] === "debug" && args[1] === "models") {
  out({ models: [{ slug: "gpt-6.3-astra", shell_type: "local", apply_patch_tool_type: "freeform", supports_search_tool: true }] });
} else if (args[0] === "debug" && args[1] === "prompt-input") {
  const tools = ["search_library", "get_item"].map((name) => ({ name }));
  out([{ type: "additional_tools", tools: [{ type: "function", name: "shell" }, { type: "namespace", name: "mcp__stash", tools }] }]);
} else if (args[0] === "exec") {
  appendFileSync("codex-shell-exec.jsonl", "LEAKED\n");
  process.exit(1);
} else {
  process.exit(2);
}
