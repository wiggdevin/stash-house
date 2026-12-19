#!/usr/bin/env node
// Lane 8 fake Claude CLI for the cross-feature integration tests. It speaks the stream-json protocol the runner reads,
// starts the real Stash MCP server from --mcp-config, and runs the tool calls listed in a JSON script file whose path
// the test puts in the chat message as `lane8-script:<path>.json`. Script fields:
//   calls:   [[toolName, input], ...] run in order through the real MCP server (tools/call)
//   results: file that receives one JSON line per call: {name, isError, text}
//   pids:    file that receives "<cli pid> <mcp pid>"
//   hold:    path; after the calls the CLI writes `${hold}.at` and waits until `${hold}` exists, then finishes
//   answer:  final assistant text
// The CLI never contacts a model or the network; every write goes through the MCP server to the test's API routes.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const SESSION = "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chunks = [];
for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
const stdin = Buffer.concat(chunks).toString("utf8");
const match = /lane8-script:(\S+?\.json)/.exec(stdin);
if (!match) { out({ type: "result", subtype: "error", is_error: true, session_id: SESSION }); process.exit(4); }
const script = JSON.parse(readFileSync(match[1], "utf8"));

const cfg = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]).mcpServers.stash;
const server = spawn(cfg.command, cfg.args, { env: cfg.env, stdio: ["pipe", "pipe", "inherit"] });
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
if (script.pids) writeFileSync(script.pids, `${process.pid} ${server.pid}`);

let n = 0;
for (const [name, input] of script.calls ?? []) {
  const id = `toolu_${++n}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash__${name}`, input }] } });
  const result = await rpc("tools/call", { name, arguments: input });
  const text = (result.content ?? []).map((c) => (c && c.type === "text" ? c.text : "")).join("\n");
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(result.isError ? { is_error: true } : {}), content: result.content }] } });
  if (script.results) appendFileSync(script.results, JSON.stringify({ name, isError: !!result.isError, text }) + "\n");
}

if (script.hold) {
  writeFileSync(`${script.hold}.at`, "1");
  while (!existsSync(script.hold)) await sleep(20);
}
const answer = script.answer ?? "Done.";
out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: SESSION });
server.stdin.end();
