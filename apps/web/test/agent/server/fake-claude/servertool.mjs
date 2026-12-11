#!/usr/bin/env node
// ENG-865: a good init, then a server-side tool block (web_search). The runner must stop and log the block and name.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
out({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "INPUT_MARKER_865" } }] } });
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
