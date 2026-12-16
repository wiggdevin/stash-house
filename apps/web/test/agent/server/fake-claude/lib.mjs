// Shared by the fake `claude` scripts: recorded stream-json lines, no network, no model. Each run appends what it got
// (argv, stdin, the names of its settings) to runs.jsonl in its cwd, so tests can check the exact contract.
import { appendFileSync } from "node:fs";

export const SESSION = "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a";
export const LIBRARY_TOOLS = ["search_library", "get_item", "list_boards", "get_selection", "estimate_generation", "generate_image", "remix_image", "get_generation"];
export const CANVAS_TOOLS = [...LIBRARY_TOOLS, "get_canvas", "place_item", "move_nodes", "resize_node", "explode_node", "create_section", "remove_nodes"];

export async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString("utf8");
}

export function mcpConfig() {
  const i = process.argv.indexOf("--mcp-config");
  return JSON.parse(process.argv[i + 1]);
}

export function record(stdin) {
  const line = JSON.stringify({ argv: process.argv.slice(2), stdin, settingNames: Object.keys(process.env).sort() });
  appendFileSync("runs.jsonl", line + "\n");
}

export const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

export function init(extra = []) {
  const scope = JSON.parse(mcpConfig().mcpServers.stash.env.STASH_AGENT_SCOPE);
  const tools = (scope.type === "canvas" ? CANVAS_TOOLS : LIBRARY_TOOLS).map((n) => `mcp__stash__${n}`);
  out({ type: "system", subtype: "init", session_id: SESSION, tools: [...tools, ...extra], mcp_servers: [{ name: "stash", status: "connected" }] });
}
