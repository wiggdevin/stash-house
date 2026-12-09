#!/usr/bin/env node
// Started by apps/web/src/agent-server/runner.ts through `claude -p --mcp-config`. Runs the TypeScript entry via tsx.
import { register } from "tsx/esm/api";

register();
const { main } = await import("../src/mcp-main.ts");
await main();
