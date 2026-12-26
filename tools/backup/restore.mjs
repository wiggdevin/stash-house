#!/usr/bin/env node
/** Restores one backup into an empty folder. Read architecture/verification.md first. No path has a default. */
import { parseArgs } from "node:util";
import { restoreFullBackup } from "./core.mjs";

let args;
try { args = parseArgs({ options: { from: { type: "string" }, to: { type: "string" } } }).values; } catch { args = {}; }
if (!args.from || !args.to) {
  console.error("usage: node tools/backup/restore.mjs --from <backup folder> --to <new or empty folder>");
  process.exitCode = 64;
} else {
  try { console.log(JSON.stringify({ restored: true, ...restoreFullBackup(args, { at: (step) => { if (step !== "folder") console.error(`restore: ${step}`); } }) }, null, 2)); }
  catch (e) { console.log(JSON.stringify({ restored: false, error: e.message }, null, 2)); process.exitCode = 1; }
}
