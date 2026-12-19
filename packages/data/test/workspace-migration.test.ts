import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import { GenJobSchema, StashItemSchema } from "@stash/schema";
import { Store } from "../src/store";
import { AgentStore, MakeStore, getBoardPrefs, getMakeVersion, getRenderJob, listCredentials, listFavoriteIds, listRecentSearches, pillBySlug } from "../src/index";
import { ensurePersonalOwner, readAuthSession, signInGoogle } from "../src/auth";
import { IDENTITY_SCHEMA } from "../src/auth-schema";
import { TENANT_TABLES } from "../src/workspace-schema";
import { copyDbFiles, dirManifest, hex32, makeJob, sha256File, writeFsPreload } from "./fixture-store";

vi.setConfig({ testTimeout: 60_000 });
afterEach(() => new Promise<void>((r) => setTimeout(r, 20)));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const dataRoot = join(root, ".tmp/data-slice2"), cli = join(root, "tools/workspaces/migrate.mjs");
const schema = readFileSync(new URL("./fixtures/wave2-wave3.sql", import.meta.url), "utf8");
const dirs: string[] = [], evidence = join(dataRoot, "migration-receipts");
const tables = Object.keys(TENANT_TABLES) as (keyof typeof TENANT_TABLES)[];
type Journal = "rollback" | "wal" | "wal-uncheckpointed";

function fixture(wave: number, journal: Journal = "rollback", corruption?: "collision" | "orphan") {
  mkdirSync(dataRoot, { recursive: true });
  const dir = mkdtempSync(join(dataRoot, `migration-w${wave}-`)), data = join(dir, "data"), before = join(dir, "before");
  dirs.push(dir); mkdirSync(data); mkdirSync(before);
  const path = join(data, "stash.db"), seedPath = journal === "wal-uncheckpointed" ? join(dir, "seed.db") : path;
  const db = new DatabaseSync(seedPath);
  db.exec("PRAGMA foreign_keys = ON;");
  if (journal !== "rollback") db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  db.exec(schema);
  const t = "2026-12-08T00:00:00.000Z", item = StashItemSchema.parse({ ...FIXTURES.recipe, id: `u_${hex32("b")}`, title: `Wave ${wave} sentinel` });
  const makeId = `m_${hex32("c")}`, jobId = `g_${hex32("d")}`, renderId = `r_${hex32("e")}`;
  const job = GenJobSchema.parse(makeJob({ id: jobId, status: wave === 2 ? "success" : "in_progress", model: "fixture-model", prompt: "synthetic prompt", credits: wave, itemId: item.id, createdAt: t, updatedAt: t }));
  const ins = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  ins("INSERT INTO boards VALUES (?,?,?,?,?,?,?,?,?)", "b_parent", "sentinel", item.title, null, item.id, null, 1, t, t);
  ins("INSERT INTO boards VALUES (?,?,?,?,?,?,?,?,?)", "b_child", "child", "Child", null, null, "b_parent", 0, t, t);
  ins("INSERT INTO items VALUES (?,?,?,?,?)", item.id, item.kind, JSON.stringify(item), t, t);
  ins("INSERT INTO saves VALUES (?,?,?,?,?,?,?)", "s_1", "b_child", item.id, null, "a0", "note", t);
  ins("INSERT INTO memberships VALUES (?,?,?,?,?)", item.id, item.id, null, "fixture", "a0");
  ins("INSERT INTO favorites VALUES (?,?,?)", "local", item.id, t);
  ins("INSERT INTO agent_conversations VALUES (?,?,?,?,?,?)", "c_fixture", "library", "Sentinel chat", "00000000-0000-4000-8000-000000000001", t, t);
  ins("INSERT INTO agent_messages VALUES (?,?,?,?,?,?,?)", "m_fixture", "c_fixture", "user", "Sentinel message", "[]", null, t);
  ins("INSERT INTO generation_jobs VALUES (?,?,?,?,?,?,?)", job.id, job.status, item.id, null, JSON.stringify(job), t, t);
  ins("INSERT INTO generation_spend VALUES (?,?,?,?,?)", job.id, "2026-12-08", "mock", wave, t);
  ins("INSERT INTO makes VALUES (?,?,?,?,?,?,?,?,?,?,?)", makeId, "main", "frame", wave === 2 ? "site" : "storyboard", "Sentinel make", "saved", item.id, 1, "{}", t, t);
  ins("INSERT INTO make_versions VALUES (?,?,?,?,?)", makeId, 1, "fixture", "{}", t);
  ins("INSERT INTO render_jobs VALUES (?,?,?,?,?,?,?)", renderId, makeId, wave === 2 ? "done" : "running", 1, null, t, t);
  ins("INSERT INTO pills VALUES (?,?,?,?,?,?,?,?,?)", "p_fixture", "sentinel", "Sentinel pill", "saved", "{}", 0, "a0", t, t);
  ins("INSERT INTO recent_searches VALUES (?,?)", "sentinel", t);
  ins("INSERT INTO board_prefs VALUES (?,?,?,?)", "b_child", "random", wave, t);
  ins("INSERT INTO credentials VALUES (?,?,?,?,?,?,?,?,?,?)", "cr_fixture", "extension", "Fixture", null, "synthetic-digest", "[]", t, null, t, null);
  ins("INSERT INTO credential_usage VALUES (?,?,?)", "cr_fixture", "2026-12-08", 12);
  if (corruption === "collision") db.prepare("INSERT INTO favorites SELECT 'legacy-other',item_id,created_at FROM favorites").run();
  if (corruption === "orphan") { db.exec("PRAGMA foreign_keys=OFF"); ins("INSERT INTO saves VALUES (?,?,?,?,?,?,?)", "s_orphan", "missing-board", item.id, null, "a0", "private-note-sentinel", t); }
  if (journal === "wal-uncheckpointed") copyDbFiles(seedPath, data);
  db.close(); copyDbFiles(path, before);
  return { dir, data, before, path, wave, journal };
}

