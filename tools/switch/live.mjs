#!/usr/bin/env node
/**
 * LIVE constants for the small live switch. Run only by the lead, in a window with no client connected to the
 * live ports (runbook: docs/runbooks/live-switch-small.md). No test and no builder imports or runs this
 * file; core.mjs reads the JSON block below as text to refuse mixed configs.
 * Usage: node tools/switch/live.mjs status | switch | start-old
 */
import { main } from "./core.mjs";

const LIVE = /* LIVE-JSON-BEGIN */ {
  "db": "/Users/owner/projects/stash-house-v2/data/stash.db",
  "backupRoot": "/Users/owner/Backups/stash-house-v2",
  "webLabel": "com.zs.stash-house-v2.web",
  "syncLabel": "com.zs.stash-house-v2.sync",
  "webPlist": "/Users/owner/Library/LaunchAgents/com.zs.stash-house-v2.web.plist",
  "syncPlist": "/Users/owner/Library/LaunchAgents/com.zs.stash-house-v2.sync.plist",
  "webPort": 5340,
  "syncPort": 5341,
  "oldRelease": "/Users/owner/.local/share/stash-house-v2/releases/7ec1c8ae",
  "newRelease": "/Users/owner/.local/share/stash-house-v2/releases/0e2e2095"
} /* LIVE-JSON-END */;

process.exitCode = await main(LIVE, process.argv.slice(2));
