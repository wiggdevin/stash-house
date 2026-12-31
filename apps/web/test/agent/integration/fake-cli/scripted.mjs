#!/usr/bin/env node
// Lane 8 fake Claude CLI for the cross-feature integration tests. It speaks the stream-json protocol the runner reads,
// starts the real Stash MCP server from --mcp-config, and runs the tool calls listed in a JSON script file whose path
// the test puts in the chat message as `lane8-script:<path>.json`. Script fields:
//   calls:   [[toolName, input], ...] run in order through the real MCP server (tools/call); an input may refer to
//            earlier results with {"$ref": "<call index>.<path>"} and {"$each": [...], "skipMissing": true}
//   results: file that receives one JSON line per call: {name, input, isError, text}
//   pids:    file that receives {"cli": {pid, start, run}} as soon as the script is read and {"cli", "mcp": {pid, start}}
//            the moment the MCP server is spawned (start: the OS start time, ./lane8-identity.mjs; run: the run id in
//            --mcp-config), so no child of the CLI ever runs unrecorded and a later check can tell each recorded
//            process from another that reuses its pid
//   hold:    path; after the calls the CLI writes `${hold}.at` and waits until `${hold}` exists, then finishes
//   holdMs:  how long the hold may last (default 60 s); past it the CLI writes `${hold}.timeout`, reports an error
//            result and exits, so a test that never releases it cannot leave the CLI behind
//   answer:  final assistant text
// The CLI never contacts a model or the network; every write goes through the MCP server to the test's API routes.
// It never outlives its run: on SIGTERM, SIGINT or SIGHUP, when its parent (the runner's process) goes away, at the end
// of its lifetime, or on any exit, it stops its MCP server first. The runner starts it as a process-group leader, so the
// server shares its group.
//
// Its parent is the process its launcher names, never whatever process.ppid is when this module runs: a parent that died
// while the CLI was still starting (before this module was evaluated) has already handed it to another process, and
// that one would pass for the parent forever. The launcher names it in LANE8_PARENT_PID; the runner passes no
// environment of its own to the CLI, so for runner launches it is the pid the test process wrote next to its copy of
// this file (`<file>.parent`, see installCli in ../harness.ts). With neither, the CLI exits at once. It checks the parent
// before doing anything else and every 200 ms after, and it lives at most LANE8_LIFETIME_MS (120 s by default) counted
// from its own process start, start-up included, so no stage (an MCP server that never answers included) can keep it.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { recordOf } from "./lane8-identity.mjs";

const SESSION = "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The longest the CLI lives unless its launcher sets LANE8_LIFETIME_MS: past every test that runs it (120 s at most). */
const LIFETIME_MS = 120_000;
/** A positive decimal integer as written (no sign, no leading zero), else null. */
const count = (text) => (typeof text === "string" && /^[1-9]\d{0,15}$/.test(text.trim()) && Number.isSafeInteger(Number(text)) ? Number(text) : null);
/** The pid of the process that started this CLI, as its launcher named it; null when it named none. */
function expectedParent() {
  if (process.env.LANE8_PARENT_PID !== undefined) return count(process.env.LANE8_PARENT_PID);
  try { return count(readFileSync(`${fileURLToPath(import.meta.url)}.parent`, "utf8")); } catch { return null; }
}
const parent = expectedParent();
const lifetimeMs = count(process.env.LANE8_LIFETIME_MS) ?? LIFETIME_MS;
/** Says why it stops, on stderr, synchronously (an exit right after cannot lose it). */
const say = (why) => { try { writeSync(2, `lane8 scripted CLI: ${why}\n`); } catch { /* no stderr */ } };
// Before anything else: a parent that is already gone, or one nobody named, ends the CLI before it reads or starts anything.
const orphaned = () => parent === null || process.ppid !== parent;
if (orphaned()) {
  say(parent === null ? "no LANE8_PARENT_PID and no parent file: nobody to serve" : `parent ${parent} is gone (parent now ${process.ppid})`);
  process.exit(parent === null ? 6 : 5);
}
let server = null, serverGone = Promise.resolve(), quitting = false;
/** Stops the MCP server (SIGTERM, then the exit hook's SIGKILL after a second at most) and exits. Never returns. */
async function quit(code) {
  if (!quitting) {
    quitting = true;
    if (server) { try { server.stdin.end(); server.kill("SIGTERM"); } catch { /* gone */ } }
    await Promise.race([serverGone, sleep(1000)]);
    process.exit(code);
  }
  return new Promise(() => {});
}
// Last resort for every way out, an uncaught error included: the server never outlives the CLI.
process.on("exit", () => { if (server && server.exitCode === null && server.signalCode === null) try { server.kill("SIGKILL"); } catch { /* gone */ } });
for (const [sig, n] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]]) process.on(sig, () => void quit(128 + n));
// The process that started the run went away (the CLI was re-parented): nothing will ever read this run again.
setInterval(() => { if (orphaned()) { say(`parent ${parent} is gone`); void quit(5); } }, 200).unref();
// The whole lifetime, counted from the process start (so time spent before this module ran counts too).
setTimeout(() => {
  say(`lifetime of ${lifetimeMs} ms is over`);
  out({ type: "result", subtype: "error_during_execution", is_error: true, result: "The lane 8 scripted CLI ran past its lifetime.", session_id: SESSION });
  void quit(7);
}, Math.max(0, lifetimeMs - process.uptime() * 1000)).unref();