const runTables = (f: ReturnType<typeof fixture>, action: string, extra: string[] = [], preload?: string) => {
  const receipt = join(f.dir, action.slice(2) + ".json");
  return { ...spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), cli, action, "--phase", "tables", "--data", f.data, "--owner-provider", "google", "--owner-email", "owner@example.test", "--receipt", receipt, ...extra], { encoding: "utf8" }), receipt, wave: f.wave, journal: f.journal };
};
const storePhase = (f: ReturnType<typeof fixture>, action: string, extra: string[] = [], preload?: string) =>
  spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), cli, action, "--phase", "store", "--data", f.data, ...extra], { encoding: "utf8" });
function success(r: ReturnType<typeof runTables>, label: string) {
  expect(r.status, r.stderr).toBe(0);
  mkdirSync(evidence, { recursive: true });
  copyFileSync(r.receipt, join(evidence, `wave${r.wave}${r.journal === "rollback" ? "" : "-" + r.journal}-${label}.json`));
  return JSON.parse(readFileSync(r.receipt, "utf8"));
}
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe.each([2, 3])("wave %i synthetic migration", (wave) => {
  it("dry-run, apply, verify, reapply, runtime reads, and key isolation", { timeout: 30_000 }, () => {
    const f = fixture(wave), original = sha256File(f.path), frozen = dirManifest(f.data), before = dirManifest(f.before);
    expect(() => new Store({ workspaceId: "personal", userId: "fixture" }, f.path)).toThrow(/unmigrated stash.db/);
    expect([success(runTables(f, "--dry-run"), "dry-run").phase, sha256File(f.path), dirManifest(f.data), dirManifest(f.before)]).toEqual(["tables", original, frozen, before]);
    const applied = success(runTables(f, "--apply"), "apply");
    expect([applied.status, Object.keys(applied.tables).sort()]).toEqual(["applied", [...tables].sort()]);
    const migrated = sha256File(f.path), migratedFiles = dirManifest(f.data);
    expect(migrated).not.toBe(original);
    expect([success(runTables(f, "--verify", ["--before", f.before]), "verify").status, success(runTables(f, "--apply"), "reapply").status, dirManifest(f.data), dirManifest(f.before), sha256File(f.path)])
      .toEqual(["verified", "already-applied", migratedFiles, before, migrated]);

    mkdirSync(join(f.data, "store"));
    expect(storePhase(f, "--apply").status).toBe(0);
    vi.stubEnv("STASH_STORE_MEDIA", join(f.data, "store"));
    const db = new DatabaseSync(f.path); db.exec("PRAGMA foreign_keys = ON;");
    try {
      const owner = db.prepare("SELECT user_id FROM workspace_members WHERE workspace_id='personal' AND role='owner'").get()!.user_id as string;
      const store = new Store({ workspaceId: "personal", userId: owner }, db);
      expect([store.listItems().map((i) => i.title), store.listBoards().length]).toEqual([[`Wave ${wave} sentinel`], 2]);
      expect([signInGoogle({ db }, "wrong", "other@example.test", "other@example.test", null), readAuthSession({ db }, signInGoogle({ db }, "fixture-sub", "owner@example.test", "owner@example.test", null))?.userId, signInGoogle({ db }, "diff-sub", "owner@example.test", "owner@example.test", null)])
        .toEqual([null, owner, null]);

      db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(owner);
      for (const table of tables) {
        expect(db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='other'`).get()!.n, table).toBe(0);
        expect(db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='personal'`).get()!.n, table).toBe(table === "boards" ? 2 : ["credentials", "credential_usage"].includes(table) ? 0 : 1);
      }
      const gen = db.prepare("SELECT status,json FROM generation_jobs").get()!;
      expect([db.prepare("PRAGMA foreign_key_check").all(), gen.status, GenJobSchema.parse(JSON.parse(gen.json as string)).status, db.prepare("SELECT status FROM render_jobs").get()!.status, db.prepare("SELECT claude_session FROM agent_conversations").get()!.claude_session])
        .toEqual([[], wave === 2 ? "success" : "failure", wave === 2 ? "success" : "failure", wave === 2 ? "done" : "failed", null]);
      expect([readFileSync(f.path).includes(Buffer.from("synthetic-digest")), readFileSync(f.path).includes(Buffer.from("00000000-0000-4000-8000-000000000001")), db.prepare("SELECT credential_id, bytes FROM retired_credential_usage WHERE workspace_id='personal'").all()])
        .toEqual([false, false, [{ credential_id: "cr_fixture", bytes: 12 }]]);
      expect(() => db.prepare("INSERT INTO boards SELECT 'other',created_by,id,slug,title,description,cover,parent_id,is_private,created_at,updated_at FROM boards WHERE id='b_child'").run()).toThrow();
      expect(() => db.prepare("INSERT INTO saves SELECT 'other',created_by,id,board_id,item_id,part,ord,note,saved_at FROM saves").run()).toThrow();

      const itemId = `u_${hex32("b")}`, makeId = `m_${hex32("c")}`, jobId = `g_${hex32("d")}`, other = new Store({ workspaceId: "other", userId: owner }, db), agent = new AgentStore(store);
      expect([store.getBoard("b_child")?.itemCount, store.listSaves("b_child")[0]?.itemId, store.listMemberships(itemId).length, listFavoriteIds(store), agent.listConversations("library").length, agent.listMessages("c_fixture")[0]?.text, agent.getJob(jobId)?.status, agent.spentOn("2026-12-08")])
        .toEqual([1, itemId, 1, [itemId], 1, "Sentinel message", wave === 2 ? "success" : "failure", wave]);
      expect([new MakeStore(store).get(makeId)?.title, getMakeVersion(store, makeId, 1)?.kind, getRenderJob(store, `r_${hex32("e")}`)?.status, pillBySlug(store, "sentinel")?.label, listRecentSearches(store)[0]?.q, getBoardPrefs(store, "b_child").seed, listCredentials(store, "extension")])
        .toEqual(["Sentinel make", "fixture", wave === 2 ? "done" : "failed", "Sentinel pill", "sentinel", wave, []]);
      expect([other.listItems(), other.listBoards(), new AgentStore(other).listConversations("library"), new MakeStore(other).list()]).toEqual([[], [], [], []]);
    } finally { db.close(); }
  });

  it("rejects colliding rows and unknown phase without changing bytes, and allows cross-workspace/actor key reuse", () => {
    const fCol = fixture(wave, "rollback", "collision"), origCol = sha256File(fCol.path), frzCol = dirManifest(fCol.data), rCol = runTables(fCol, "--apply");
    expect([rCol.status !== 0, /unique constraint/i.test(rCol.stderr), sha256File(fCol.path), dirManifest(fCol.data)]).toEqual([true, true, origCol, frzCol]);
    expect(JSON.parse(readFileSync(rCol.receipt, "utf8"))).toMatchObject({ status: "failed", inputHash: origCol, outputHash: origCol });

    const fUnk = fixture(wave), origUnk = sha256File(fUnk.path);
    expect([runTables(fUnk, "--apply", ["--phase", "store"]).status !== 0, sha256File(fUnk.path)]).toEqual([true, origUnk]);

    const f = fixture(wave);
    expect(runTables(f, "--apply").status).toBe(0);
    const db = new DatabaseSync(f.path); db.exec("PRAGMA foreign_keys = ON;");
    try {
      const owner = db.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id as string;
      db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(owner);
      db.prepare("INSERT INTO users(id,created_at) VALUES ('second-user',0)").run();
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('personal','second-user','member',0,0)").run();
      const clone = (table: string, scope: "workspace" | "user", actor: string) => {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => String(r.name));
        db.prepare(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(",")}) SELECT ${cols.map((c) => (c === (scope === "workspace" ? "workspace_id" : actor) ? "?" : `"${c}"`)).join(",")} FROM "${table}" WHERE workspace_id='personal' AND "${actor}"=? ORDER BY rowid`)
          .run(scope === "workspace" ? "other" : "second-user", owner);
      };
      for (const table of tables) {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
        for (const name of ["workspace_id", TENANT_TABLES[table]]) expect(cols.find((c) => c.name === name)?.notnull, `${table}.${name}`).toBe(1);
        if (!["credentials", "credential_usage"].includes(table)) clone(table, "workspace", TENANT_TABLES[table]);
      }
      for (const ws of ["personal", "other"]) {
        db.prepare("INSERT INTO credentials(workspace_id,user_id,id,kind,name,hash,scopes_json,created_at,expires_at) VALUES (?,?,'cr_same','extension',?,?,'[]','fixture','fixture')").run(ws, owner, ws, `fixture-digest-${ws}`);
        db.prepare("INSERT INTO credential_usage VALUES (?,?,'cr_same','2026-12-08',10)").run(ws, owner);
      }
      for (const table of tables) {
        const a = db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='personal'`).get()!.n;
        expect([db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='other'`).get()!.n, Number(a) > 0], table).toEqual([a, true]);
      }
      for (const table of ["favorites", "pills", "recent_searches", "board_prefs", "agent_conversations", "agent_messages"] as const) {
        clone(table, "user", "user_id");
        expect(db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE workspace_id='personal' AND user_id='second-user'`).get()!.n, table).toBe(1);
      }
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { db.close(); }
  });
});

