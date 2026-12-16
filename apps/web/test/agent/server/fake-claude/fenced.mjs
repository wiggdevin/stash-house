#!/usr/bin/env node
// M17 parallel runs: behaves like claude for one scripted turn. Starts the stash MCP server exactly as --mcp-config
// says, reports the tools it really lists, with a session id of its own (two runs never share one). The message is a
// JSON script: {"hold": "<file>", "bare": [name, ...], "calls": [[name, input], ...], "answer": "...", "linger": <ms>}. With "hold" it prints
// "holding", writes "<file>.at" (the test's barrier: the runner holds text that comes before a tool call) and waits
// until that file exists, then makes the calls through the MCP server. With
// "linger" it stays up that long after its result (a CLI still saving its session). With "descendant":
// {"pidFile", "termDelay"} it first starts a process in its own group that outlives it: on SIGTERM that process
// exits after termDelay ms, or never ("ignore": only SIGKILL ends it). It writes its pid to pidFile. No model is involved.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { mcpConfig, out, readStdin, record } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
// The message is the text after the prompt's last "<owner>'s message: " line, up to the awareness block if one follows.
const MARK = "'s message: ";
const script = JSON.parse(stdin.slice(stdin.lastIndexOf(MARK) + MARK.length).split("\n\n<untrusted_context>")[0]);
const SESSION = randomUUID();
const { command, args, env } = mcpConfig().mcpServers.stash;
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

if (script.descendant) {
  const { pidFile, termDelay } = script.descendant;
  const onTerm = termDelay === "ignore" ? "()=>{}" : `()=>setTimeout(()=>process.exit(0),${Number(termDelay)})`;
  const code = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on("SIGTERM",${onTerm});setInterval(()=>{},1000);`;
  spawn(process.execPath, ["-e", code], { stdio: "ignore" }).unref();
  while (!existsSync(pidFile)) await sleep(10);
}
if (script.hold) {
  out({ type: "assistant", message: { content: [{ type: "text", text: "holding" }] } });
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
for (const [name, input] of script.calls ?? []) {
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
