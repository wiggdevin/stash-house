#!/usr/bin/env node
// A stand-in for the three agent CLIs (Claude, Codex, Antigravity) that drives the real stash MCP server, so attachment
// delivery is tested end to end without a model or an account. The personality comes from the link name
// (attach-claude, attach-codex, attach-agy); the scenario from `mode:<name>` in the user's message.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const SESSION = "6a0c7d2e-1b3f-4c5d-8e9f-0a1b2c3d4e5f";
const name = basename(process.argv[1], ".mjs").replace(/-\d+$/, ""), args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const readStdin = async () => { const c = []; for await (const x of process.stdin) c.push(typeof x === "string" ? Buffer.from(x) : x); return Buffer.concat(c).toString("utf8"); };

function startMcp({ command, args: mcpArgs, env }) {
  const server = spawn(command, mcpArgs, { env, stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  let nextId = 1;
  createInterface({ input: server.stdout }).on("line", (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.resolve({ isError: true, content: [{ type: "text", text: msg.error.message }] }); else p.resolve(msg.result);
  });
  const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, { resolve }); server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  return {
    async open() {
      await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-attach", version: "0" } });
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      return (await rpc("tools/list", {})).tools.map((t) => t.name);
    },
    call: (tool, input) => rpc("tools/call", { name: tool, arguments: input }),
    close: () => server.stdin.end(),
  };
}

/** The calls a scenario makes: each is { input, fake?: true (never reaches the server), fail?: true (reported failed) }. */
function plan(stdin) {
  // A corrective turn carries no user message: it replays the scenario the first attempt saved.
  const saved = join(dirname(process.argv[1]), "..", "fake-attach.state");
  if (/failed only because of their names/.test(stdin)) return { calls: [{ input: { attachments: JSON.parse(readFileSync(saved, "utf8")) } }], text: "Saw them after the correction." };
  const mode = /mode:([a-z-]+)/.exec(stdin)?.[1] ?? "all", n = Number(/attachments: \[([\d, ]+)\]/.exec(stdin)?.[1]?.split(",").length ?? 0);
  const all = Array.from({ length: n }, (_, i) => i + 1);
  const view = (positions, extra = {}) => ({ input: { attachments: positions }, ...extra });
  switch (mode) {
    case "all": return { calls: [view(all)], text: "Saw every image." };
    case "split": return { calls: all.map((p) => view([p])), text: "Saw them one by one." };
    case "none": return { calls: [], text: "SECRET_HELD I did not look." };
    case "partial": return { calls: [view(all.slice(0, -1))], text: "SECRET_HELD saw most." };
    case "fakeok": return { calls: [view(all, { fake: true })], text: "SECRET_HELD claimed to look." };
    case "failres": return { calls: [view(all, { fail: true })], text: "SECRET_HELD result failed." };
    case "items": return { calls: [{ input: { items: [{ itemId: "nope" }] } }], text: "SECRET_HELD looked at items only." };
    case "bare": writeFileSync(saved, JSON.stringify(all)); return { calls: [], bare: true, text: "SECRET_HELD I could not reach the tools." };
    case "hang": return { calls: [view(all.slice(0, 1))], hang: true, text: "SECRET_HELD never sent" };
    case "unopened": return { calls: [view(all)], text: "Saw (but never opened)", unopened: true };
    // The first view is served in full but its result is lost; the retry gets only what is still there.
    case "lostretry": return { calls: [view(all, { fail: true }), view(all)], text: "SECRET_HELD retried and answered." };
    // An answer written before looking, then the views, then nothing more.
    case "pretext": return { calls: [view(all)], pre: "SECRET_PRE they are probably blue.", text: null };
    // Antigravity: text after the view result but before the image was opened, then nothing.
    case "unseen": return { calls: [view(all)], between: "SECRET_PRE not opened yet.", text: null };
    // A draft before looking and the real answer after.
    case "both": return { calls: [view(all)], pre: "SECRET_PRE a guess.", text: "Answered after seeing them." };
    default: return { calls: [], text: "unknown mode" };
  }
}
const textOf = (content) => (Array.isArray(content) ? content.filter((c) => c.type === "text").map((c) => c.text).join("") : "");
// The drivers pass only an allowlisted environment, so the log sits next to the test's link folder.
const record = (o) => appendFileSync(join(dirname(process.argv[1]), "..", "fake-attach.jsonl"), JSON.stringify(o) + "\n");

if (name === "attach-claude") {
  const stdin = await readStdin(), resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
  record({ cli: "claude", resume, stdin });
  const mcp = startMcp(JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.stash), tools = await mcp.open();
  out({ type: "system", subtype: "init", session_id: SESSION, tools: tools.map((t) => `mcp__stash__${t}`), mcp_servers: [{ name: "stash", status: "connected" }] });
  const p = plan(stdin);
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "PRE_HELD " } } });
  if (p.pre) out({ type: "assistant", message: { content: [{ type: "text", text: p.pre }] } });
  if (p.bare) {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_bare", name: "view_items", input: { attachments: [1] } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bare", is_error: true, content: "<tool_use_error>Error: No such tool available: view_items</tool_use_error>" }] } });
  }
  for (const [i, c] of p.calls.entries()) {
    const id = `toolu_a${i}`;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__stash__view_items", input: c.input }] } });
    const r = c.fake ? { content: [{ type: "text", text: '{"shown":[{"attachment":1}]}' }] } : await mcp.call("view_items", c.input);
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(r.isError || c.fail ? { is_error: true } : {}), content: r.content } ] } });
    record({ cli: "claude", call: c.input, images: (r.content ?? []).filter((x) => x.type === "image").length, text: textOf(r.content) });
  }
  if (p.hang) { record({ cli: "claude", hanging: true }); out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: p.text } } }); await new Promise((r) => setTimeout(r, 30_000)); }
  if (p.text) out({ type: "assistant", message: { content: [{ type: "text", text: p.text }] } });
  out({ type: "result", subtype: "success", is_error: false, result: p.text ?? p.pre, session_id: SESSION });
  mcp.close();
} else if (name === "attach-codex") {
  if (args[0] === "debug" && args[1] === "models") out({ models: [{ slug: "gpt-6.3-astra", shell_type: "local" }] });
  else if (args[0] === "debug" && args[1] === "prompt-input") out([{ type: "additional_tools", tools: [{ type: "namespace", name: "mcp__stash", tools: [{ name: "search_library" }, { name: "view_items" }] }] }]);
  else if (args[0] === "exec") {
    const stdin = await readStdin(), resume = args[1] === "resume" ? args.at(-2) : null;
    record({ cli: "codex", resume, stdin });
    const toml = readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");
    const command = JSON.parse(/\ncommand = (.+)\n/.exec(toml)[1]), mcpArgs = JSON.parse(/\nargs = (.+)\n/.exec(toml)[1]), env = {};
    for (let i = 0; i < args.length; i++) {
      const m = args[i] === "-c" ? /^mcp_servers\.stash\.env\.([A-Z_]+)=(.*)$/s.exec(args[i + 1] ?? "") : null;
      if (m) env[m[1]] = JSON.parse(m[2]);
    }
    const mcp = startMcp({ command, args: mcpArgs, env }); await mcp.open();
    out({ type: "thread.started", thread_id: "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a60" });
    const p = plan(stdin);
    if (p.pre) out({ type: "item.completed", item: { id: "item_pre", type: "agent_message", text: p.pre } });
    for (const [i, c] of p.calls.entries()) {
      const item = { id: `item_${i}`, type: "mcp_tool_call", server: "stash", tool: "view_items", arguments: c.input };
      out({ type: "item.started", item: { ...item, status: "in_progress" } });
      const r = c.fake ? { content: [{ type: "text", text: '{"shown":[{"attachment":1}]}' }] } : await mcp.call("view_items", c.input);
      out({ type: "item.completed", item: { ...item, status: r.isError || c.fail ? "failed" : "completed", result: { content: r.content } } });
      record({ cli: "codex", call: c.input, images: (r.content ?? []).filter((x) => x.type === "image").length, text: textOf(r.content) });
    }
    if (p.text) out({ type: "item.completed", item: { id: "item_msg", type: "agent_message", text: p.text } });
    out({ type: "turn.completed", usage: {} });
    mcp.close();
  } else process.exit(2);
} else if (name === "attach-agy") {
  const stdin = await readStdin(), model = args[args.indexOf("--model") + 1], resume = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : null;
  record({ cli: "agy", resume, stdin });
  const home = process.env.HOME, cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")).mcpServers.stash;
  const mcp = startMcp(cfg), tools = await mcp.open();
  const conv = "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a61", brain = join(home, ".gemini", "antigravity-cli", "brain", randomUUID());
  out({ event: "init", conversation_id: conv, init: { model, tools: [...tools.map((t) => `mcp_stash_${t}`), "read_file"] } });
  const p = plan(stdin);
  let step = 1;
  const say = (text) => {
    const t = step++;
    out({ event: "step_update", step_update: { step_index: t, step_type: "agent_response", state: "ACTIVE", text_delta: text } });
    out({ event: "step_update", step_update: { step_index: t, step_type: "agent_response", state: "DONE" } });
  };
  if (p.pre) say(p.pre);
  for (const c of p.calls) {
    const idx = step++, r = c.fake ? { content: [{ type: "text", text: '{"shown":[{"attachment":1}]}' }] } : await mcp.call("view_items", c.input);
    const failed = r.isError || c.fail;
    out({ event: "step_update", step_update: { step_index: idx, step_type: "tool", state: failed ? "ERROR" : "DONE", tool_name: "mcp_stash_view_items", tool_info: { parameters: c.input, output: textOf(r.content), ...(failed ? { error: { message: textOf(r.content) || "failed" } } : {}) } } });
    record({ cli: "agy", call: c.input, images: (r.content ?? []).filter((x) => x.type === "image").length, text: textOf(r.content) });
    if (p.between) say(p.between);
    if (p.unopened) continue;
    for (const [k, img] of (r.content ?? []).filter((x) => x.type === "image").entries()) {
      const dir = join(brain, ".system_generated", "steps", String(idx)); mkdirSync(dir, { recursive: true });
      const file = join(dir, `media_${k}.${img.mimeType === "image/png" ? "png" : "jpg"}`);
      writeFileSync(file, Buffer.from(img.data, "base64"));
      record({ cli: "agy", opened: createHash("sha256").update(Buffer.from(img.data, "base64")).digest("hex") });
      out({ event: "step_update", step_update: { step_index: step++, step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { parameters: { Path: file } } } });
    }
  }
  if (p.text) say(p.text);
  out({ event: "result", result: { status: "SUCCESS", response: p.text ?? p.pre ?? p.between, conversation_id: conv } });
  mcp.close();
} else process.exit(3);
