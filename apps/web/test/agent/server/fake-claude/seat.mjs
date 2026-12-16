#!/usr/bin/env node
// Spec 2B design loop seats: fenced.mjs, but the message (the loop brief) is a JSON map of scripts by seat and round,
// {"s1r1": <script>, "s2r1": ..., ...}; the seat and round come from STASH_AGENT_SEAT in the stash MCP server's env.
// A script is fenced.mjs's, plus "pids": <file> (writes "<cli pid> <mcp server pid>" there), "crash": true (exits 3
// without a result) and "guarded": {code, args, ready} (runs `node -e code ...args` with the MCP env, as Codex and agy
// run the guarded stash server, waits for the file `ready`, then SIGKILLs the guard, as a kill of the CLI's group on
// Stop or timeout does: the guard cannot end the server's own group any more). A missing script answers "Note: (seat n round r)". Without STASH_AGENT_SEAT the message is one
// script, as in fenced.mjs. "corrective": <script> is what the runner's corrective attempt (a --resume whose turn is the
// driver's corrective text) runs; the first attempt stores it under its session id. No model is involved.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { mcpConfig, out, readStdin, record } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
// The message is the text after the prompt's last "<owner>'s message: " line, up to the awareness block if one follows.
const MARK = "'s message: ";
// Round 2 and later the turn is the runner's round task, then "The brief: " and the brief.
const turn = stdin.slice(stdin.lastIndexOf(MARK) + MARK.length).split("\n\n<untrusted_context>")[0];
const BRIEF = "The brief: ";
const resumeAt = process.argv.indexOf("--resume");
const correctiveFile = (id) => join(tmpdir(), `seat-corrective-${id}.json`);
const corrective = resumeAt > 0 && stdin.includes("failed only because of their names");
const scripts = corrective ? null : JSON.parse(turn.includes(BRIEF) ? turn.slice(turn.lastIndexOf(BRIEF) + BRIEF.length) : turn);
const SESSION = corrective ? process.argv[resumeAt + 1] : randomUUID();
const { command, args, env } = mcpConfig().mcpServers.stash;
// Not a seat (a broad chat in the same test): the message is the script itself, as in fenced.mjs.
const seat = env.STASH_AGENT_SEAT ? JSON.parse(env.STASH_AGENT_SEAT) : null;
const stored = corrective ? JSON.parse(readFileSync(correctiveFile(SESSION), "utf8")) : null;
if (corrective) rmSync(correctiveFile(SESSION), { force: true });
const script = corrective ? stored : !seat ? scripts : scripts[`s${seat.seat}r${seat.round}`] ?? { answer: `Note: (seat ${seat.seat} round ${seat.round})` };
const server = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
let nextId = 1;
createInterface({ input: server.stdout }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const p = pending.get(msg.id);
  if (p) {
    pending.delete(msg.id);
    msg.error ? p.resolve({ isError: true, content: [{ type: "text", text: msg.error.message }] }) : p.resolve(msg.result);
  }
});
const rpc = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const { tools } = await rpc("tools/list", {});
out({ type: "system", subtype: "init", session_id: SESSION, tools: tools.map((t) => `mcp__stash__${t.name}`), mcp_servers: [{ name: "stash", status: "connected" }] });

if (script.corrective) writeFileSync(correctiveFile(SESSION), JSON.stringify(script.corrective));
if (script.pids) writeFileSync(script.pids, `${process.pid} ${server.pid}`);
// "seatFile": writes the seat setting the MCP server got (STASH_AGENT_SEAT) there.
if (script.seatFile) writeFileSync(script.seatFile, env.STASH_AGENT_SEAT ?? "");
if (script.crash) process.exit(3);
if (script.guarded) {
  const guard = spawn(process.execPath, ["-e", script.guarded.code, ...script.guarded.args], { env, stdio: ["pipe", "ignore", "inherit"] });
  while (!existsSync(script.guarded.ready)) await sleep(10);
  guard.kill("SIGKILL");
}
if (script.descendant) {
  const { pidFile, termDelay } = script.descendant;
  const onTerm = termDelay === "ignore" ? "()=>{}" : `()=>setTimeout(()=>process.exit(0),${Number(termDelay)})`;
  const code = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on("SIGTERM",${onTerm});setInterval(()=>{},1000);`;
  spawn(process.execPath, ["-e", code], { stdio: "ignore" }).unref();
  while (!existsSync(pidFile)) await sleep(10);
}
if (script.hold) {
  out({ type: "assistant", message: { content: [{ type: "text", text: "holding" }] } });
  // The runner holds text that comes before a tool call (Spec 1 fix batch 3): "<hold>.at" is the test's barrier.
  writeFileSync(`${script.hold}.at`, "1");
  while (!existsSync(script.hold)) await sleep(25);
}
// "bare": names sent as they are (a model slip without the mcp__stash__ prefix), each refused by the CLI itself.
for (const [i, name] of (script.bare ?? []).entries()) {
  const id = `toolu_bare${i}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>` }] } });
}
let n = 0;
// "$peer" in a call's input is the peer frame the round turn names ("read_site with frameId <id>").
const peerFrame = /read_site with frameId (\S+)/.exec(stdin)?.[1] ?? "";
for (const [name, raw] of script.calls ?? []) {
  const input = JSON.parse(JSON.stringify(raw).replaceAll('"$peer"', JSON.stringify(peerFrame)));
  const id = `toolu_${++n}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash__${name}`, input }] } });
  const result = await rpc("tools/call", { name, arguments: input });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !!result.isError, content: result.content }] } });
}
const answer = script.answer ?? "Done.";
out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: SESSION });
if (script.linger) await sleep(script.linger);
server.stdin.end();
