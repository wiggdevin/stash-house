#!/usr/bin/env node
// Reports its tools, then waits (busy, abort, timeout and run-tied generation tests).
import { init, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
setTimeout(() => process.exit(0), 30_000);
