#!/usr/bin/env node
// Exits non-zero without a result.
import { readStdin, record } from "./lib.mjs";

record(await readStdin());
process.exit(3);
