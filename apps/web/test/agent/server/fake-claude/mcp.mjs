#!/usr/bin/env node
// Behaves like claude for one scripted turn: starts the stash MCP server exactly as --mcp-config says, reports the
// tools it really lists, then calls create_section, generate_image, estimate_generation and get_canvas through it and prints the
// matching stream-json. No model is involved.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mcpConfig, out, readStdin, record, SESSION } from "./lib.mjs";

record(await readStdin());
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
    msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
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

let n = 0;
async function call(name, input) {
  const id = `toolu_${++n}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash__${name}`, input }] } });
  await sleep(100);
  const result = await rpc("tools/call", { name, arguments: input });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !!result.isError, content: result.content }] } });
  return result;
}

await call("create_section", { name: "Ideas", x: 0, y: 0 });
await call("generate_image", { prompt: "a blue lamp", x: 600, y: 0 });
await call("estimate_generation", { mode: "generate", prompt: "a blue lamp" });
await sleep(800);
await call("get_canvas", {});
out({ type: "assistant", message: { content: [{ type: "text", text: "Made a section and a lamp." }] } });
out({ type: "result", subtype: "success", is_error: false, result: "Made a section and a lamp.", session_id: SESSION });
server.stdin.end();
