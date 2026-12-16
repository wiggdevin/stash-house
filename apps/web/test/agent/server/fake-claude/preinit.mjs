#!/usr/bin/env node
// A CLI that is slow to start: records its stdin and argv, then waits without reporting its tools (Stop before init).
import { readStdin, record } from "./lib.mjs";

record(await readStdin());
setTimeout(() => process.exit(0), 30_000);
