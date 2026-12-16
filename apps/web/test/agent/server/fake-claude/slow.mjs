#!/usr/bin/env node
// Reports its tools, then waits (busy, abort, timeout and run-tied generation tests). A message with "after a call"
// first makes one search_library call; "slow.ready" in the cwd marks that the partial reply was sent.
import { writeFileSync } from "node:fs";
import { init, out, readStdin, record } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
init();
if (stdin.includes("after a call")) {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__stash__search_library", input: { query: "red" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[]" }] } });
}
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A partial " } } });
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reply." } } });
writeFileSync("slow.ready", "1");
setTimeout(() => process.exit(0), 30_000);