it("preserves pre-existing identity, reports orphan keys without payload, and cleans only marked stale dirs", () => {
  const f = fixture(3), db = new DatabaseSync(f.path); db.exec(IDENTITY_SCHEMA);
  const owner = ensurePersonalOwner({ db }), tok = signInGoogle({ db }, "pre-existing-subject", "owner@example.test", "owner@example.test", null);
  expect(readAuthSession({ db }, tok)?.userId).toBe(owner.userId);
  db.close(); copyFileSync(f.path, join(f.before, "stash.db"));
  expect([runTables(f, "--apply").status, runTables(f, "--verify", ["--before", f.before]).status]).toEqual([0, 0]);
  const m = new DatabaseSync(f.path);
  try { expect([m.prepare("SELECT count(*) AS n FROM users").get()!.n, m.prepare("SELECT user_id FROM identities WHERE subject='pre-existing-subject'").get()!.user_id]).toEqual([1, owner.userId]); } finally { m.close(); }

  const fo = fixture(2, "rollback", "orphan"), inO = dirManifest(fo.data), ro = runTables(fo, "--apply");
  expect([ro.status !== 0, dirManifest(fo.data)]).toEqual([true, inO]);
  for (const text of [ro.stderr, readFileSync(ro.receipt, "utf8")]) { expect(text).toContain("saves"); expect(text).toContain("s_orphan"); expect(text).not.toContain("private-note-sentinel"); }

  const fs = fixture(2), stale = join(fs.data, ".migration-stale"), unrelated = join(fs.data, ".migration-unrelated");
  mkdirSync(stale, { mode: 0o700 }); mkdirSync(unrelated);
  writeFileSync(join(stale, ".stash-workspace-migration.json"), JSON.stringify({ format: "stash-workspace-migration-v1", source: fs.path, pid: 2147483647, phase: "building" }));
  writeFileSync(join(stale, "legacy-copy"), "synthetic"); writeFileSync(join(unrelated, "untouched"), "fixture");
  expect([runTables(fs, "--dry-run").status, existsSync(stale), runTables(fs, "--apply").status, existsSync(stale), readFileSync(join(unrelated, "untouched"), "utf8")]).toEqual([0, true, 0, false, "fixture"]);
});

