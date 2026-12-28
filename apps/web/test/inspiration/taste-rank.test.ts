// @vitest-environment node
// The maths and the offline check, on synthetic frames. No ffmpeg, so this file runs everywhere.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createSmartBoard, getStore, setFavorite } from "@stash/data";
import { labPalette } from "@/insights-server/vision";
import { likes, lookOf, rankLikes, speaksForTaste, type Look, type Origin } from "@/inspiration/server/taste-rank";
import { between, cool, warm } from "./pictures";
import { analysed, db, keep, newWorkspace, pixelsOf, teammate } from "./taste-home";

const look = (frame: Uint8Array): Look => lookOf(pixelsOf(frame))!, rank = (finds: Look[], taste: Look[]) => rankLikes(finds.map((f) => likes(f, taste)));
const taste = [...Array.from({ length: 9 }, (_, i) => look(warm(i))), ...Array.from({ length: 9 }, (_, i) => look(cool(i)))];

describe("ranking by the nearest saves", () => {
  it("puts a find from either cluster before one that lies between them, where an average of the saves would not", () => {
    const finds = [look(between()), look(warm(12)), look(cool(12))], order = rank(finds, taste);
    expect(order.map((r) => r.find).slice(0, 2).sort()).toEqual([1, 2]);
    expect(order[2]!.find).toBe(0);
    expect([order.find((r) => r.find === 1)!.near < 9, order.find((r) => r.find === 2)!.near >= 9]).toEqual([true, true]);
    const middle: Look = { palette: labPalette(pixelsOf(between()).palette), descriptor: taste[0]!.descriptor.map((_, i) => taste.reduce((s, t) => s + t.descriptor[i]!, 0) / taste.length) };
    expect(rank(finds, [middle])[0]!.find).toBe(0);
  });
  it("weighs colour and layout equally, whatever their spread, and ignores a signal that never changes", () => {
    const row = (palette: number[], layout: number[]) => ({ palette: Float64Array.from(palette), layout: Float64Array.from(layout) });
    // Colour spreads a hundred times wider than layout; each find leads on one of them by the same share of its spread.
    const tied = rankLikes([row([1], [0.5]), row([0], [0.51])]);
    expect(tied.map((r) => r.find)).toEqual([0, 1]);
    expect(tied[0]!.score).toBeCloseTo(tied[1]!.score, 6);
    expect(rankLikes([row([0.3 + 1e-12], [0.1]), row([0.3], [0.2])]).map((r) => r.find)).toEqual([1, 0]);
  });
  it("averages exactly the eight nearest: seven or nine would turn this order round", () => {
    const finds = [[...Array<number>(7).fill(0.71), 0.5, 0.5, 0, 0], [...Array<number>(7).fill(0.7), 0.6, 0, 0, 0]];
    const sum = (v: number[]) => v.reduce((a, b) => a + b, 0), meanOf = (v: number[], k: number) => sum(v.slice(0, k)) / k;
    expect([7, 8, 9].map((k) => meanOf(finds[0]!, k) > meanOf(finds[1]!, k))).toEqual([true, false, true]);
    // Layout never changes here, so a score is the standardised colour alone, worked out by hand.
    const all = finds.flat(), mean = sum(all) / all.length, spread = Math.sqrt(sum(all.map((v) => (v - mean) ** 2)) / all.length);
    const order = rankLikes(finds.map((v) => ({ palette: Float64Array.from(v), layout: new Float64Array(v.length) })));
    expect(order.map((r) => r.find)).toEqual([1, 0]);
    expect(order[0]!.score).toBeCloseTo((5.5 / 8 - mean) / spread, 10);
    expect(order[1]!.score).toBeCloseTo((5.47 / 8 - mean) / spread, 10);
  });
  it("takes no look from an analysis that is not whole", () => {
    const good = pixelsOf(warm(1)), colour = good.palette[0]!, bad = (change: object) => lookOf({ ...good, ...change });
    expect(lookOf(good)).not.toBeNull();
    for (const p of [null, undefined, "x", {}]) expect(lookOf(p)).toBeNull();
    for (const palette of [[], null, [{ ...colour, hex: "zzzzzz" }], [{ ...colour, hex: "fff" }], [{ ...colour, weight: Number.NaN }], [{ ...colour, weight: 0 }], [{ hex: colour.hex }], [colour, null]]) expect(bad({ palette }), JSON.stringify(palette)).toBeNull();
    for (const descriptor of [[], null, good.descriptor.slice(1), [...good.descriptor, 0], good.descriptor.map((v, i) => (i ? v : Infinity)), good.descriptor.map((v, i) => (i ? v : null))]) expect(bad({ descriptor }), JSON.stringify(descriptor)).toBeNull();
  });
  it("keeps equal finds, and equally near saves, in the order they came", () => {
    const same = look(warm(3)), order = rank([same, same, same], [look(cool(1)), same, same]);
    expect(order.map((r) => [r.find, r.near])).toEqual([[0, 1], [1, 1], [2, 1]]);
    expect(rank([same], [])).toEqual([{ find: 0, near: -1, score: 0 }]);
  });
  it("leaves out what was made here, marked as own, or cut from either", () => {
    const items: Record<string, Origin> = {
      liked: { provenance: { sourceMeta: {} }, rights: { use: "educational" } }, own: { rights: { use: "owned" } }, made: { provenance: { sourceMeta: { makeId: "m" } } }, generated: { provenance: { generation: {} } },
      cut: { provenance: { derivedFrom: { itemId: "liked" } } }, recut: { provenance: { derivedFrom: { itemId: "cutMade" } } }, cutMade: { provenance: { derivedFrom: { itemId: "made" } } }, loop: { provenance: { derivedFrom: { itemId: "loop" } } },
    };
    const find = (id: string) => items[id];
    expect(Object.keys(items).filter((id) => speaksForTaste(id, find))).toEqual(["liked", "cut", "loop"]);
    expect(speaksForTaste("cut", find, new Set(["liked"]))).toBe(false);
    // Cut twice, and the crop in between is gone: the last one still names the first original.
    const orphan: Origin = { provenance: { derivedFrom: { itemId: "deleted" }, sourceMeta: { cropOfItemId: "liked" } } };
    expect(speaksForTaste("orphan", (id) => (id === "orphan" ? orphan : find(id)), new Set(["liked"]))).toBe(false);
  });
});

