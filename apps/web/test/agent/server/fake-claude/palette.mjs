#!/usr/bin/env node
// A panel turn: the model answers with one Palette root call as text (review 1z W9).
import { out, readStdin, record, SESSION } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
// A panel turn may use only the two read tools.
out({ type: "system", subtype: "init", session_id: SESSION, tools: ["mcp__stash__search_library", "mcp__stash__get_item"], mcp_servers: [{ name: "stash", status: "connected" }] });
const source = 'root = Palette("Warm dusk", ["#C2410C", "#FDBA74", "#1E293B"])';
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: source } } });
out({ type: "assistant", message: { content: [{ type: "text", text: source }] } });
out({ type: "result", subtype: "success", is_error: false, result: source, session_id: SESSION });
