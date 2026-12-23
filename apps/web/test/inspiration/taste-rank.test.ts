// @vitest-environment node
// The maths and the offline check, on synthetic frames. No ffmpeg, so this file runs everywhere.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createSmartBoard, getStore, setFavorite } from "@stash/data";
import { labPalette } from "@/insights-server/vision";
import { likes, lookOf, rankLikes, speaksForTaste, type Look, type Origin } from "@/inspiration/server/taste-rank";
import { between, cool, warm } from "./pictures";
import { db, keep, newWorkspace, pixelsOf } from "./taste-home";

const look = (frame: Uint8Array): Look => lookOf(pixelsOf(frame)), rank = (finds: Look[], taste: Look[]) => rankLikes(finds.map((f) => likes(f, taste)));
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
  it("counts only the eight nearest, so a find close to one cluster is not held back by the others", () => {
    const row = (v: number[]) => ({ palette: Float64Array.from(v), layout: new Float64Array(v.length) });
    const steady = Array<number>(8).fill(0.6), few = Array<number>(8).fill(0.7), far = Array<number>(20).fill(0);
    expect(rankLikes([row([...steady, ...Array<number>(20).fill(0.6)]), row([...few, ...far])]).map((r) => r.find)).toEqual([1, 0]);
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
  });
});

describe("tools/taste-check.mjs", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("../../../../tools/taste-check.mjs", import.meta.url)), ...args], { encoding: "utf8" });
  it("holds saves out one at a time, prints totals only and changes nothing", () => {
    const scope = newWorkspace(), store = getStore(scope), board = store.createBoard({ title: "Secret board" }).id;
    for (let i = 0; i < 10; i++) { keep(scope, `Secret warm ${i}`, pixelsOf(warm(i)), [board]); keep(scope, `Secret cool ${i}`, pixelsOf(cool(i)), i < 8 ? [board] : []); }
    setFavorite(store, keep(scope, "Secret favourite", pixelsOf(cool(11))), true);
    for (let i = 0; i < 4; i++) keep(scope, `Secret own ${i}`, pixelsOf(warm(i)), [board], (x) => ({ ...x, rights: { ...x.rights, use: "owned" } }));
    for (let i = 0; i < 6; i++) keep(scope, `Secret other ${i}`, pixelsOf(between().map((v) => v + i)));
    createSmartBoard(store, { title: "Secret smart" }, JSON.stringify({ q: "Secret" }));
    db().exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = process.env.STASH_DB!, sum = () => createHash("sha256").update(readFileSync(file)).digest("hex"), before = sum(), out = run("--db", file);
    expect([out.status, out.stderr.replace(/.*(ExperimentalWarning|--trace-warnings).*\n/g, "")]).toEqual([0, ""]);
    // 10 warm + 8 cool + 1 favourite are saved; 2 cool on no board and 6 in between are the others.
    const line = out.stdout.split("\n").findIndex((l) => l.endsWith("19 saved pictures, 8 others to compare with, 19 held out")), share = Number(/before another item ([\d.]+)%/.exec(out.stdout.split("\n")[line + 1]!)![1]);
    expect(share).toBeGreaterThan(75);
    expect(out.stdout).not.toMatch(/Secret|u_[0-9a-f]{8}|b_|w-/);
    expect(sum()).toBe(before);
    expect(run("--db", file).stdout).toBe(out.stdout);
  });
  it("says what it needs", () => {
    expect([run().status, run("--db", process.env.STASH_DB!, "--held", "0").status, run("--db", "/nonexistent/stash.db").status]).toEqual([2, 2, 1]);
  });
});
