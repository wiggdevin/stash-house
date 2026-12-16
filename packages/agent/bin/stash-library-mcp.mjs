#!/usr/bin/env node
// `stash-library-mcp`: the stash-library stdio MCP server; `stash-library-mcp setup --api …` pairs it once.
// Runs the TypeScript entry via tsx, like stash-mcp.
import { register } from "tsx/esm/api";

register();
if (process.argv[2] === "setup") {
  const { setup } = await import("../src/library-setup.ts");
  process.exitCode = await setup(process.argv.slice(3));
} else {
  const { main } = await import("../src/library-mcp.ts");
  await main();
}
