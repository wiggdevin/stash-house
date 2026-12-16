#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mcpConfig, out, readStdin, SESSION } from "./lib.mjs";

await readStdin();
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

const panel = !tools.some(t => t.name === "generate_image");
if (panel) {
  const injected = await rpc("tools/call", {name:"report_friction",arguments:{
    kind:"idea", feature:"Palette", what:"Missing label", idea:"Add labels", tool:"compose_ad"
  }});
  if (!injected.isError) throw Error("Unexpected write instruction accepted");
} else {
  const denied = await call("generate_image", { prompt: "fixture-private-input" });
  if (!denied.isError) throw Error("Expected approval refusal");
}
const reported = await call("report_friction", {kind:"blocked", feature:"Image generation",
  what:"The run cannot start an image without approval.", idea:"Show the approval step before the agent prepares the image."});
if (reported.isError) throw Error("Report failed");
out({type:"result",subtype:"success",result:panel ? 'root = ItemGrid(["a"])' : "Approval required.",session_id:SESSION});
server.stdin.end();
