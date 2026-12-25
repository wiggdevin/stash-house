#!/usr/bin/env node
// Started by the web server (apps/web/src/agent-server/motion/jobs.ts) to measure one video, cut footage out of it,
// draw frames of one piece, make one MP4 or score one piece against its video. It stands here because this package has tsx; the work itself is in @stash/maker.
import { register } from "tsx/esm/api";

register();
const { main } = await import("../../maker/src/motion-studio/job.ts");
await main();