describe("tools/taste-check.mjs", () => {
  const tool = fileURLToPath(new URL("../../../../tools/taste-check.mjs", import.meta.url)), run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8" });
  const quiet = (stderr: string) => stderr.replace(/.*(ExperimentalWarning|--trace-warnings).*\n/g, "");
  it("holds saves out one at a time, and prints totals only", () => {
    const scope = newWorkspace(), store = getStore(scope), board = store.createBoard({ title: "Secret board" }).id;
    for (let i = 0; i < 10; i++) { keep(scope, `Secret warm ${i}`, pixelsOf(warm(i)), [board]); keep(scope, `Secret cool ${i}`, pixelsOf(cool(i)), i < 8 ? [board] : []); }
    setFavorite(store, keep(scope, "Secret favourite", pixelsOf(cool(11))), true);
    for (let i = 0; i < 4; i++) keep(scope, `Secret own ${i}`, pixelsOf(warm(i)), [board], (x) => ({ ...x, rights: { ...x.rights, use: "owned" } }));
    for (let i = 0; i < 6; i++) keep(scope, `Secret other ${i}`, pixelsOf(between().map((v) => v + i)));
    createSmartBoard(store, { title: "Secret smart" }, JSON.stringify({ q: "Secret" }));
    const file = process.env.STASH_DB!, out = run("--db", file);
    expect([out.status, quiet(out.stderr)]).toEqual([0, ""]);
    // 10 warm + 8 cool + 1 favourite are saved; 2 cool on no board and 6 in between are the others.
    const line = out.stdout.split("\n").findIndex((l) => l.endsWith("19 saved pictures, 8 others to compare with, 19 held out")), share = Number(/before another item ([\d.]+)%/.exec(out.stdout.split("\n")[line + 1]!)![1]);
    expect(share).toBeGreaterThan(75);
    expect(out.stdout).not.toMatch(/Secret|u_[0-9a-f]{8}|b_|w-/);
    expect(run("--db", file).stdout).toBe(out.stdout);
  });
  it("measures a held-out save without itself or its crop, and without what a teammate saved", () => {
    // Every picture has one colour, so only the layout counts, and each distance below is chosen. The liked look is at 0.
    // A loner and its crop lie 2 away, each other item 1.9 away in a direction of its own. Held out fairly, the loner and
    // its crop come after all the others (0%) and the 13 liked before (100%): 13 of 15. If either could vouch for
    // the loner, its likeness of 1 would put it first, and the answer would be 100%.
    const scope = newWorkspace(), store = getStore(scope), board = store.createBoard({ title: "Board" }).id;
    const at = (axis: number, far: number) => ({ width: 64, height: 64, dhash: "0".repeat(16), palette: [{ hex: "336699", weight: 1 }], descriptor: Array.from({ length: 56 }, (_, i) => (i === axis ? far : 0)) });
    for (let i = 0; i < 13; i++) keep(scope, `Liked ${i}`, at(0, 0), [board]);
    const loner = keep(scope, "Loner", at(0, 2), [board]);
    keep(scope, "Loner crop", at(0, 2), [board], (x) => ({ ...x, provenance: { ...x.provenance, origin: "derived", derivedFrom: { itemId: "deleted", part: null }, sourceMeta: { cropOfItemId: loner } } }));
    for (let i = 1; i <= 9; i++) keep(scope, `Other ${i}`, at(i, 1.9));
    // A teammate likes what the owner did not save, on the same board. To the owner these are others like any other.
    const mate = teammate(scope);
    for (let i = 10; i <= 20; i++) keep(mate, `Theirs ${i}`, at(i, 1.9), [board]);
    // Damaged analyses count for nothing, on either side.
    analysed(scope.workspaceId, keep(scope, "Damaged", null, [board]), { ...at(0, 0), palette: [] });
    analysed(scope.workspaceId, keep(scope, "Damaged other", null), { ...at(0, 0), palette: [{ hex: "nothex", weight: 1 }] });
    const lines = run("--db", process.env.STASH_DB!).stdout.split("\n"), line = lines.findIndex((l) => l.endsWith("15 saved pictures, 20 others to compare with, 15 held out"));
    expect(lines.slice(line + 1, line + 3).map((l) => /([\d.]+)% of the time/.exec(l)?.[1])).toEqual(["86.7", "86.7"]);
  });
  it("says which workspace has no active owner to check", () => {
    const { workspaceId } = newWorkspace();
    db().prepare("UPDATE workspace_members SET status='left' WHERE workspace_id=?").run(workspaceId);
    const n = db().prepare("SELECT id FROM workspaces ORDER BY created_at, id").all().findIndex((w) => w.id === workspaceId) + 1, out = run("--db", process.env.STASH_DB!);
    expect([out.status, out.stdout.split("\n").includes(`workspace ${n}: no active owner, not checked`)]).toEqual([0, true]);
  });
  it("leaves the database and everything beside it as they were, and no copy behind", () => {
    const live = process.env.STASH_DB!, root = mkdtempSync(join(dirname(live), "check-")), temp = join(root, "tmp");
    const state = (dir: string) => readdirSync(dir).filter((f) => f !== "tmp").sort().map((f) => { const s = statSync(join(dir, f)); return [f, s.ino, s.size, s.mtimeMs, createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")]; });
    mkdirSync(temp);
    db().exec("PRAGMA wal_checkpoint(TRUNCATE)");
    keep(newWorkspace(), "Only in the log", pixelsOf(warm(1))); // so the newest rows are in -wal alone
    const place = (name: string, sides: string[]) => { const dir = join(root, name); mkdirSync(dir); for (const s of ["", ...sides]) copyFileSync(live + s, join(dir, `stash.db${s}`)); return dir; };
    const check = (dir: string) => { const before = state(dir), out = spawnSync(process.execPath, [tool, "--db", join(dir, "stash.db")], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } }); expect(state(dir)).toEqual(before); expect(readdirSync(temp)).toEqual([]); return out; };
    const full = check(place("full", ["-wal", "-shm"]));
    expect([full.status, quiet(full.stderr)]).toEqual([0, ""]);
    expect(check(place("no-index", ["-wal"])).stdout).toBe(full.stdout);
    expect(check(place("no-log", [])).stdout).not.toBe(full.stdout); // the log was read above
    // A database in use, with its own connection open: the same, down to the sidecars.
    const used = place("used", []), open = new DatabaseSync(join(used, "stash.db"));
    try {
      open.exec("PRAGMA journal_mode=WAL; CREATE TABLE extra(x); INSERT INTO extra VALUES (1)");
      expect(existsSync(join(used, "stash.db-shm"))).toBe(true);
      expect(check(used).status).toBe(0);
    } finally { open.close(); }
    const unfinished = place("unfinished", []); copyFileSync(live, join(unfinished, "stash.db-journal"));
    expect(check(unfinished).status).toBe(1);
  });
  it("says what it needs", () => {
    expect([run().status, run("--db", process.env.STASH_DB!, "--held", "0").status, run("--db", "/nonexistent/stash.db").status]).toEqual([2, 2, 1]);
  });
});
