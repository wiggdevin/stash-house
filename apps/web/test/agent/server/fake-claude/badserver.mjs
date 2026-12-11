#!/usr/bin/env node
// ENG-865: init reports a second MCP server next to stash. The runner must stop and log that server's name.
import { mcpConfig, out, readStdin, record, SESSION, LIBRARY_TOOLS } from "./lib.mjs";

record(await readStdin());
void mcpConfig();
const tools = LIBRARY_TOOLS.map((n) => `mcp__stash__${n}`);
out({ type: "system", subtype: "init", session_id: SESSION, tools, mcp_servers: [{ name: "stash", status: "connected" }, { name: "other-server", status: "connected" }] });
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