const chunks = [];
for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
const stdin = Buffer.concat(chunks).toString("utf8");
const match = /lane8-script:(\S+?\.json)/.exec(stdin);
if (!match) { out({ type: "result", subtype: "error", is_error: true, session_id: SESSION }); process.exit(4); }
const script = JSON.parse(readFileSync(match[1], "utf8"));

const cfg = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]).mcpServers.stash;
// Written whole (a temp file, then rename), so a reader never sees half a record. The CLI's own record also names the
// run it serves (the run id the runner gave its MCP server), which its --mcp-config argument carries for as long as it runs.
const writeRecords = (records) => { if (script.pids) { writeFileSync(`${script.pids}.tmp`, JSON.stringify(records)); renameSync(`${script.pids}.tmp`, script.pids); } };
const self = { ...recordOf(process.pid), run: typeof cfg.env?.STASH_AGENT_RUN === "string" ? cfg.env.STASH_AGENT_RUN : null };
writeRecords({ cli: self });

server = spawn(cfg.command, cfg.args, { env: cfg.env, stdio: ["pipe", "pipe", "inherit"] });
writeRecords(server.pid ? { cli: self, mcp: recordOf(server.pid) } : { cli: self });
serverGone = new Promise((r) => server.once("exit", r));
const pending = new Map();
let nextId = 1;
createInterface({ input: server.stdout }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.error) p.resolve({ isError: true, content: [{ type: "text", text: msg.error.message }] });
  else p.resolve(msg.result);
});
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, { resolve });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lane8-fake-claude", version: "0" } });
server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const { tools } = await rpc("tools/list", {});
out({ type: "system", subtype: "init", session_id: SESSION, tools: tools.map((t) => `mcp__stash__${t.name}`), mcp_servers: [{ name: "stash", status: "connected" }] });

// Later inputs may use earlier results, the way a model reads a tool result before its next call:
//   {"$ref": "<call index>.<dot path>"} is replaced by that value of call <index>'s JSON result (missing if it failed);
//   {"$each": [...], "skipMissing": true} becomes the list with every entry that holds a missing $ref left out.
const MISSING = Symbol("missing");
const parsed = [];
const toJson = (text) => { try { return JSON.parse(text.replace(/^\[untrusted[^\]]*\]\n?/, "")); } catch { return null; } };
function resolveRef(ref) {
  const [head, ...path] = String(ref).split(".");
  let v = parsed[Number(head)];
  if (!v || v.isError || v.json === null) return MISSING;
  v = v.json;
  for (const k of path) { if (v === null || typeof v !== "object" || !(k in v)) return MISSING; v = v[k]; }
  return v;
}
function resolve(value) {
  if (Array.isArray(value)) return value.map(resolve);
  if (!value || typeof value !== "object") return value;
  if (typeof value.$ref === "string") return resolveRef(value.$ref);
  if (Array.isArray(value.$each)) {
    const items = value.$each.map(resolve);
    return value.skipMissing ? items.filter((x) => !holdsMissing(x)) : items;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
}
const holdsMissing = (v) => v === MISSING || (Array.isArray(v) ? v.some(holdsMissing) : v && typeof v === "object" ? Object.values(v).some(holdsMissing) : false);
const strip = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (x === MISSING ? undefined : x)));

let n = 0;
for (const [name, raw] of script.calls ?? []) {
  const id = `toolu_${++n}`;
  const input = strip(resolve(raw));
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash__${name}`, input }] } });
  const result = await rpc("tools/call", { name, arguments: input });
  const text = (result.content ?? []).map((c) => (c && c.type === "text" ? c.text : "")).join("\n");
  parsed.push({ isError: !!result.isError, json: result.isError ? null : toJson((result.content ?? []).find((c) => c?.type === "text")?.text ?? "") /* a later block is a note */ });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(result.isError ? { is_error: true } : {}), content: result.content }] } });
  if (script.results) appendFileSync(script.results, JSON.stringify({ name, input, isError: !!result.isError, text }) + "\n");
}

if (script.hold) {
  writeFileSync(`${script.hold}.at`, "1");
  const until = Date.now() + (Number.isFinite(script.holdMs) ? script.holdMs : 60_000);
  while (!existsSync(script.hold)) {
    if (Date.now() > until) {
      writeFileSync(`${script.hold}.timeout`, "1");
      out({ type: "result", subtype: "error_during_execution", is_error: true, result: "The lane 8 scripted CLI was never released.", session_id: SESSION });
      await quit(3);
    }
    await sleep(20);
  }
}
const answer = script.answer ?? "Done.";
out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: SESSION });
server.stdin.end();
