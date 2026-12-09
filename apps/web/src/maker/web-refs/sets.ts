/**
 * Web-reference result sets on disk: <store media>/web-refs/<setId>.json, cached thumbnails in <setId>/<index>.<ext>.
 * A set keeps the thumbnail and detail paths the server parsed and checked, so a save names only { setId, index }
 * and never a URL. Store media is gitignored. The newest SET_KEEP sets stay; older ones are removed on write.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { storeMediaHome } from "@stash/data";
import { WEB_REF_SET_ID, WebRefResultSchema, WebRefSetSchema, type WebRefSet } from "@stash/schema";
import { DETAIL_PATH, THUMB_PATH } from "./awwwards";

export const SET_KEEP = 100;

/** An Awwwards result keeps the two paths the server parsed and checked; an Inspo result has neither (no network). */
export const StoredResultSchema = WebRefResultSchema.extend({
  thumbnailPath: z.string().regex(THUMB_PATH).optional(),
  detailPath: z.string().regex(DETAIL_PATH).optional(),
});
export const StoredSetSchema = WebRefSetSchema.extend({ results: z.array(StoredResultSchema).max(12) });
export type StoredResult = z.infer<typeof StoredResultSchema>;
/** A stored Awwwards result: both paths are there. */
export type AwwwardsStoredResult = StoredResult & { thumbnailPath: string; detailPath: string };
export type StoredSet = z.infer<typeof StoredSetSchema>;

export function webRefsHome(): string {
  return join(/*turbopackIgnore: true*/ storeMediaHome(), "web-refs");
}

export function newSetId(): string {
  return `wr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

const fileOf = (id: string) => {
  if (!WEB_REF_SET_ID.test(id)) throw new Error("bad set id");
  return join(webRefsHome(), `${id}.json`);
};

export function thumbDirOf(id: string): string {
  if (!WEB_REF_SET_ID.test(id)) throw new Error("bad set id");
  return join(webRefsHome(), id);
}

export function readSet(id: string): StoredSet | null {
  if (!WEB_REF_SET_ID.test(id)) return null;
  const file = fileOf(id);
  if (!existsSync(file)) return null;
  const parsed = StoredSetSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  return parsed.success ? parsed.data : null;
}

export function writeSet(set: StoredSet): void {
  const valid = StoredSetSchema.parse(set);
  mkdirSync(webRefsHome(), { recursive: true });
  const file = fileOf(valid.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(valid, null, 2));
  renameSync(tmp, file);
}

/** What the browser and the agent see: no internal paths. */
export function publicSet(set: StoredSet): WebRefSet {
  return WebRefSetSchema.parse({ ...set, results: set.results.map(({ thumbnailPath: _t, detailPath: _d, ...r }) => r) });
}

/** Remove all but the newest `keep` sets (and their thumbnails). */
export function pruneSets(keep = SET_KEEP): number {
  const home = webRefsHome();
  if (!existsSync(home)) return 0;
  const sets = readdirSync(home)
    .filter((f) => /^wr_[0-9a-f]{16}\.json$/.test(f))
    .map((f) => ({ id: f.slice(0, -5), t: statSync(join(home, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const s of sets.slice(keep)) {
    rmSync(join(home, `${s.id}.json`), { force: true });
    rmSync(join(home, s.id), { recursive: true, force: true });
  }
  return Math.max(0, sets.length - keep);
}

/** One save at a time per set, so two clicks cannot make two items for one result. */
const locks = new Map<string, Promise<unknown>>();
export function withSetLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(id, tail);
  void tail.then(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
  return next;
}
