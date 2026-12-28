#!/usr/bin/env node
// Started by the motion runner (apps/web/src/agent-server/motion) for one Motion Studio run. Runs the TypeScript entry via tsx.
import { register } from "tsx/esm/api";

register();
const { main } = await import("../src/motion/server.ts");
await main();
