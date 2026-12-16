#!/usr/bin/env node
// ENG-865: a fake `codex` with a stash-only inventory whose `exec` turn refuses in the stream. The case comes from the
// prompt on stdin: case-other-server (a name with a newline and control characters), case-malformed (a non-string
// tool), case-item (a shell command item). Each must stop the turn with tool_violation and log the name only.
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
  out({ type: "thread.started", thread_id: THREAD });
  const item = stdin.includes("case-other-server")
    ? { id: "i1", type: "mcp_tool_call", server: "github", tool: "list\nrepos\u001b[31m", arguments: { q: "INPUT_MARKER_865" } }
    : stdin.includes("case-malformed")
      ? { id: "i1", type: "mcp_tool_call", server: "stash", tool: { evil: "INPUT_MARKER_865" }, arguments: {} }
      : { id: "i1", type: "command_execution", command: "echo INPUT_MARKER_865" };
  out({ type: "item.started", item });
  out({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "LEAKED" } });
  out({ type: "turn.completed", usage: {} });
  setTimeout(() => {}, 20_000);
} else {
  process.exit(2);
}
