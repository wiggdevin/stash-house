#!/usr/bin/env node
// Dock intent decision 5: a refused site make tool returns a long fix list; the chat event keeps up to 2000 characters
// of it. An ordinary tool's error is cut at 300 (Neon review WARN 2).
import { init, out, readStdin, record, SESSION } from "./lib.mjs";

record(await readStdin());
init();
const text = `refused: ${"data-sc-count needs two numbers (from and to), e.g. data-sc-count=\"0 120\"; ".repeat(40)}END`;
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_e", name: "mcp__stash__get_item", input: { itemId: "x" } }] } });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_e", is_error: true, content: [{ type: "text", text }] }] } });
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_f", name: "mcp__stash__build_site", input: { title: "x", pages: [] } }] } });
out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_f", is_error: true, content: [{ type: "text", text }] }] } });
out({ type: "assistant", message: { content: [{ type: "text", text: "Fixing it." }] } });
out({ type: "result", subtype: "success", is_error: false, result: "Fixing it.", session_id: SESSION });