describe.each([{ wave: 2, journal: "wal" as const }, { wave: 3, journal: "wal-uncheckpointed" as const }])("WAL migration $wave ($journal)", ({ wave, journal }) => {
  it("preserves frozen WAL input, verifies against untouched WAL, and preserves WAL on failed apply", () => {
    const f = fixture(wave, journal), before = dirManifest(f.before), input = dirManifest(f.data);
    if (journal === "wal-uncheckpointed") {
      expect(Object.keys(input)).toContain("stash.db-wal");
      const mainOnly = join(f.dir, "main-only.db"); copyFileSync(f.path, mainOnly);
      const db = new DatabaseSync(mainOnly, { readOnly: true });
      try { expect(db.prepare("SELECT name FROM sqlite_master WHERE name='boards'").get()).toBeUndefined(); } finally { db.close(); }
    }
    expect([success(runTables(f, "--dry-run"), "dry-run").status, dirManifest(f.data)]).toEqual(["dry-run", input]);
    const applied = success(runTables(f, "--apply"), "apply"), migrated = dirManifest(f.data);
    expect([applied.tables.boards, applied.tables.items, Object.keys(migrated)]).toEqual([expect.objectContaining({ before: 2, after: 2 }), expect.objectContaining({ before: 1, after: 1 }), ["stash.db"]]);
    expect([success(runTables(f, "--verify", ["--before", f.before]), "verify").status, success(runTables(f, "--apply"), "reapply").status, dirManifest(f.data), dirManifest(f.before)])
      .toEqual(["verified", "already-applied", migrated, before]);

    const rb = fixture(wave), wal = fixture(wave, journal);
    expect(runTables(rb, "--apply").status).toBe(0);
    const wb = dirManifest(wal.before);
    expect([runTables(rb, "--verify", ["--before", wal.before]).status, dirManifest(wal.before)]).toEqual([0, wb]);

    const fc = fixture(wave, journal, "collision"), ci = dirManifest(fc.data);
    expect([runTables(fc, "--apply").status !== 0, dirManifest(fc.data)]).toEqual([true, ci]);
  });
});

