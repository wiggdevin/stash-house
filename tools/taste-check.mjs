#!/usr/bin/env node
/**
 * How well "Closest to your saves" knows the taste of a workspace's owner, by holding one saved item out at a time.
 *
 *   node tools/taste-check.mjs --db <stash.db> [--held 200] [--others 119]
 *
 * Each held-out item is ranked by the route's own maths among items the owner neither put on an ordinary board nor
 * marked a favourite, against everything else they saved. What other members saved is not the owner's taste. The
 * number is how often it comes before one of those: 50% is chance. Uses no network and prints totals only: no titles,
 * ids or board names.
 * Library items are read from their analysis alone, so one marked as own work in library.json still counts here.
 *
 * This never opens the database it is given: even a read-only connection may write the -wal and -shm files beside
 * it. The files are copied to a private temporary folder, as tools/workspaces/migrate.mjs does, and the copy is deleted
 * at the end. A database that is written to meanwhile is refused; stop the writer or give a backup.
 */
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hasItemInsightsSchema, LIBRARY_INSIGHT_SCOPE } from "../packages/data/src/item-insights.ts";
import { likes, lineage, lookOf, rankLikes, speaksForTaste, TASTE_ITEMS_MIN } from "../apps/web/src/inspiration/server/taste-rank.ts";

const { values } = parseArgs({ options: { db: { type: "string" }, held: { type: "string", default: "200" }, others: { type: "string", default: "119" } } });
const [heldMax, othersMax] = [values.held, values.others].map(Number);
if (!values.db || !(Number.isInteger(heldMax) && heldMax > 0) || !(Number.isInteger(othersMax) && othersMax > 0)) {
  console.error("usage: node tools/taste-check.mjs --db <stash.db> [--held 200] [--others 119]");
  process.exit(2);
}
// The same picks on every run, and not the oldest or newest ones.
const pick = (ids, max) => ids.map((id) => [createHash("sha256").update(id).digest("hex"), id]).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, max).map(([, id]) => id);
const percent = (v) => `${(v * 100).toFixed(1)}%`;

function hashOf(path) {
  const fd = openSync(path, "r"), hash = createHash("sha256"), buf = Buffer.alloc(1024 * 1024);
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n)); } finally { closeSync(fd); }
  return hash.digest("hex");
}
/** A database is its file and what SQLite keeps beside it. */
function filesOf(path) {
  if (existsSync(`${path}-journal`)) throw new Error("the database has an unfinished transaction (-journal); finish it or give a backup");
  return ["", "-wal", "-shm"].filter((s) => !s || existsSync(path + s)).map((s) => {
    if (!lstatSync(path + s).isFile()) throw new Error("the database must be a regular file");
    return [s, hashOf(path + s)];
  });
}
function openCopy(path, dir) {
  const target = join(dir, "stash.db"), files = filesOf(path), same = (p) => JSON.stringify(filesOf(p)) === JSON.stringify(files);
  for (const [s] of files) copyFileSync(path + s, target + s);
  if (!same(path) || !same(target)) throw new Error("the database changed while it was copied; stop the writer or give a backup");
  return new DatabaseSync(target);
}
const parsed = (json) => { try { return JSON.parse(json); } catch { return null; } };

function check(db, workspace, owner) {
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const items = new Map(all("SELECT id, json FROM items WHERE workspace_id=?", workspace).map((r) => [r.id, JSON.parse(r.json)])), originOf = (id) => items.get(id) ?? null;
  const looks = new Map();
  for (const scope of [LIBRARY_INSIGHT_SCOPE, workspace]) for (const r of all("SELECT item_id, pixels_json FROM item_insights WHERE workspace_id=? AND pixels_json IS NOT NULL", scope))
    { const look = scope === LIBRARY_INSIGHT_SCOPE || items.has(r.item_id) ? lookOf(parsed(r.pixels_json)) : null; if (look) looks.set(r.item_id, look); }
  const saved = new Set([
    ...all("SELECT DISTINCT s.item_id AS id FROM saves s JOIN boards b ON b.workspace_id=s.workspace_id AND b.id=s.board_id LEFT JOIN smart_boards sb ON sb.workspace_id=b.workspace_id AND sb.board_id=b.id AND sb.board_created_at=b.created_at WHERE s.workspace_id=? AND s.created_by=? AND sb.board_id IS NULL", workspace, owner),
    ...all("SELECT item_id AS id FROM favorites WHERE workspace_id=? AND user_id=?", workspace, owner),
  ].map((r) => r.id));
  const usable = [...looks.keys()].filter((id) => speaksForTaste(id, originOf)).sort();
  const taste = usable.filter((id) => saved.has(id)), roots = taste.map((id) => new Set(lineage(id, originOf)));
  const others = pick(usable.filter((id) => !saved.has(id) && !lineage(id, originOf).some((x) => saved.has(x))), othersMax);
  if (taste.length <= TASTE_ITEMS_MIN || !others.length) return { taste: taste.length, others: others.length, held: 0, share: null, first: null };

  const lookAt = (id) => likes(looks.get(id), taste.map((t) => looks.get(t))), rest = others.map(lookAt), held = pick(taste, heldMax);
  let before = 0, topTenth = 0, counted = 0;
  for (const id of held) {
    // Neither the item, nor a crop of it, nor what it was cut from may vouch for it.
    const mine = new Set(lineage(id, originOf)), uses = (t) => ![...roots[t]].some((x) => mine.has(x));
    if (roots.filter((_, t) => uses(t)).length < TASTE_ITEMS_MIN) continue;
    const ranked = rankLikes([lookAt(id), ...rest], uses), own = ranked.find((r) => r.find === 0).score;
    const share = ranked.reduce((n, r) => n + (r.find === 0 ? 0 : r.score < own ? 1 : r.score === own ? 0.5 : 0), 0) / rest.length;
    counted++; before += share; if (share >= 0.9) topTenth++;
  }
  return { taste: taste.length, others: others.length, held: counted, share: counted ? before / counted : null, first: counted ? topTenth / counted : null };
}

const dir = mkdtempSync(join(tmpdir(), "stash-taste-check-")); // private to this user (0700)
let db;
try {
  db = openCopy(resolve(values.db), dir);
  if (!hasItemInsightsSchema(db)) throw new Error("this database has no picture analysis (item insights) yet");
  const owners = db.prepare("SELECT w.id, m.user_id FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner' AND m.status='active' ORDER BY w.created_at, w.id").all();
  for (const [n, { id, user_id: owner }] of owners.entries()) {
    if (!owner) { console.log(`workspace ${n + 1}: no active owner, not checked`); continue; }
    const r = check(db, id, owner);
    console.log(`workspace ${n + 1}: ${r.taste} saved pictures, ${r.others} others to compare with, ${r.held} held out`);
    console.log(r.share === null ? "  not enough to check" : `  a held-out save comes before another item ${percent(r.share)} of the time (50% is chance)\n  a held-out save lands in the first tenth ${percent(r.first)} of the time (about 10% is chance)`);
  }
} catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
finally { db?.close(); rmSync(dir, { recursive: true, force: true }); }
