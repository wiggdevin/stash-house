#!/usr/bin/env node
// 1E: a good init, then tool_use blocks whose name comes from the message ("name:<n> mode:<m> token:<t>"), shaped as
// the real CLI wrote them in the lab (a bare name, its input as a JSON string, then the CLI's own refusal). Modes:
// tolerate (one bare call, the CLI's refusal, then the same tool by its full name and an answer), bare<N> (N bare calls,
// each refused by the CLI, then an answer), always (one call by that exact name, then text that must not show),
// init-bare (init lists the name as sent next to the full names, then an answer), write (a write tool by its full name,
// then one bare call and an answer). Fix batch 2: "<first>/<then>" also says what a --resume start does (real: the
// tool by its full name and "Second answer."; bare: one more bare call and "STILL_BARE"); a bare<N> start streams
// FIRST_HELD after its bare calls; friction: one bare call, a full-name report_friction, then a give-up answer. A resume reads the mode from last-mode.json. Each start counts itself in
// attempt-<token>.txt in its cwd. Fix batch 3: look ("Let me look." as deltas and as a text block, one bare call, a
// give-up answer), lookreal ("Let me look." the same way, then the tool by its full name and an answer), report (one
// bare call, then a valid report_friction that succeeds, then a give-up answer) and then-report (the same valid report
// again, then the tool by its full name and "Second answer.").
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mcpConfig, out, readStdin, record, SESSION } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
const resumed = process.argv.includes("--resume");
const [, name, both, token] = resumed
  ? JSON.parse(readFileSync("last-mode.json", "utf8"))
  : [...stdin.matchAll(/name:(\S+) mode:(\S+) token:(\w+)/g)].at(-1);
if (!resumed) writeFileSync("last-mode.json", JSON.stringify([null, name, both, token]));
const [first, then = "none"] = both.split("/");
const mode = resumed ? `then-${then}` : first;
const file = `attempt-${token}.txt`;
writeFileSync(file, String(existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1));
const answer = (text) => {
  out({ type: "assistant", message: { content: [{ type: "text", text }] } });
  out({ type: "result", subtype: "success", is_error: false, result: text, session_id: SESSION });
  process.exit(0);
};
// The run's own tool set (STASH_AGENT_TOOLS), as the real CLI lists it: a panel run has fewer tools.
const init = (extra = []) => {
  const tools = mcpConfig().mcpServers.stash.env.STASH_AGENT_TOOLS.split(",").map((n) => `mcp__stash__${n}`);
  out({ type: "system", subtype: "init", session_id: SESSION, tools: [...tools, ...extra], mcp_servers: [{ name: "stash", status: "connected" }] });
};
const bare = (id) => {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: { items: '[{"itemId":"INPUT_MARKER_1E"}]' } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>` }] } });
};
if (mode === "init-bare") {
  init([name]);
  answer("LEAKED");
}
init();
if (mode === "tolerate") {
  bare("toolu_b");
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_f", name: `mcp__stash__${name}`, input: { q: "red" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_f", content: [{ type: "text", text: '{"items":[],"total":0}' }] }] } });
  answer("Done after a bare name.");
}
const full = (id, tool, ok = true, input = { q: "red" }) => {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash__${tool}`, input }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: [{ type: "text", text: ok ? '{"items":[],"total":0}' : "refused" }] }] } });
};
const many = /^bare(\d+)$/.exec(mode);
if (many) {
  for (let i = 1; i <= Number(many[1]); i++) bare(`toolu_b${i}`);
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "FIRST_HELD" } } });
  answer("FIRST_HELD Done after many bare names.");
}
if (mode === "friction") {
  bare("toolu_b");
  full("toolu_fr", "report_friction");
  out({ type: "assistant", message: { content: [{ type: "text", text: "FIRST_HELD gave up" }] } });
  answer("FIRST_HELD gave up");
}
const look = () => {
  for (const text of ["Let me ", "look."]) out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Let me look." }] } });
};
const REPORT = { kind: "bug", feature: "search", what: "a call by its short name was refused", idea: "list the full names" };
if (mode === "look") {
  look();
  bare("toolu_b");
  answer("I could not reach the tools.");
}
if (mode === "lookreal") {
  look();
  full("toolu_f", name);
  answer("Found nothing red.");
}
if (mode === "report") {
  bare("toolu_b");
  full("toolu_fr", "report_friction", true, REPORT);
  answer("FIRST_HELD gave up");
}
if (mode === "then-report") {
  full("toolu_fr2", "report_friction", true, REPORT);
  full("toolu_r", name);
  answer("Second answer.");
}
if (mode === "then-real") {
  full("toolu_r", name);
  answer("Second answer.");
}
if (mode === "then-bare") {
  bare("toolu_again");
  answer("STILL_BARE");
}
if (mode === "write") {
  const tools = mcpConfig().mcpServers.stash.env.STASH_AGENT_TOOLS.split(",");
  const writer = ["generate_image", "remix_image"].find((t) => tools.includes(t));
  if (!writer) process.exit(3);
  full("toolu_w", writer, false);
  bare("toolu_b");
  answer("Done after a write.");
}
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_b", name, input: { q: "INPUT_MARKER_1E" } }] } });
out({ type: "assistant", message: { content: [{ type: "text", text: "LEAKED" }] } });
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