describe("tables-phase swap faults, recovery & idle holder", () => {
  it.each([{ wave: 2, journal: "rollback" as const }, { wave: 3, journal: "wal-uncheckpointed" as const }])("restores source on rename failure ($journal)", ({ wave, journal }) => {
    const f = fixture(wave, journal), input = dirManifest(f.data), obs = join(f.dir, "obs.json");
    const preload = writeFsPreload(f.dir, "fail-swap.mjs", `const orig = fs.renameSync;
      fs.renameSync = (s, d) => { if (d === ${JSON.stringify(f.path)} && String(s).includes(".migration-")) { fs.writeFileSync(${JSON.stringify(obs)}, JSON.stringify({ receipt: JSON.parse(fs.readFileSync(${JSON.stringify(join(f.dir, "apply.json"))}, "utf8")).status, mode: fs.statSync(new URL("file://" + s).pathname.split("/").slice(0, -1).join("/")).mode & 0o777 })); throw Error("simulated swap failure"); } return orig(s, d); };`);
    const r = runTables(f, "--apply", [], preload);
    expect([r.status !== 0, dirManifest(f.data), JSON.parse(readFileSync(r.receipt, "utf8")).status]).toEqual([true, input, "failed"]);
    expect(JSON.parse(readFileSync(obs, "utf8"))).toMatchObject({ receipt: "swapping", mode: 0o700 });
  });

  it("recovers interrupted swaps before/after main rename and rolls back receipt failure", () => {
    const f1 = fixture(3, "wal-uncheckpointed");
    const p1 = writeFsPreload(f1.dir, "int.mjs", `const r = fs.renameSync; fs.renameSync = (s, d) => { if (d === ${JSON.stringify(f1.path)} && String(s).includes(".migration-")) process.exit(91); return r(s, d); };`);
    expect(runTables(f1, "--apply", [], p1).status).toBe(91);
    const mid = dirManifest(f1.data);
    expect([runTables(f1, "--dry-run").status !== 0, dirManifest(f1.data), runTables(f1, "--apply").status, runTables(f1, "--verify", ["--before", f1.before]).status]).toEqual([true, mid, 0, 0]);

    const f2 = fixture(3, "wal-uncheckpointed");
    const p2 = writeFsPreload(f2.dir, "after.mjs", `const r = fs.renameSync; fs.renameSync = (s, d) => { if (d === ${JSON.stringify(f2.path)} && String(s).includes(".migration-")) { r(s, d); process.exit(92); } return r(s, d); };`);
    const r2 = runTables(f2, "--apply", [], p2);
    expect([r2.status, JSON.parse(readFileSync(r2.receipt, "utf8")).status]).toEqual([92, "swapping"]);
    expect([success(runTables(f2, "--apply"), "recovered-swap").status, Object.keys(dirManifest(f2.data)), runTables(f2, "--verify", ["--before", f2.before]).status]).toEqual(["already-applied", ["stash.db"], 0]);

    const f3 = fixture(3, "wal-uncheckpointed"), in3 = dirManifest(f3.data);
    const p3 = writeFsPreload(f3.dir, "rec.mjs", `const r = fs.renameSync; fs.renameSync = (s, d) => { if (d === ${JSON.stringify(join(f3.dir, "apply.json"))} && JSON.parse(fs.readFileSync(s, "utf8")).status === "applied") throw Error("simulated receipt failure"); return r(s, d); };`);
    const r3 = runTables(f3, "--apply", [], p3);
    expect([r3.status !== 0, dirManifest(f3.data), JSON.parse(readFileSync(r3.receipt, "utf8")).status]).toEqual([true, in3, "failed"]);
  });

  it.each(["rollback", "wal"] as const)("refuses --apply while another process holds an idle connection (%s)", async (journal) => {
    const f = fixture(3, journal);
    const holder = spawn(process.execPath, ["-e", `const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1]);db.prepare("SELECT count(*) FROM boards").get();console.log("ready");setInterval(()=>{},1000);`, f.path], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((res, rej) => { holder.stdout.once("data", () => res()); holder.once("exit", (c) => rej(new Error(`exit ${c}`))); });
      const input = dirManifest(f.data), refused = runTables(f, "--apply");
      expect([refused.status !== 0, refused.stderr.includes(`open in another process (pid ${holder.pid})`), dirManifest(f.data), runTables(f, "--dry-run").status]).toEqual([true, true, input, 0]);
    } finally { holder.kill("SIGKILL"); await new Promise((r) => holder.once("exit", r)); }
    expect(runTables(f, "--apply").status).toBe(0);
  });
});

