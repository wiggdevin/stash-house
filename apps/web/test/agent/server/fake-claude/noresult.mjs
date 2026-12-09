#!/usr/bin/env node
// Reports its tools and some text, then exits 0 without a result event: a truncated run.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
out({ type: "assistant", message: { content: [{ type: "text", text: "Half an answer" }] } });
