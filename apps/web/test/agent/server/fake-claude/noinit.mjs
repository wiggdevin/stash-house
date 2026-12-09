#!/usr/bin/env node
// Talks before reporting its tools: fail closed.
import { out, readStdin, record } from "./lib.mjs";

record(await readStdin());
out({ type: "assistant", message: { content: [{ type: "text", text: "LEAKED" }] } });
out({ type: "result", subtype: "success", result: "LEAKED" });
