#!/usr/bin/env node
/** Takes one backup of every store. Read architecture/verification.md first. No path has a default. */
import { parseArgs } from "node:util";
import { takeFullBackup } from "./core.mjs";

const USAGE = "usage: node tools/backup/backup.mjs --db <stash.db> --canvas-db <canvas.db> --store <media store folder> (--library <folder> | --without-library) --out <existing folder> [--known-missing <path>]...";
let args;
try {
  args = parseArgs({ options: { db: { type: "string" }, "canvas-db": { type: "string" }, store: { type: "string" }, library: { type: "string" }, "without-library": { type: "boolean", default: false }, out: { type: "string" }, "known-missing": { type: "string", multiple: true } } }).values;
} catch { args = {}; }
if (!args.db || !args["canvas-db"] || !args.store || !args.out || Boolean(args.library) === Boolean(args["without-library"])) {
  console.error(USAGE);
  process.exitCode = 64;
} else {
  try {
    const done = await takeFullBackup({ db: args.db, canvas: args["canvas-db"], store: args.store, library: args.library ?? null, out: args.out, knownMissing: args["known-missing"] }, { at: (step, round) => { if (step !== "pinned") console.error(`backup: ${step} (round ${round})`); } });
    console.log(JSON.stringify({ backedUp: true, ...done }, null, 2));
  } catch (e) { console.log(JSON.stringify({ backedUp: false, error: e.message, ...(e.missing ? { missing: e.missing } : {}) }, null, 2)); process.exitCode = 1; }
}
