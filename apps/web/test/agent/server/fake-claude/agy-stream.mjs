#!/usr/bin/env node
// ENG-865: a fake Antigravity CLI. Init echoes the chosen model with built-ins only; then one tool step chosen by the
// prompt on stdin: case-control (a built-in name with a newline and a control character), case-malformed (a non-string
// tool name), case-unknown (a stash-prefixed tool that is not a stash tool). Each must stop with tool_violation.
import { readStdin } from "./lib.mjs";

const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const stdin = await readStdin();
out({ event: "init", conversation_id: "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5c", init: { model, tools: ["read_file"] } });
const tool_name = stdin.includes("case-control") ? "run_command\n\u0007x" : stdin.includes("case-malformed") ? { evil: "INPUT_MARKER_865" } : "mcp_stash_drop_tables";
out({ event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name, tool_info: { parameters: { q: "INPUT_MARKER_865" } } } });
out({ event: "result", result: { status: "SUCCESS", response: "LEAKED" } });
setTimeout(() => {}, 20_000);
