#!/usr/bin/env node
// Lane 8 stand-in for a CLI that records its own process, as the real fake CLI does first, and then never starts an
// MCP server: a start that hangs, up to its bound. Used only by the orphan cleanup tests.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { recordOf } from "./lane8-identity.mjs";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const script = JSON.parse(readFileSync(/lane8-script:(\S+?\.json)/.exec(Buffer.concat(chunks).toString("utf8"))[1], "utf8"));
writeFileSync(`${script.pids}.tmp`, JSON.stringify({ cli: recordOf(process.pid) }));
renameSync(`${script.pids}.tmp`, script.pids);
// It hangs, but never past its bound (the script's holdMs, 60 s by default): a teardown that never comes leaves no process.
setTimeout(() => process.exit(0), Number.isFinite(script.holdMs) ? script.holdMs : 60_000);
