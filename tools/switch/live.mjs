#!/usr/bin/env node
// Operator only. Read architecture/verification.md before using status, switch or start-old.
import { main, REFUSED_EXIT } from "./core.mjs";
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

let config;
try {
  config = liveValues(undefined, true);
} catch {
  // Do not print the contents of a malformed local configuration.
  console.log(JSON.stringify({ refused: true, error: "Check the live.mjs template and ~/.config/stash-house/releases.json. Two distinct release IDs are required." }));
  process.exitCode = REFUSED_EXIT;
}
if (config) process.exitCode = await main(config, process.argv.slice(2));
