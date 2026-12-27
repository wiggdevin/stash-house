#!/usr/bin/env node
// Stands in for the Claude CLI (default) or the DeepSeek wrapper (argv has `debug` or `exec`). What it does comes from
// plan.json in its working folder (with `runs`, one plan for each run after the other): a list of tool calls, "hang" to wait with a child of its own ("stubborn" ones ignore
// TERM), an exit code, or for the wrapper's preparation a delay or an endless answer.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2), out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const home = process.env.CODEX_HOME, own = home ? dirname(home) : ".", whole = JSON.parse(readFileSync(join(own, "plan.json"), "utf8")), count = join(own, "runs.txt");
const nth = existsSync(count) ? readFileSync(count, "utf8").length : 0, plan = whole.runs ? (whole.runs[nth] ?? { exit: 9 }) : whole;
if (argv[0] !== "debug") appendFileSync(count, "x");
const TOOLS = plan.tools ?? ["motion_get_brief", "motion_view_frames", "motion_submit_spec"];
if (argv[0] === "debug") {
  appendFileSync(join(dirname(home), "limits.txt"), `${process.env.ZS_DEEPSEEK_LIMIT_S}\n`);
  appendFileSync(join(dirname(home), "setup-pids.txt"), `${process.pid}\n`);
  if (plan.flood) for (;;) { writeSync(1, "x".repeat(1 << 20)); await new Promise((r) => setTimeout(r, 5)); }
  if (plan.debugDelayMs) await new Promise((r) => setTimeout(r, plan.debugDelayMs));
  if (argv[1] === "models") out({ models: [{ slug: "gpt-6.3-astra", base_instructions: "x", service_tiers: [{ id: "priority" }], tool_mode: "code_mode_only", input_modalities: ["text"] }] });
  else out([{ type: "additional_tools", tools: [{ type: "namespace", name: "mcp__stash_motion", tools: TOOLS.map((name) => ({ name })) }] }]);
} else {
  const codex = argv[0] === "exec";
  if (codex) appendFileSync(join(dirname(home), "limits.txt"), `${process.env.ZS_DEEPSEEK_LIMIT_S}\n`);
  for (const e of plan.events ?? []) out(e);
  if (plan.calls || plan.hang) await work(codex);
  else process.exitCode = plan.exit;
}

/** Codex has its MCP server in config.toml and the environment for it in flags; Claude gets both in one argument. */
function mcpLaunch(codex) {
  if (!codex) return JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.stash_motion;
  const toml = readFileSync(join(home, "config.toml"), "utf8"), value = (k) => JSON.parse(new RegExp(`^${k} = (.+)$`, "m").exec(toml.slice(toml.indexOf("[mcp_servers.")))[1]);
  const env = Object.fromEntries(argv.flatMap((a) => { const m = /^mcp_servers\.stash_motion\.env\.(\w+)=(.*)$/s.exec(a); return m ? [[m[1], JSON.parse(m[2])]] : []; }));
  return { command: value("command"), args: value("args"), env };
}
async function work(codex) {
  const { command, args, env } = mcpLaunch(codex), files = codex ? dirname(home) : ".";
  const mcp = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] }), waiting = new Map();
  createInterface({ input: mcp.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m.result ?? { isError: true, content: [{ type: "text", text: m.error.message }] }); });
  let n = 0;
  const rpc = (method, params) => new Promise((ok) => { const id = ++n; waiting.set(id, ok); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const { tools } = await rpc("tools/list", {});
  if (codex) out({ type: "thread.started", thread_id: "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b" });
  else out({ type: "system", subtype: "init", tools: [...tools.map((t) => `mcp__stash_motion__${t.name}`), ...(plan.extraTools ?? [])], mcp_servers: [{ name: "stash_motion", status: "connected" }] });
  const results = [];
  if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
  for (const [name, input] of plan.calls ?? []) {
    const id = `t${results.length}`, item = { id, type: "mcp_tool_call", server: "stash_motion", tool: name, arguments: input };
    out(codex ? { type: "item.started", item } : { type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash_motion__${name}`, input }] } });
    const r = await rpc("tools/call", { name, arguments: input });
    results.push(r);
    out(codex ? { type: "item.completed", item: { ...item, status: r.isError ? "failed" : "completed", result: r } } : { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: r.isError === true, content: r.content }] } });
  }
  writeFileSync(join(files, "results.json"), JSON.stringify(results));
  if (plan.hang) {
    const deaf = plan.stubborn ? 'process.on("SIGTERM",()=>{});' : "";
    if (deaf) process.on("SIGTERM", () => {});
    const child = spawn(process.execPath, ["-e", `${deaf}setInterval(()=>{},1000)`], { stdio: "ignore" });
    if (deaf) await new Promise((r) => setTimeout(r, 300));
    // The test waits for this file, so it appears whole.
    writeFileSync(join(files, "pids.tmp"), JSON.stringify([process.pid, child.pid, mcp.pid])); renameSync(join(files, "pids.tmp"), join(files, "pids.json"));
    setInterval(() => {}, 1000);
  } else if (plan.cutOff) process.exit(0); // gone without saying it is done
  else { out(codex ? { type: "turn.completed" } : { type: "result", subtype: "success", is_error: false, result: "Done." }); mcp.stdin.end(); process.exitCode = plan.exit ?? 0; if (plan.lingerMs) setTimeout(() => {}, plan.lingerMs); }
}
