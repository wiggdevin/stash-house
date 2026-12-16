// Wave 3 (neon-tools-r1-4): run.sh keeps its state (export, plan, report, lock, pre-sync backups) beside the database
// it syncs, so a run on a staging database never touches the live state or rotates the live backups.
// Each run uses a copy of run.sh in a temp root with a stub `claude` that exits 42 right away: nothing reaches Savee,
// the importer or sqlite. The stub's output file (`export.jsonl.tmp`) shows which state folder the run chose.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = resolve(process.cwd(), "../..");
const testRoot = join(root, ".tmp/data-slice2");
mkdirSync(testRoot, { recursive: true });
const temp = mkdtempSync(join(testRoot, "savee-state-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const fakeTools = join(temp, "tools/savee-sync"), bin = join(temp, "bin"), script = join(fakeTools, "run.sh");
mkdirSync(fakeTools, { recursive: true });
mkdirSync(bin);
copyFileSync(join(root, "tools/savee-sync/run.sh"), script);
writeFileSync(join(fakeTools, "export-prompt.txt"), "synthetic export prompt");
writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 42\n", { mode: 0o700 });

/** The state folder one run picked: the only folder holding the stub's export file. */
function stateOf(db: string | undefined): string {
  const env: NodeJS.ProcessEnv = { ...process.env, SAVEE_SYNC_BOARDS: "fixture", SAVEE_SYNC_LOCKED: "1", STASH_AUTH_MODE: "open", PATH: `${bin}:${process.env.PATH}` };
  delete env.STASH_PUBLIC_ORIGIN;
  if (db === undefined) delete env.STASH_DB; else env.STASH_DB = db;
  const r = spawnSync("/bin/sh", [script], { env, cwd: temp, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(42);
  const found = [join(temp, "data"), join(temp, "staging"), temp].flatMap((d) =>
    existsSync(d) ? readdirSync(d).filter((n) => n.startsWith("savee-sync")).map((n) => join(d, n)) : [],
  ).filter((d) => existsSync(join(d, "export.jsonl.tmp")));
  expect(found).toHaveLength(1);
  rmSync(found[0]!, { recursive: true, force: true });
  return found[0]!;
}

describe("savee-sync run.sh state folder (neon-tools-r1-4)", () => {
  it("keeps the installed job's path: the default database and an explicit <root>/data/stash.db both use <root>/data/savee-sync", () => {
    expect(stateOf(undefined)).toBe(join(temp, "data/savee-sync"));
    expect(stateOf(join(temp, "data/stash.db"))).toBe(join(temp, "data/savee-sync"));
  });

  it("puts a staging database's state beside it, never in the live folder", () => {
    mkdirSync(join(temp, "staging"), { recursive: true });
    expect(stateOf(join(temp, "staging/stash.db"))).toBe(join(temp, "staging/savee-sync"));
  });

  it("gives a database with another file name its own folder, even next to the live one", () => {
    expect(stateOf(join(temp, "data/staging-copy.db"))).toBe(join(temp, "data/savee-sync-staging-copy"));
    expect(stateOf(join(temp, "data/stash"))).toBe(join(temp, "data/savee-sync-stash"));
  });
});
