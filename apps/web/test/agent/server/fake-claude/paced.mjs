#!/usr/bin/env node
// Run-limit fake (E1, E3): the message picks a pace. Nothing reaches a model.
//   "pace steady <ms> <count>": one complete text line every <ms>, then a result.
//   "pace partial <ms>": only tool-argument deltas (input_json_delta), every <ms>, forever.
//   "pace split <ms> <count>": each line written in two halves <ms> apart, then a result.
//   "pace silent": tools, a partial reply, then nothing.
//   "pace synthetic": the entry a resumed session holds (model "<synthetic>", "No response requested."), then a real reply.
//   "pace synthetic-end": that entry as the turn's only answer, in the result too.
//   "pace synthetic-delta": the filler streamed as a <synthetic> message (message_start, a delta), the entry, the result.
//   "pace synthetic-api": a <synthetic> message that is not the filler (an API error text), streamed, then the result.
//   "pace orphan": a finished answer, then the CLI exits while a child it started keeps stdout open.
//   "pace worked": a search and a generation that finish, a partial reply, then nothing (E2: what was saved).
//   "pace wait <ms>": tools, then nothing for <ms>, then a reply (a CLI waiting on a slow tool request).
//   "pace burst <ms> <count>": <count> events <ms> apart, then nothing.
//   "pace tool": one search_library call and its result, then a reply.
//   "pace detach": a partial reply, a child in its own process group holding stdout (marker detach.ready in the cwd once
//     it is started), then nothing.
//   "pace slowsave": a finished answer, then 3.8 s of saving (a marker file in the cwd), then exit 0.
//   "pace termwrite": a partial reply and a child in the CLI's own group (an MCP server with a canvas write pending) that
//     needs 1 s after SIGTERM to finish its write (marker termwrite.done in the cwd; termwrite.ready once it listens).
import { mcpConfig, out, readStdin, record } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
const [, mode = "silent", a = "100", b = "10"] = /pace ([\w-]+)(?: (\d+))?(?: (\d+))?/.exec(stdin) ?? [];
const every = Number(a), count = Number(b);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const delta = (text) => out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
const result = (text) => out({ type: "result", subtype: "success", is_error: false, result: text, session_id: "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a" });
// Exactly the run's own tools (Google mode offers fewer).
const tools = mcpConfig().mcpServers.stash.env.STASH_AGENT_TOOLS.split(",").map((n) => `mcp__stash__${n}`);
out({ type: "system", subtype: "init", session_id: "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a", tools, mcp_servers: [{ name: "stash", status: "connected" }] });
if (mode === "wait") {
  await wait(every);
  out({ type: "assistant", message: { content: [{ type: "text", text: "Done waiting." }] } });
  result("Done waiting.");
} else if (mode === "burst") {
  for (let i = 0; i < count; i++) {
    await wait(every);
    out({ type: "stream_event", event: { type: "message_start", message: { id: `m${i}` } } });
  }
  await wait(600_000);
} else if (mode === "tool") {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__stash__search_library", input: { query: "warm" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[]" }] } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Searched." }] } });
  result("Searched.");
} else if (mode === "detach") {
  const { spawn } = await import("node:child_process");
  spawn("sleep", ["6"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
  (await import("node:fs")).writeFileSync("detach.ready", "1");
  delta("Starting ");
  await wait(600_000);
} else if (mode === "termwrite") {
  const { spawn } = await import("node:child_process");
  const { rmSync } = await import("node:fs");
  rmSync("termwrite.ready", { force: true });
  rmSync("termwrite.done", { force: true });
  const child = `const fs=require("node:fs");process.on("SIGTERM",()=>setTimeout(()=>{fs.writeFileSync("termwrite.done","1");process.exit(0)},1000));fs.writeFileSync("termwrite.ready","1");setInterval(()=>{},1000);`;
  spawn(process.execPath, ["-e", child], { stdio: "ignore" });
  delta("Placing ");
  await wait(600_000);
} else if (mode === "slowsave") {
  out({ type: "assistant", message: { content: [{ type: "text", text: "Saved later." }] } });
  result("Saved later.");
  await wait(3800);
  const { writeFileSync } = await import("node:fs");
  writeFileSync("slowsave.done", "1");
  process.exit(0);
} else if (mode === "steady") {
  for (let i = 0; i < count; i++) {
    await wait(every);
    out({ type: "stream_event", event: { type: "message_start", message: { id: `m${i}` } } });
  }
  out({ type: "assistant", message: { content: [{ type: "text", text: "Done pacing." }] } });
  result("Done pacing.");
} else if (mode === "partial") {
  delta("Writing the page. ");
  out({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "mcp__stash__search_library", input: {} } } });
  for (;;) {
    await wait(every);
    out({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"more text " } } });
  }
} else if (mode === "split") {
  for (let i = 0; i < count; i++) {
    const line = JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: `m${i}` } } }) + "\n";
    process.stdout.write(line.slice(0, 10));
    await wait(every);
    process.stdout.write(line.slice(10));
    await wait(every);
  }
  result("Done splitting.");
} else if (mode === "orphan") {
  out({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } });
  result("Done.");
  const { spawn } = await import("node:child_process");
  spawn("sleep", ["30"], { stdio: ["ignore", "inherit", "ignore"] }).unref();
  process.exit(0);
} else if (mode === "synthetic-delta" || mode === "synthetic-api") {
  const text = mode === "synthetic-delta" ? "No response requested." : "API Error: the service is overloaded.";
  out({ type: "stream_event", event: { type: "message_start", message: { id: "m1", model: "<synthetic>", role: "assistant", content: [] } } });
  delta(text);
  out({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] } });
  result(text);
} else if (mode === "synthetic-end") {
  out({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "No response requested." }] } });
  result("No response requested.");
} else if (mode === "synthetic") {
  out({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "No response requested." }] } });
  out({ type: "assistant", message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "Checked the canvas; picking up where I stopped." }] } });
  result("Checked the canvas; picking up where I stopped.");
} else if (mode === "worked") {
  const call = (id, name, input, result) => {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__stash__${name}`, input }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: JSON.stringify(result) }] }] } });
  };
  call("t1", "search_library", { query: "blue" }, { items: [], total: 0 });
  call("t2", "generate_image", { prompt: "a blue poster" }, { job: { status: "succeeded" }, placeholder: true });
  delta("Made the first poster; starting ");
  delta("the second");
  await wait(600_000);
} else {
  delta("Half of ");
  delta("a reply");
  await wait(600_000);
}
