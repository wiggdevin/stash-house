#!/usr/bin/env node
// Dock intent decision 4: one scripted build_site through the real stash MCP server. The build goes into
// `lastBuilt.frameId` from the untrusted context when the run has one, else into a new frame. No model is involved.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mcpConfig, out, readStdin, record, SESSION } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
const block = JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + 19, stdin.indexOf("</untrusted_context>")).trim());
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

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const { tools } = await rpc("tools/list", {});
out({ type: "system", subtype: "init", session_id: SESSION, tools: tools.map((t) => `mcp__stash__${t.name}`), mcp_servers: [{ name: "stash", status: "connected" }] });

const input = {
  title: "Coffee",
  mode: "scroll",
  ...(block.lastBuilt ? { frameId: block.lastBuilt.frameId } : {}),
  pages: [{ path: "index", title: "Home", sections: [{ name: "Hero", html: '<section class="p-8"><h1 data-sc-in>[Brand name]</h1></section>' }] }],
};
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "mcp__stash__build_site", input }] } });
const result = await rpc("tools/call", { name: "build_site", arguments: input });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: !!result.isError, content: result.content }] } });
const answer = result.isError ? "The build failed." : "Built the site.";
out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: SESSION });
server.stdin.end();
