import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { UPLOAD_PATH_PATTERN } from "@stash/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// The tools sit outside the pnpm workspace, so their tests live here, where CI runs them.
// @ts-expect-error plain ESM tool without types
import { readFullBackup, restoreFullBackup, takeFullBackup } from "../../../tools/backup/core.mjs";
// @ts-expect-error plain ESM tool without types
import { UPLOAD } from "../../../tools/backup/references.mjs";
// @ts-expect-error plain ESM tool without types
import { contentDigest } from "../../../tools/switch/core.mjs";
import { MP4, PNG, dirManifest, fixtureStore, hex32, writeFsPreload, type FixtureStore } from "./fixture-store";

const { MakeStore, addMakeVersion, buildUserItem, canvasDbPath, deleteUploads, markAgentChange, saveUpload, sweepWorkspaceUploads, uploadExists, uploadPathsOf } = await import("../src/index");
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const Y = createRequire(join(repo, "packages/doc/package.json"))("yjs");
const RUN = `r_${hex32("7")}`, WEB_REFS = "wr_0123456789abcdef";
let work = "", n = 0;
const open: FixtureStore[] = [];

beforeAll(() => { work = realpathSync(mkdtempSync(join(tmpdir(), "stash-backup-"))); vi.stubEnv("STASH_DATA_HOME", join(work, "read-only-home")); mkdirSync(join(work, "read-only-home")); });
afterEach(() => { for (const s of open.splice(0)) s.close(); vi.restoreAllMocks(); });
afterAll(() => { vi.unstubAllEnvs(); rmSync(work, { recursive: true, force: true }); });

const openStore = (path: string) => { const s = fixtureStore(path); open.push(s); return s; };
const personal = (dir: string, rel = "") => join(dir, "store/workspaces/personal", rel);
const put = (path: string, body: string | Uint8Array) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, body); };
const withDb = <T>(path: string, fn: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(path); try { return fn(db); } finally { db.close(); } };
const digest = (path: string) => withDb(path, (db) => contentDigest(db));
const media = (rel: string) => `store/workspaces/personal/${rel}`;
/** Another process that goes on adding to a file for as long as `during` runs. */
async function whileGrowing(path: string, during: () => Promise<void>) {
  const child = spawn(process.execPath, ["-e", `const fs=require("fs"),fd=fs.openSync(${JSON.stringify(path)},"a");console.log("writing");setInterval(()=>fs.writeSync(fd,"more"),1)`], { stdio: ["ignore", "pipe", "inherit"] });
  try { await new Promise((ready) => child.stdout!.once("data", ready)); await during(); } finally { child.kill("SIGKILL"); }
}

/** Appends one edit to a canvas document, as the sync server stores it. */
function drawOnCanvas(dir: string, canvasId: string, key: string, value: unknown) {
  const doc = new Y.Doc();
  doc.getMap("artboards").set(key, value);
  withDb(join(dir, "canvas.db"), (db) => db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,'personal',?,NULL,?,0)").run(`workspace:personal:project:${canvasId}`, canvasId, Y.encodeStateAsUpdate(doc)));
}

/** A live folder with something in every store. */
function seed() {
  const dir = join(work, `case-${++n}`), out = join(dir, "backups");
  mkdirSync(join(dir, "live"), { recursive: true }); mkdirSync(out);
  const live = join(dir, "live"), store = openStore(join(live, "stash.db"));
  const saveImage = (bytes = PNG) => {
    const { path } = saveUpload(bytes, store);
    return { path, item: store.putItem(buildUserItem({ kind: "image", title: "Picture", payload: { media: { root: "store", path }, width: null, height: null } })) };
  };
  const image = saveImage(), clip = saveUpload(MP4, store).path;
  withDb(join(live, "canvas.db"), (db) => db.exec("PRAGMA journal_mode=WAL")); // as the sync server opens it
  store.registerCanvas("board", "Board");
  drawOnCanvas(live, "board", "a", { media: { root: "store", path: image.path } });
  const makes = new MakeStore(store), make = (makeType: "clip" | "site") => makes.update(makes.ensure({ canvasId: "board", frameId: makeType, makeType, title: makeType }).id, {}, { bumpRev: true }), film = make("clip"), site = make("site");
  const film1 = `makes/${film.id}/clip/clip-r1-abc.mp4`, siteDir = `makes/${site.id}/site`;
  put(personal(live, film1), MP4);
  makes.addOutput(film.id, { kind: "mp4", media: { root: "store", path: film1 }, width: 1, height: 1, bytes: MP4.length } as never);
  put(personal(live, `${siteDir}/r1/index.html`), "<img src=../media/m-1.png>"); put(personal(live, `${siteDir}/r1/styles.css`), "a{}"); put(personal(live, `${siteDir}/media/m-1.png`), PNG);
  addMakeVersion(store, site.id, 1, "build", { rev: 1, pages: [{ path: "/", title: "Home", file: "index.html" }] });
  store.registerWebRefSet(WEB_REFS, "2026-12-01T00:00:00.000Z"); put(personal(live, `web-refs/${WEB_REFS}.json`), "{}");
  mkdirSync(personal(live, `makes/${film.id}/empty`));
  markAgentChange(store, RUN, 1);
  put(join(live, "agent-run-journal", `${RUN}.jsonl`), '{"v":1,"t":"run"}\n');
  const input = { db: join(live, "stash.db"), canvas: join(live, "canvas.db"), store: join(live, "store"), library: null as string | null, out };
  return { dir, live, out, store, image, clip, film, film1, site, siteDir, saveImage, input, target: join(dir, "restored") };
}
type Case = ReturnType<typeof seed>;
const closeAll = () => { for (const s of open.splice(0)) s.close(); };

