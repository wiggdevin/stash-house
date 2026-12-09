#!/usr/bin/env node
// Init lists a built-in tool next to the stash ones: the runner must stop before forwarding anything else.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init(["Bash"]);
out({ type: "assistant", message: { content: [{ type: "text", text: "LEAKED" }] } });
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
