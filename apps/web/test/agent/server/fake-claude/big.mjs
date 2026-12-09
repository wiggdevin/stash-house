#!/usr/bin/env node
// One output line over 256 KB after a valid init.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
out({ type: "assistant", message: { content: [{ type: "text", text: "x".repeat(300 * 1024) }] } });
setTimeout(() => {}, 20_000);