/** Every upload row has its file with the right size, and every upload file has its row, so the app's own clean-up works. */
function expectWhole(dir: string, store: FixtureStore) {
  const rows = store.db.prepare("SELECT path, bytes FROM uploads").all() as { path: string; bytes: number }[];
  for (const r of rows) { expect(uploadExists(r.path, store), r.path).toBe(true); expect(statSync(personal(dir, r.path)).size, r.path).toBe(r.bytes); }
  expect(readdirSync(personal(dir, "uploads")).map((f) => `uploads/${f}`).sort()).toEqual(rows.map((r) => r.path).sort());
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  sweepWorkspaceUploads({ db: store.db });
  expect(warned.mock.calls).toEqual([]);
}

/**
 * A second process that writes like the app: an upload finishes its file inside the transaction that adds its row, a
 * delete removes the file before its row, and a canvas edit goes into canvas.db inside a stash.db transaction.
 */
const WRITER = `
import { DatabaseSync } from "node:sqlite"; import { writeFileSync, rmSync } from "node:fs"; import { randomBytes } from "node:crypto";
const [dir, user] = process.argv.slice(2), db = new DatabaseSync(dir + "/stash.db", { timeout: 5000 }), canvas = new DatabaseSync(dir + "/canvas.db", { timeout: 5000 });
canvas.exec("PRAGMA journal_mode=WAL");
const tx = (fn) => { db.exec("BEGIN IMMEDIATE"); fn(); db.exec("COMMIT"); }, kept = [];
for (let i = 0; ; i++) {
  const name = "u_" + randomBytes(16).toString("hex") + ".png", path = "uploads/" + name, at = dir + "/store/workspaces/personal/", bytes = randomBytes(2000 + i % 5000);
  tx(() => { writeFileSync(at + path, bytes, { flag: "wx" }); db.prepare("INSERT INTO uploads VALUES ('personal',?,?,?,'image',?,?,'ready')").run(name, path, user, bytes.length, new Date().toISOString()); });
  kept.push(path);
  if (i % 3 === 2) { const old = kept.shift(); tx(() => { rmSync(at + old); db.prepare("DELETE FROM uploads WHERE path=?").run(old); }); }
  tx(() => db.prepare("INSERT INTO canvases VALUES ('personal',?,'c',?,'2026-12-01',NULL)").run("c" + i, user));
  tx(() => canvas.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,'personal',?,NULL,?,0)").run("workspace:personal:project:c" + i, "c" + i, new Uint8Array([0, 0])));
  if (i === 20) console.log("writing");
  await new Promise((done) => setTimeout(done, 15));
}`;

