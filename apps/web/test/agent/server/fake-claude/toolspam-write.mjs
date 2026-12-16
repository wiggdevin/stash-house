#!/usr/bin/env node
// toolspam.mjs with one write: call number N (1-based, from "write-at:N" in the message) is search_web_references (a
// write to the runner), every other call is search_library. 61 calls in all, one past AGENT_MAX_TOOL_CALLS.
import { init, out, readStdin, record, SESSION } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
const at = Number(/write-at:(\d+)/.exec(stdin)?.[1] ?? 0);
init(["mcp__stash__search_web_references"]);
for (let i = 1; i <= 61; i++) {
  const name = i === at ? "search_web_references" : "search_library";
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${i}`, name: `mcp__stash__${name}`, input: { q: "x" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: [{ type: "text", text: "{}" }] }] } });
}
out({ type: "result", subtype: "success", is_error: false, result: "done", session_id: SESSION });
