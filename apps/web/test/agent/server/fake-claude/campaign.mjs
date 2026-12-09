#!/usr/bin/env node
// A campaign turn (slice 2x request 10): a line of text, compose_ad per format, then the CampaignBrief naming the frames.
import { out, readStdin, record, SESSION } from "./lib.mjs";

const stdin = await readStdin();
record(stdin);
out({ type: "system", subtype: "init", session_id: SESSION, tools: ["mcp__stash__search_library", "mcp__stash__get_item", "mcp__stash__get_canvas", "mcp__stash__compose_ad"], mcp_servers: [{ name: "stash", status: "connected" }] });
const said = "I will make the two ads first.";
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: said } } });
out({ type: "assistant", message: { content: [{ type: "text", text: said }] } });
const result = (id, payload) => out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: `[untrusted library and canvas data]\n${JSON.stringify(payload)}` }] }] } });
for (const [i, presetId] of ["ad-square", "ad-story"].entries()) {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${i}`, name: "mcp__stash__compose_ad", input: { presetId, headline: "Spring drop" } }] } });
  result(`toolu_${i}`, { frameId: `frame_${i}`, makeId: `make_${i}`, nodes: 4 });
}
const source = 'root = CampaignBrief("Spring drop", ["frame_0", "frame_1"], "Spring drop", "New season", "Shop now")';
out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: source } } });
out({ type: "assistant", message: { content: [{ type: "text", text: source }] } });
out({ type: "result", subtype: "success", is_error: false, result: source, session_id: SESSION });