describe("backup and restore of every store", { timeout: 60_000 }, () => {
  it("backs up while another process writes, then restores everything after the live folder is gone", async () => {
    const c = seed(), writer = join(c.dir, "writer.mjs");
    writeFileSync(writer, WRITER);
    const child = spawn(process.execPath, [writer, c.live, c.store.scope.userId], { stdio: ["ignore", "pipe", "inherit"] });
    let done: { folder: string };
    try {
      await new Promise((ready, fail) => { child.stdout!.once("data", ready); child.once("exit", () => fail(new Error("the writer stopped"))); });
      const count = () => Number(c.store.db.prepare("SELECT count(*) n FROM canvases").get()!.n), before = count();
      done = await takeFullBackup(c.input);
      expect(count(), "the writer went on during the backup").toBeGreaterThan(before);
      expect(child.exitCode).toBe(null);
    } finally { child.kill("SIGKILL"); await new Promise((gone) => (child.exitCode !== null || child.signalCode !== null ? gone(0) : child.once("exit", gone))); }
    closeAll(); rmSync(c.live, { recursive: true });

    const restored = restoreFullBackup({ from: done.folder, to: c.target }), manifest = readFullBackup(done.folder);
    expect(digest(join(c.target, "stash.db"))).toEqual(manifest.databases["stash.db"]);
    expect(digest(join(c.target, "canvas.db"))).toEqual(manifest.databases["canvas.db"]);
    expect(restored.env).toEqual({ STASH_DB: join(c.target, "stash.db"), STASH_CANVAS_DB: join(c.target, "canvas.db"), STASH_STORE_MEDIA: join(c.target, "store") });
    const store = openStore(join(c.target, "stash.db"));
    expect(uploadPathsOf(store.getItem(c.image.item.id)!)).toEqual([c.image.path]);
    expect(readFileSync(personal(c.target, c.image.path))).toEqual(Buffer.from(PNG));
    expectWhole(c.target, store);
    // Both databases come from one moment: each canvas has its document, except the one the writer had just added.
    const documents = withDb(join(c.target, "canvas.db"), (db) => db.prepare("SELECT DISTINCT canvas_id id FROM doc_updates").all().map((r) => String(r.id))), canvases = store.listCanvases().map((r) => String(r.id));
    expect(documents.filter((id) => !canvases.includes(id))).toEqual([]);
    expect(canvases.filter((id) => !documents.includes(id)).length).toBeLessThanOrEqual(1);
  });

  it("restores the same rows, bytes, folders, times and private modes, and never touches the source", async () => {
    const c = seed(), when = new Date(1_766_000_000_123), library = join(c.dir, "library");
    utimesSync(personal(c.live, c.image.path), when, when);
    put(join(library, "library.json"), "{}"); put(join(library, "media/one.png"), PNG); put(join(library, ".git/HEAD"), "x");
    put(personal(c.live, ".DS_Store"), "finder");
    const live = { ...dirManifest(join(c.live, "store")) }, rows = [digest(c.input.db), digest(c.input.canvas)];
    const done = await takeFullBackup({ ...c.input, library });
    expect(dirManifest(join(c.live, "store"))).toEqual(live);
    writeFileSync(join(done.folder, "files", ".DS_Store"), "Finder opened the backup");
    mkdirSync(c.target, { mode: 0o755 }); chmodSync(c.target, 0o755);
    const restored = restoreFullBackup({ from: done.folder, to: c.target });
    rmSync(personal(c.live, ".DS_Store"));
    expect([digest(join(c.target, "stash.db")), digest(join(c.target, "canvas.db"))]).toEqual(rows);
    for (const part of ["store", "agent-run-journal"]) expect(dirManifest(join(c.target, part)), part).toEqual(dirManifest(join(c.live, part)));
    expect(dirManifest(join(c.target, "library"))).toMatchObject({ "library.json": expect.any(String), media: { "one.png": expect.any(String) } });
    expect([existsSync(join(c.target, "library/.git")), done.leftOut.map((f: { path: string }) => f.path), restored.env.STASH_DATA_HOME]).toEqual([false, ["library/.git"], join(c.target, "library")]);
    // The app finds a picture's caption by its size and whole millisecond.
    expect(Math.floor(statSync(personal(c.target, c.image.path)).mtimeMs)).toBe(when.getTime());
    const modes = (dir: string): string[] => [dir, ...readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f)))].filter((p) => (statSync(p).mode & 0o777) !== (statSync(p).isDirectory() ? 0o700 : 0o600)).map((p) => relative(c.dir, p));
    rmSync(join(done.folder, "files", ".DS_Store"));
    expect([modes(done.folder), modes(c.target)]).toEqual([[], []]);
    expectWhole(c.target, openStore(join(c.target, "stash.db")));
  });

  it("leaves out an upload that arrives after the database copy, and has it in the next backup", async () => {
    const c = seed();
    let late = "", copiedAt = "";
    const start = new Date().toISOString(), done = await takeFullBackup(c.input, { at: (step: string) => { if (step === "databases" && !late) { copiedAt = new Date().toISOString(); late = c.saveImage(MP4).path; } } });
    expect([done.rounds, done.leftOut]).toEqual([1, [{ path: `store/workspaces/personal/${late}`, why: expect.any(String) }]]);
    const { takenAt } = restoreFullBackup({ from: done.folder, to: c.target }), store = openStore(join(c.target, "stash.db"));
    expect([start <= takenAt, takenAt <= copiedAt], "work after this time is not in it").toEqual([true, true]);
    expectWhole(c.target, store);
    expect(store.db.prepare("SELECT 1 FROM uploads WHERE path=?").get(late)).toBe(undefined);
    process.env.STASH_STORE_MEDIA = c.input.store;
    expect(Object.keys(readFullBackup((await takeFullBackup(c.input)).folder).files)).toContain(`store/workspaces/personal/${late}`);
  });

  it.each([
    ["an item", (c: Case) => { c.store.deleteItem(c.image.item.id); expect(deleteUploads([c.image.path], c.store)).toBe(1); }],
    ["a whole site", (c: Case) => { new MakeStore(c.store).delete(c.site.id); rmSync(personal(c.live, `makes/${c.site.id}`), { recursive: true }); }],
    ["the journal of an agent run", (c: Case) => { c.store.db.exec("DELETE FROM agent_change_marks"); rmSync(join(c.live, "agent-run-journal", `${RUN}.jsonl`)); }],
  ])("copies the databases again when %s is deleted before its files are copied", async (_what, remove) => {
    const c = seed(), done = await takeFullBackup(c.input, { at: (step: string, round: number) => { if (step === "databases" && round === 1) remove(c); } });
    expect(done.rounds).toBe(2);
    restoreFullBackup({ from: done.folder, to: c.target });
    expect(digest(join(c.target, "stash.db"))).toEqual(digest(c.input.db));
    for (const part of ["store", "agent-run-journal"]) expect(dirManifest(join(c.target, part)), part).toEqual(dirManifest(join(c.live, part)));
    expectWhole(c.target, openStore(join(c.target, "stash.db")));
  });

  it("notices a deleted file that only another file names, and drops an upload whose row went away between two rounds", async () => {
    const c = seed(), done = await takeFullBackup(c.input, { at: (step: string, round: number) => {
      if (round === 1 && step === "databases") rmSync(personal(c.live, `${c.siteDir}/media/m-1.png`));
      if (round === 1 && step === "files") c.store.db.prepare("DELETE FROM uploads WHERE path=?").run(c.clip);
    } });
    expect([done.rounds, done.leftOut.map((f: { path: string }) => f.path)]).toEqual([2, [`store/workspaces/personal/${c.clip}`]]);
    restoreFullBackup({ from: done.folder, to: c.target });
    expectWhole(c.target, openStore(join(c.target, "stash.db")));
  });

  it("never pairs the databases with an earlier round's copy of a journal", async () => {
    const c = seed(), journal = join(c.live, "agent-run-journal", `${RUN}.jsonl`), done = await takeFullBackup(c.input, { at: (step: string, round: number) => {
      if (round === 1 && step === "databases") { c.store.deleteItem(c.image.item.id); deleteUploads([c.image.path], c.store); }
      if (round === 1 && step === "files") { appendFileSync(journal, '{"n":2}\n'); markAgentChange(c.store, RUN, 2); }
      if (round === 2 && step === "databases") { c.store.db.exec("DELETE FROM agent_change_marks"); rmSync(journal); }
    } });
    restoreFullBackup({ from: done.folder, to: c.target });
    expect([digest(join(c.target, "stash.db")), readdirSync(join(c.target, "agent-run-journal"))]).toEqual([digest(c.input.db), []]);
  });

  it("notices a site that was made after the files were listed and half deleted when they were copied", async () => {
    const c = seed(), dir = `${c.siteDir}/r2`, done = await takeFullBackup(c.input, { at: (step: string, round: number) => {
      if (round > 1) return;
      if (step === "listed") { put(personal(c.live, `${dir}/index.html`), "two"); put(personal(c.live, `${dir}/styles.css`), "b{}"); addMakeVersion(c.store, c.site.id, 2, "build", { rev: 2, pages: [{ path: "/", title: "Home", file: "index.html" }] }); }
      if (step === "databases") { c.store.db.prepare("DELETE FROM make_versions WHERE rev=2").run(); rmSync(personal(c.live, `${dir}/styles.css`)); }
      if (step === "files") rmSync(personal(c.live, dir), { recursive: true });
    } });
    restoreFullBackup({ from: done.folder, to: c.target });
    expect([done.rounds, digest(join(c.target, "stash.db")), dirManifest(join(c.target, "store"))]).toEqual([2, digest(c.input.db), dirManifest(c.input.store)]);
  });

  it("does not start again for a temporary file that is gone", async () => {
    const c = seed(), temporary = personal(c.live, `makes/${c.film.id}/clip/.render-1.tmp.mp4`);
    put(temporary, "x");
    expect((await takeFullBackup(c.input, { at: (step: string) => { if (step === "databases") rmSync(temporary, { force: true }); } })).rounds).toBe(1);
  });

  it("notices an upload that was made and deleted during the copy", async () => {
    const c = seed(), uploads = Number(c.store.db.prepare("SELECT count(*) n FROM uploads").get()!.n);
    // The late upload is in no file list: only its row, in the second database copy, tells that it is missing.
    let late: ReturnType<Case["saveImage"]> | undefined;
    const done = await takeFullBackup(c.input, { at: (step: string, round: number) => {
      if (step === "listed" && round === 1) late = c.saveImage(MP4);
      if (step === "databases" && round === 1) { c.store.deleteItem(late!.item.id); deleteUploads([late!.path], c.store); }
    } });
    expect([done.rounds, readFullBackup(done.folder).databases["stash.db"].rows.uploads.n]).toEqual([2, uploads]);
  });

  it("copies both databases as they were at one moment", async () => {
    const c = seed();
    let added = false;
    const done = await takeFullBackup(c.input, { at: (step: string, name: string) => {
      if (step === "pinned" && name === "canvas.db" && !added) { added = true; c.store.registerCanvas("late", "Late"); drawOnCanvas(c.live, "late", "a", { title: "late" }); }
    } });
    expect(readFullBackup(done.folder).databases).toEqual({ "stash.db": digest(c.input.db), "canvas.db": digest(c.input.canvas) });
  });

  it("leaves out a file that another process is still writing, and refuses when stash.db names it", async () => {
    const c = seed(), rel = `makes/${c.film.id}/clip/.render-0123456789ab.tmp.mp4`, journal = join(c.live, "agent-run-journal", `${RUN}.jsonl`), large = Buffer.alloc(24 * 1024 * 1024);
    put(personal(c.live, rel), large);
    await whileGrowing(personal(c.live, rel), async () => {
      const done = await takeFullBackup(c.input);
      expect([done.rounds, done.leftOut.map((f: { path: string }) => f.path), readFullBackup(done.folder).files[media(rel)]]).toEqual([1, [media(rel)], undefined]);
    });
    writeFileSync(journal, large);
    await whileGrowing(journal, () => expect(takeFullBackup(c.input)).rejects.toThrow(/kept changing or disappearing.*r_7/));
  });

  it.each([
    ["an upload", (c: Case) => media(c.image.path)], ["the rest of an upload that was cut short", (c: Case) => { writeFileSync(personal(c.live, c.image.path), "x"); return media(c.image.path); }], ["a render", (c: Case) => media(c.film1)],
    ["a page of a site", (c: Case) => media(`${c.siteDir}/r1/index.html`)], ["a web reference set", () => media(`web-refs/${WEB_REFS}.json`)], ["the journal of a change without a receipt", () => `agent-run-journal/${RUN}.jsonl`],
    ["a render that only an old version", (c: Case) => { const path = `makes/${c.film.id}/clip/clip-r0-old.mp4`; put(personal(c.live, path), MP4); addMakeVersion(c.store, c.film.id, 7, "render", { media: { root: "store", path } }); return media(path); }],
    ["an upload that only an address", (c: Case) => { const path = `uploads/u_${hex32("d")}.png`; addMakeVersion(c.store, c.film.id, 7, "render", { poster: `/w/personal/media/store/${path}` }); return media(path); }],
    ["a file of another workspace", (c: Case) => {
      const path = `makes/m_${hex32("e")}/clip/clip-r1-other.mp4`, json = JSON.stringify({ media: { root: "store", path } });
      c.store.db.exec(`INSERT INTO workspaces VALUES ('second','Second',0); INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('second','${c.store.scope.userId}','owner',0,0)`);
      c.store.db.prepare("INSERT INTO items VALUES ('second',?,'i','image',?,'','')").run(c.store.scope.userId, json);
      put(personal(c.live, path), MP4); // the same path in the wrong workspace is no help
      return `store/workspaces/second/${path}`;
    }],
  ])("refuses when %s that stash.db names is not in the live folders, unless that file is accepted by name", async (what, pick) => {
    const c = seed(), path = pick(c);
    if (!what.includes("cut short")) rmSync(join(c.live, path), { force: true });
    await expect(takeFullBackup(c.input)).rejects.toMatchObject({ message: expect.stringContaining(path), missing: [{ path, by: expect.any(String) }] });
    expect(readdirSync(c.out)).toEqual([]);
    await expect(takeFullBackup({ ...c.input, knownMissing: [media("uploads/other.png")] })).rejects.toThrow(path);
    const done = await takeFullBackup({ ...c.input, knownMissing: [path] });
    expect([done.knownMissing.map((f: { path: string }) => f.path), restoreFullBackup({ from: done.folder, to: c.target }).knownMissing.length]).toEqual([[path], 1]);
  });

  it("names an upload that lost its row, and does not ask to try again for ever", async () => {
    const c = seed();
    c.store.db.prepare("DELETE FROM uploads WHERE path=?").run(c.image.path);
    await expect(takeFullBackup(c.input)).rejects.toMatchObject({ message: expect.stringContaining("no row in uploads"), missing: [{ path: media(c.image.path), by: "items" }] });
  });

  it.each([["databases", false], ["databases", true], ["files", false], ["files", true]])("refuses when the library's disk goes away at the %s step (its empty folder stays: %s)", async (when, stays) => {
    const c = seed(), library = join(c.dir, "library");
    put(join(library, "library.json"), "{}");
    await expect(takeFullBackup({ ...c.input, library }, { at: (step: string, round: number) => {
      if (when === "files" && step === "databases" && round === 1) { c.store.deleteItem(c.image.item.id); deleteUploads([c.image.path], c.store); } // an ordinary reason for a second round
      if (step === when && round === 1) { renameSync(library, `${library}-unplugged`); if (stays) mkdirSync(library); }
    } })).rejects.toThrow(/library folder .* went away/);
    expect(readdirSync(c.out)).toEqual([]);
  });

  it("lists a deleted picture that only a canvas or a quoted address still names, as the live app has it", async () => {
    const c = seed(), gone = c.saveImage(MP4), address = `http://127.0.0.1:5330/media/store/${gone.path}`;
    c.store.putItem(buildUserItem({ kind: "link", title: "Link", payload: { url: address } } as never));
    c.store.putItem(buildUserItem({ kind: "prompt", title: "Prompt", payload: { text: `Like ${address}. See /api/makes/${c.site.id}/site/build` } } as never));
    for (const { item, path } of [c.image, gone]) { c.store.deleteItem(item.id); expect(deleteUploads([path], c.store)).toBe(1); }
    renameSync(join(c.live, "agent-run-journal", `${RUN}.jsonl`), join(c.live, "agent-run-journal", `${RUN}.jsonl.failed`)); // the app set it aside
    const done = await takeFullBackup(c.input), named = readFullBackup(done.folder).goneBefore as { path: string; by: string }[];
    expect([done.rounds, done.goneBefore, named.sort((a, b) => (a.by < b.by ? -1 : 1))]).toEqual([1, 2, [{ path: media(c.image.path), by: "canvas" }, { path: media(gone.path), by: "items" }]]);
  });

  it("refuses a backup with one flipped, added or missing byte or file, before it makes the target", async () => {
    const c = seed(), done = await takeFullBackup(c.input), files = readdirSync(done.folder, { recursive: true }).map(String).filter((f) => statSync(join(done.folder, f)).isFile());
    expect(files.length).toBeGreaterThan(10);
    const refused = (what: string) => { expect(() => restoreFullBackup({ from: done.folder, to: c.target }), what).toThrow(/does not match|holds something else|no manifest/); expect(existsSync(c.target), what).toBe(false); };
    for (const file of files) {
      const path = join(done.folder, file), good = readFileSync(path);
      for (const spot of new Set([0, good.length >> 1, good.length - 1])) { const bad = Buffer.from(good); bad[spot]! ^= 1; writeFileSync(path, bad); refused(`${file} byte ${spot}`); }
      writeFileSync(path, Buffer.concat([good, Buffer.from("x")])); refused(`${file} longer`);
      rmSync(path); refused(`${file} missing`);
      writeFileSync(path, good);
    }
    put(join(done.folder, "files/store/workspaces/personal/uploads/extra.png"), PNG); refused("an extra file"); rmSync(join(done.folder, "files/store/workspaces/personal/uploads/extra.png"));
    mkdirSync(join(done.folder, "files/store/more")); refused("an extra folder"); rmSync(join(done.folder, "files/store/more"), { recursive: true });
    restoreFullBackup({ from: done.folder, to: c.target });
  });

  it("reads a restored copy back before it calls it good", async () => {
    const c = seed(), { folder } = await takeFullBackup(c.input), flip = (to: string) => ({ at: (step: string) => { if (step === "copied") appendFileSync(personal(to, c.image.path), "x"); } });
    expect(() => restoreFullBackup({ from: folder, to: c.target }, flip(c.target))).toThrow(/not usable.*different bytes/);
    expect(existsSync(join(c.target, "stash.db"))).toBe(false);
    // Rows that differ from the digest are refused too, also when manifest.json was changed and sealed again.
    const file = join(folder, "manifest.json"), manifest = JSON.parse(readFileSync(file, "utf8"));
    for (const name of ["stash.db", "canvas.db"]) {
      const text = JSON.stringify({ ...manifest, databases: { ...manifest.databases, [name]: { ...manifest.databases[name], rows: {} } } });
      writeFileSync(file, text); writeFileSync(join(folder, "manifest.sha256"), `${createHash("sha256").update(text).digest("hex")}  manifest.json\n`);
      expect(() => restoreFullBackup({ from: folder, to: join(c.dir, name) }), name).toThrow(/not usable/);
    }
  });

  it("refuses a target that holds anything, and changes nothing in it", async () => {
    const c = seed(), { folder } = await takeFullBackup(c.input), full = join(c.dir, "full"), hidden = join(c.dir, "hidden"), file = join(c.dir, "file"), link = join(c.dir, "link");
    put(join(full, "stash.db"), "someone's data"); put(join(hidden, ".keep"), ""); writeFileSync(file, "x"); mkdirSync(join(c.dir, "elsewhere")); symlinkSync(join(c.dir, "elsewhere"), link);
    const before = dirManifest(full);
    for (const to of [full, hidden]) expect(() => restoreFullBackup({ from: folder, to }), to).toThrow(/not empty/);
    for (const to of [file, link]) expect(() => restoreFullBackup({ from: folder, to }), to).toThrow(/not a folder/);
    expect(() => restoreFullBackup({ from: folder, to: c.live })).toThrow(/not empty/);
    expect(() => restoreFullBackup({ from: folder, to: join(folder, "inside") })).toThrow(/contain each other/);
    expect(() => restoreFullBackup({ from: folder, to: join(work, "read-only-home", "x") })).toThrow(/read-only data home/);
    expect([dirManifest(full), readdirSync(hidden), readdirSync(join(c.dir, "elsewhere"))]).toEqual([before, [".keep"], []]);
    // Empty when the restore looks first, and not any more after it read the backup, or while it writes.
    for (const [when, name, why] of [["verified", "notes.txt", /not empty/], ["folder", "canvas.db", /not usable/], ["matched", "stash.db", /not usable/]] as const) {
      const to = join(c.dir, when), file = join(to, name);
      mkdirSync(to);
      expect(() => restoreFullBackup({ from: folder, to }, { at: (step: string) => { if (step === when && !existsSync(file)) writeFileSync(file, "someone's data"); } }), when).toThrow(why);
      expect(readFileSync(file, "utf8"), when).toBe("someone's data");
      if (when === "verified") expect(readdirSync(to)).toEqual([name]);
    }
  });

  it("refuses a backup that was stopped half way, whatever its folder is called", async () => {
    const c = seed(), script = join(c.dir, "stopped.mjs");
    writeFileSync(script, `import { takeFullBackup } from ${JSON.stringify(join(repo, "tools/backup/core.mjs"))};
      await takeFullBackup(JSON.parse(process.argv[2]), { at: (step) => { if (step === process.argv[3]) process.kill(process.pid, "SIGKILL"); } });`);
    for (const step of ["databases", "files", "verified", "sealed"]) {
      const run = spawnSync(process.execPath, [script, JSON.stringify(c.input), step], { encoding: "utf8" });
      expect([step, run.signal]).toEqual([step, "SIGKILL"]);
      const [left] = readdirSync(c.out);
      expect(left).toMatch(/^stash-\d{8}T\d{6}\.\d{3}Z\.partial$/);
      expect(() => restoreFullBackup({ from: join(c.out, left!), to: c.target }), step).toThrow(/unfinished/);
      renameSync(join(c.out, left!), join(c.dir, step));
      if (step !== "sealed") expect(() => restoreFullBackup({ from: join(c.dir, step), to: c.target }), step).toThrow(/no manifest/);
      expect(existsSync(c.target)).toBe(false);
    }
  });

  it("leaves a stopped restore in a state the app does not open, and a failed backup leaves nothing", async () => {
    const c = seed(), library = join(c.dir, "library");
    put(join(library, "library.json"), "{}"); put(join(library, "packets/one/packet.json"), "{}");
    const { folder } = await takeFullBackup({ ...c.input, library }), stop = (to: string, when: string) => expect(() => restoreFullBackup({ from: folder, to }, { at: (step: string, made?: string) => { if ((made ?? step) === when) throw new Error("stopped"); } }), when).toThrow(/not usable.*stopped/);
    // From the second folder on. Before that the target is empty, or holds one empty folder.
    const folders = (readFullBackup(folder).folders as string[]).filter((f) => f !== "store");
    for (const [i, made] of folders.entries()) { stop(join(c.dir, `at-${i}`), made); expect(() => fixtureStore(join(c.dir, `at-${i}`, "stash.db")), made).toThrow(/requires/); }
    stop(c.target, "copied");
    expect([existsSync(join(c.target, "canvas.db")), existsSync(join(c.target, "stash.db"))]).toEqual([true, false]);
    expect(() => fixtureStore(join(c.target, "stash.db"))).toThrow(/requires/);
    expect(() => restoreFullBackup({ from: folder, to: c.target })).toThrow(/not empty/);
    process.env.STASH_STORE_MEDIA = c.input.store;
    await expect(takeFullBackup(c.input, { at: (step: string) => { if (step === "files") throw new Error("disk full"); } })).rejects.toThrow("disk full");
    expect(readdirSync(c.out).map((f) => join(c.out, f))).toEqual([folder]);
  });

  it("knows the read-only library by another spelling of its path, as a Mac disk allows", async () => {
    const c = seed(), library = join(c.dir, "library"), { folder } = await takeFullBackup(c.input), native = realpathSync.native;
    mkdirSync(library);
    vi.spyOn(realpathSync, "native").mockImplementation(((path: string) => native(path.replace(`${c.dir}/LIBRARY`, library))) as never);
    vi.stubEnv("STASH_DATA_HOME", join(c.dir, "LIBRARY"));
    try {
      await expect(takeFullBackup({ ...c.input, out: library })).rejects.toThrow(/read-only data home/);
      expect(() => restoreFullBackup({ from: folder, to: join(library, "x") })).toThrow(/read-only data home/);
    } finally { vi.stubEnv("STASH_DATA_HOME", join(work, "read-only-home")); }
    expect(readdirSync(library)).toEqual([]);
  });

  it("finds the journals beside the path the app was given, also when stash.db there is a link", async () => {
    const c = seed(), app = join(c.dir, "app");
    mkdirSync(app); symlinkSync(c.input.db, join(app, "stash.db")); renameSync(join(c.live, "agent-run-journal"), join(app, "agent-run-journal"));
    expect(Object.keys(readFullBackup((await takeFullBackup({ ...c.input, db: join(app, "stash.db") })).folder).files)).toContain(`agent-run-journal/${RUN}.jsonl`);
  });

  it("refuses wrong or unsafe sources", async () => {
    const c = seed(), other = seed(), refused = (more: object, why: RegExp) => expect(takeFullBackup({ ...c.input, ...more }), String(why)).rejects.toThrow(why);
    await refused({ store: other.input.store }, /does not belong/);
    await refused({ out: personal(c.live) }, /inside a folder that is backed up/);
    await refused({ out: join(c.dir, "missing") }, /does not exist/);
    await refused({ out: `${work}/read-only-home/` }, /read-only data home/); // with the slash that shell completion adds
    await refused({ db: "stash.db" }, /full path/);
    await refused({ canvas: c.input.db }, /same file/);
    await refused({ store: undefined }, /full path/);
    mkdirSync(join(c.dir, "empty")); await refused({ library: join(c.dir, "empty") }, /no library.json/);
    symlinkSync(c.live, join(c.dir, "linked")); await refused({ db: join(c.dir, "linked/stash.db"), out: join(c.live, "agent-run-journal") }, /inside a folder that is backed up/);
    await refused({ library: undefined }, /full path/);
    cpSync(c.input.db, join(c.dir, "copy.db")); await refused({ db: join(c.dir, "copy.db") }, /called stash.db/);
    symlinkSync(c.input.db, personal(c.live, "link.png")); await refused({}, /link/);
    expect([readdirSync(c.out), lstatSync(personal(c.live, "link.png")).isSymbolicLink()]).toEqual([[], true]);
  });

  it("has no default paths on the command line, whatever the environment names", () => {
    const c = seed(), env = { ...process.env, STASH_DB: c.input.db, STASH_CANVAS_DB: c.input.canvas, STASH_STORE_MEDIA: c.input.store };
    expect(canvasDbPath()).toBeTruthy();
    const run = (tool: string, ...args: string[]) => { const r = spawnSync(process.execPath, [join(repo, "tools/backup", tool), ...args], { encoding: "utf8", env, cwd: c.live }); return { status: r.status, out: r.stdout, err: r.stderr }; };
    const all = ["--db", c.input.db, "--canvas-db", c.input.canvas, "--store", c.input.store, "--without-library", "--out", c.out];
    for (const skip of [0, 2, 4, 6, 7]) expect(run("backup.mjs", ...all.filter((_, i) => i !== skip && (skip === 6 || i !== skip + 1))), `without ${all[skip]}`).toMatchObject({ status: 64, out: "", err: expect.stringContaining("usage") });
    expect([run("restore.mjs"), run("restore.mjs", "--from", c.out), run("restore.mjs", "--to", c.target)].map((r) => r.status)).toEqual([64, 64, 64]);
    expect(readdirSync(c.out)).toEqual([]);
    const taken = run("backup.mjs", ...all), folder = JSON.parse(taken.out).folder as string;
    expect([taken.status, run("restore.mjs", "--from", `${folder}/`, "--to", `${c.target}/`).status, run("restore.mjs", "--from", folder, "--to", c.target).status]).toEqual([0, 0, 1]);
    expectWhole(c.target, openStore(join(c.target, "stash.db")));
  });

  it("says on the command line which file is lost or cannot be read, and goes on without it when told to", () => {
    const c = seed(), library = join(c.dir, "library"), lost = media(c.film1), bad = `${c.siteDir}/r1/styles.css`, half = "stash-20260101T000000.000Z.partial";
    put(join(library, "library.json"), "{}"); rmSync(join(c.live, lost)); mkdirSync(join(c.out, half));
    const preload = writeFsPreload(c.dir, "bad-disk.mjs", `const open = fs.openSync; fs.openSync = (path, ...more) => { if (path === ${JSON.stringify(personal(c.live, bad))}) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); return open(path, ...more); };`);
    const run = (...accept: string[]) => {
      const r = spawnSync(process.execPath, ["--import", preload, join(repo, "tools/backup/backup.mjs"), "--db", c.input.db, "--canvas-db", c.input.canvas, "--store", c.input.store, "--library", library, "--out", c.out, ...accept.flatMap((path) => ["--known-missing", path])], { encoding: "utf8" });
      return { status: r.status, ...JSON.parse(r.stdout) };
    };
    expect(run()).toMatchObject({ status: 1, backedUp: false, error: expect.stringContaining(`${media(bad)} could not be copied: EIO`) });
    expect(run(media(bad))).toMatchObject({ status: 1, backedUp: false, missing: [{ path: lost, by: "makes" }] });
    expect(readdirSync(c.out)).toEqual([half]);
    const done = run(media(bad), lost);
    expect(done).toMatchObject({ status: 0, backedUp: true, library: true, unfinished: [half], knownMissing: [{ path: lost }], leftOut: [{ path: media(bad), why: expect.stringContaining("EIO") }] });
    expect(Object.keys(readFullBackup(done.folder).files)).toContain("library/library.json");
  });

  it("looks for uploads with the pattern the app uses", () => { expect(new RegExp(`^${UPLOAD}$`).source.replace("(?:jpeg|jpg|", "(jpg|jpeg|")).toBe(UPLOAD_PATH_PATTERN.source); });
});
