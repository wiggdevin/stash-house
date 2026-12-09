#!/usr/bin/env node
// Dock intent decision 6: a search_library result names the items in "ids:<a>,<b>" from the message, then the run
// stays live (like slow.mjs) so the test can call the site build route as this run.
import { init, out, readStdin, record } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
const ids = /ids:([^\s]+)/.exec(stdin)[1].split(",");
init();
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_s", name: "mcp__stash__search_library", input: { q: "coffee" } }] } });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_s", content: [{ type: "text", text: `[untrusted library and canvas data]\n${JSON.stringify({ total: ids.length, items: ids.map((id) => ({ id, title: "x" })) })}` }] }] } });
setTimeout(() => process.exit(0), 30_000);
