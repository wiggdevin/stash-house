#!/usr/bin/env node
// ENG-865: a good init, then a tool_use block named Bash (as in benchmark run n11a p3-a2). The runner must stop with
// tool_violation, log the name, and never log or forward the input.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "echo INPUT_MARKER_865" } }] } });
out({ type: "assistant", message: { content: [{ type: "text", text: "LEAKED" }] } });
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
