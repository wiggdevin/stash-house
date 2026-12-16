/**
 * Import a Savee export stream into the user store. Run it through tools/savee-sync/run.sh, which holds the run lock
 * and backs the store up first; call it directly only with --dry-run, or with the launchd job unloaded:
 *   tsx packages/data/src/savee-sync-cli.ts --stream <export.jsonl> --boards <id,id,...> [--workspace <id> --user <id>] [--dry-run] [--hold-private-saves]
 * --hold-private-saves (off by default): no save marked private on any record comes in, also on an allowlisted board;
 * they are counted as `heldBackPrivate`. With the option on the mirror only adds; a save that left Savee stays until
 * a run without the option (counted as `placementsKept`).
 * A no-flag write is the personal owner only in explicit local open mode.
 * Uses STASH_DB, STASH_STORE_MEDIA and STASH_DATA_HOME like the web app; the dry run reads the library too (saves
 * already in it are counted, not imported). Exit 0 only when every synced board holds exactly its distinct
 * Savee members (two saves of one library item count once, reported as `collapsed`); any incomplete export exits 2
 * before a single write.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { SaveeExportError, applySync, libraryCounts, parseExportStream, planSync } from "./savee-sync";
import { Store, openIdentityStore } from "./store";
import { ensurePersonalOwner } from "./auth";
import { defaultStorePath } from "./config";

const { values } = parseArgs({
  options: { workspace: { type: "string" }, user: { type: "string" }, stream: { type: "string" }, boards: { type: "string" }, "dry-run": { type: "boolean", default: false }, "hold-private-saves": { type: "boolean", default: false } },
});
if (!values.stream || !values.boards) {
  console.error("usage: savee-sync-cli --stream <export.jsonl> --boards <savee board id,...> [--dry-run] [--hold-private-saves]");
  console.error("  --hold-private-saves: no private save comes in; the mirror only adds, a save that left Savee stays until a run without it");
  process.exit(64);
}
const allow = [...new Set(values.boards.split(",").map((s) => s.trim()).filter(Boolean))];
if (allow.length === 0) {
  console.error("savee-sync: --boards names no board");
  process.exit(64);
}

let plan;
try {
  plan = planSync(parseExportStream(readFileSync(values.stream, "utf8")), allow, undefined, { holdPrivateSaves: values["hold-private-saves"] });
} catch (e) {
  if (e instanceof SaveeExportError) {
    console.error(`savee-sync: export refused, nothing written: ${e.message}`);
    process.exit(2);
  }
  throw e;
}

const hold = values["hold-private-saves"];
// The held-private fields appear only with the flag, so the default summary stays as it was.
const summary = {
  boards: plan.boards.map((b) => ({ id: b.board.id, name: b.board.name, saves: b.saves.length, collapsed: b.collapsed, ...(hold ? { heldBackPrivate: b.heldPrivate.length } : {}) })),
  skippedBoards: plan.skippedBoards,
  savesToSync: plan.saves.length,
  heldBack: plan.heldBack.length,
  // Boards with no save to place this run. Still mirrored; with the option nothing placed earlier is taken off.
  ...(hold ? { heldBackPrivate: plan.heldBackPrivate.length, boardsWithNoEligibleSaves: plan.boards.filter((b) => b.saves.length === 0).map((b) => b.board.id) } : {}),
  ...libraryCounts(plan),
};
if (values["dry-run"]) {
  console.log(JSON.stringify({ dryRun: true, ...summary }, null, 2));
  process.exit(0);
}

let store: Store;
if (values.workspace !== undefined || values.user !== undefined) {
  if (!values.workspace || !values.user) throw new Error("--workspace and --user must be supplied together");
  store = new Store({workspaceId:values.workspace,userId:values.user});
} else {
  if (process.env.STASH_AUTH_MODE !== "open" || process.env.STASH_PUBLIC_ORIGIN !== undefined) {
    throw new Error("--workspace and --user are required outside local open mode");
  }
  const identity = openIdentityStore(defaultStorePath());
  try { store = new Store(ensurePersonalOwner(identity), identity.db); }
  catch (e) { identity.db.close(); throw e; }
}
try {
  const report = await applySync(store, plan, { log: (s) => console.error(`savee-sync: ${s}`) });
  // Mirrors with no save at all after the write, read from the store.
  const emptyBoards = report.boards.filter((b) => store.listSaves(b.boardId).length === 0).map((b) => b.savee);
  console.log(JSON.stringify({ at: new Date().toISOString(), ...summary, ...report, ...(hold ? { emptyBoards } : {}) }, null, 2));
  const off = report.boards.filter((b) => b.storeCount !== b.saveeCount);
  if (report.failed.length || off.length) {
    console.error(`savee-sync: ${report.failed.length} saves without media, ${off.length} boards off count`);
    process.exitCode = 1;
  }
} finally {
  store.close();
}
