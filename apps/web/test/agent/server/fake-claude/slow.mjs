#!/usr/bin/env node
// Reports its tools, then waits (busy, abort, timeout and run-tied generation tests).
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A partial " } } });
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reply." } } });
setTimeout(() => process.exit(0), 30_000);
