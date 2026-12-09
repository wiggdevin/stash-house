#!/usr/bin/env node
// Asks for more tool calls than AGENT_MAX_TOOL_CALLS allows (audit #5); the runner must stop it.
import { init, out, readStdin, record, SESSION } from "./lib.mjs";

record(await readStdin());
init();
for (let i = 0; i < 70; i++) {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${i}`, name: "mcp__stash__search_library", input: { q: "x" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: [{ type: "text", text: "{}" }] }] } });
}
out({ type: "result", subtype: "success", is_error: false, result: "done", session_id: SESSION });
