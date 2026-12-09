#!/usr/bin/env node
// An ad contact sheet turn (slice 2B/2x). The model answers with one root call as text.
import { out, readStdin, record, SESSION } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
out({ type: "system", subtype: "init", session_id: SESSION, tools: ["mcp__stash__search_library", "mcp__stash__get_item"], mcp_servers: [{ name: "stash", status: "connected" }] });
const source = 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])';
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: source } } });
out({ type: "assistant", message: { content: [{ type: "text", text: source }] } });
out({ type: "result", subtype: "success", is_error: false, result: source, session_id: SESSION });