function storeFixture(wave: number, journal: Journal = "rollback") {
  const f = fixture(wave, journal);
  expect(runTables(f, "--apply").status).toBe(0);
  const media = join(f.data, "store"), before = join(f.dir, "pre-store");
  const file = `u_${hex32("a")}.png`, makeId = `m_${hex32("c")}`, setId = `wr_${"d".repeat(16)}`;
  const png = Buffer.from([137, 80, 78, 71, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]), makeRel = `makes/${makeId}/export-fixture.png`;
  for (const d of [join(media, "uploads"), join(media, "makes", makeId), join(media, "web-refs", setId)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(media, "uploads", file), png); writeFileSync(join(media, makeRel), png);
  writeFileSync(join(media, "web-refs", `${setId}.json`), JSON.stringify({ id: setId, source: "inspo", q: "fixture", used: "fixture", coverage: "none", results: [], createdAt: "2026-12-08T00:00:00.000Z" }));
  writeFileSync(join(media, "web-refs", setId, "0.png"), png);
  const seed = new DatabaseSync(f.path);
  seed.prepare("UPDATE items SET json=json_set(json,'$.cover',json(?))").run(JSON.stringify({ media: { root: "store", path: `uploads/${file}` }, width: 1, height: 1 }));
  seed.prepare("UPDATE makes SET json=json(?)").run(JSON.stringify({ outputs: [{ kind: "png", media: { root: "store", path: makeRel }, width: 1, height: 1, bytes: png.length, rev: 1, createdAt: "2026-12-08T00:00:00.000Z" }], madeFrom: [], spec: null }));
  seed.close();
  if (journal === "wal-uncheckpointed") {
    const walSeed = join(f.dir, "tables-wal.db"); copyFileSync(f.path, walSeed);
    const db = new DatabaseSync(walSeed); db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE boards SET title=title||' WAL';");
    copyDbFiles(walSeed, f.data); db.close();
  }
  mkdirSync(before); copyDbFiles(f.path, before); cpSync(media, join(before, "store"), { recursive: true });
  return { ...f, media, storeBefore: before, file };
}

describe("store phase migration & recovery", () => {
  it.each([{ wave: 2, journal: "rollback" as const }, { wave: 3, journal: "wal-uncheckpointed" as const }])("publishes, verifies and reapplies wave $wave", ({ wave, journal }) => {
    const f = storeFixture(wave, journal), input = dirManifest(f.data), before = dirManifest(f.storeBefore);
    expect([storePhase(f, "--dry-run").status, dirManifest(f.data)]).toEqual([0, input]);
    const applied = storePhase(f, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(sha256File(join(f.media, "workspaces", "personal", "uploads", f.file))).toBe(sha256File(join(f.media, "uploads", f.file)));
    const output = dirManifest(f.data), reapply = storePhase(f, "--apply");
    expect([storePhase(f, "--verify", ["--before", f.storeBefore]).status, reapply.status, JSON.parse(reapply.stdout).status, JSON.parse(applied.stdout).registry, dirManifest(f.data), dirManifest(f.storeBefore)])
      .toEqual([0, 0, "already-applied", { uploads: 1, sets: 1, references: 2, missingReferences: [] }, output, before]);
  });

  it.each(["copy", "space", "publish", "db-rename"] as const)("caught %s failure leaves inputs unchanged", (phase) => {
    const f = storeFixture(2), input = dirManifest(f.data);
    const preload = writeFsPreload(f.dir, "fault.mjs", `const origCopy = fs.copyFileSync, origRename = fs.renameSync; let n = 0;
      const phase = ${JSON.stringify(phase)}, pub = ${JSON.stringify(join(f.media, "workspaces"))}, db = ${JSON.stringify(f.path)};
      if (phase === "space") fs.statfsSync = () => ({ bavail: 0n, bsize: 4096n });
      fs.copyFileSync = (s, d, ...a) => { if (phase === "copy" && String(d).includes(".store-media-") && ++n === 2) throw Error("injected copy"); return origCopy(s, d, ...a); };
      fs.renameSync = (s, d) => { if ((phase === "publish" && d === pub) || (phase === "db-rename" && d === db)) throw Error("injected rename"); return origRename(s, d); };`);
    expect([storePhase(f, "--apply", [], preload).status !== 0, dirManifest(f.data)]).toEqual([true, input]);
  });

  it.each(["before-publish", "before-marker", "after-marker"] as const)("recovers a hard kill %s", (cut) => {
    const f = storeFixture(3, "wal-uncheckpointed");
    const preload = writeFsPreload(f.dir, "kill.mjs", `const rename = fs.renameSync, cut = ${JSON.stringify(cut)}, db = ${JSON.stringify(f.path)}, pub = ${JSON.stringify(join(f.media, "workspaces"))};
      fs.renameSync = (s, d) => { if ((cut === "before-publish" && d === pub) || (cut === "before-marker" && d === db)) process.kill(process.pid, "SIGKILL"); const v = rename(s, d); if (cut === "after-marker" && d === db) process.kill(process.pid, "SIGKILL"); return v; };`);
    expect(storePhase(f, "--apply", [], preload).signal).toBe("SIGKILL");
    const mid = dirManifest(f.data);
    expect([storePhase(f, "--dry-run").status !== 0, dirManifest(f.data), storePhase(f, "--apply").status, storePhase(f, "--verify", ["--before", f.storeBefore]).status]).toEqual([true, mid, 0, 0]);
  });

  it("refuses idle holder, unknown publication, rollback journal, unmatched stages; rolls back receipt fail & killed dry-run", () => {
    const f = storeFixture(2), db = new DatabaseSync(f.path), b1 = dirManifest(f.data);
    try { expect([/open in another process/.test(storePhase(f, "--apply").stderr), dirManifest(f.data)]).toEqual([true, b1]); } finally { db.close(); }

    const ws = join(f.media, "workspaces"); mkdirSync(ws); writeFileSync(join(ws, "unknown"), "fixture");
    const b2 = dirManifest(f.data);
    expect([storePhase(f, "--apply").status !== 0, dirManifest(f.data)]).toEqual([true, b2]);
    rmSync(ws, { recursive: true }); writeFileSync(f.path + "-journal", "pending");
    const b3 = dirManifest(f.data);
    expect([storePhase(f, "--dry-run").status === 0, storePhase(f, "--apply").status === 0, dirManifest(f.data)]).toEqual([false, false, b3]);
    rmSync(f.path + "-journal");

    const ms = join(f.media, ".store-media-orphan"), ds = join(f.data, ".store-db-orphan");
    for (const d of [ms, ds]) { mkdirSync(d, { mode: 0o700 }); writeFileSync(join(d, "fixture"), "retain"); }
    const rOrph = storePhase(f, "--apply");
    expect([rOrph.status !== 0, rOrph.stderr.includes(ms), rOrph.stderr.includes(ds), rOrph.stderr.includes("rerun the same --apply command")]).toEqual([true, true, true, true]);

    const fr = storeFixture(3, "wal-uncheckpointed"), ir = dirManifest(fr.data), target = join(fr.dir, "r.json");
    const pr = writeFsPreload(fr.dir, "rf.mjs", `const r = fs.renameSync; fs.renameSync = (s, d) => { if (d === ${JSON.stringify(target)} && JSON.parse(fs.readFileSync(s, "utf8")).status === "applied") throw Error("receipt fail"); return r(s, d); };`);
    expect([storePhase(fr, "--apply", ["--receipt", target], pr).status !== 0, dirManifest(fr.data), JSON.parse(readFileSync(target, "utf8")).status]).toEqual([true, ir, "failed"]);

    const fk = storeFixture(3, "wal-uncheckpointed"), ik = dirManifest(fk.data), tmp = join(fk.dir, "dry");
    mkdirSync(tmp, { mode: 0o700 }); vi.stubEnv("TMPDIR", tmp);
    const pk = writeFsPreload(fk.dir, "kd.mjs", `const c = fs.copyFileSync, rt = ${JSON.stringify(fk.media + "/")}; let n = 0; fs.copyFileSync = (s, d, ...a) => { const v = c(s, d, ...a); if (String(s).startsWith(rt) && ++n === 2) process.kill(process.pid, "SIGKILL"); return v; };`);
    expect([storePhase(fk, "--dry-run", [], pk).signal, dirManifest(fk.data), storePhase(fk, "--dry-run").status, storePhase(fk, "--apply").status]).toEqual(["SIGKILL", ik, 0, 0]);
  });
});
