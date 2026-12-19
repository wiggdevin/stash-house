#!/usr/bin/env node
// Operator only. Read architecture/verification.md before using status, switch or start-old.
import { main } from "./core.mjs";
import { liveValues } from "./live-values.mjs";

// Home-relative defaults keep the guard available without a release pair.
const template = /* LIVE-JSON-BEGIN */ {
  "db": "~/projects/stash-house-v2/data/stash.db",
  "backupRoot": "~/Backups/stash-house-v2",
  "webLabel": "com.zs.stash-house-v2.web",
  "syncLabel": "com.zs.stash-house-v2.sync",
  "webPlist": "~/Library/LaunchAgents/com.zs.stash-house-v2.web.plist",
  "syncPlist": "~/Library/LaunchAgents/com.zs.stash-house-v2.sync.plist",
  "webPort": 5340,
  "syncPort": 5341,
  "oldRelease": "~/.local/share/stash-house-v2/releases/unconfigured-old",
  "newRelease": "~/.local/share/stash-house-v2/releases/unconfigured-new"
} /* LIVE-JSON-END */;

process.exitCode = await main(liveValues(undefined, true), process.argv.slice(2));
