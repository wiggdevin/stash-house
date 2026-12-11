#!/usr/bin/env node
// ENG-865: a good library-scope init, then a call to a known stash tool outside that scope (place_item). The log must
// carry the name as the CLI sent it (mcp__stash__place_item), not the mapped short name.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init();
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_s", name: "mcp__stash__place_item", input: { itemId: "INPUT_MARKER_865" } }] } });
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
