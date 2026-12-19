import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getStore, StoreAccessError, workspaceMediaPath } from "@stash/data";
import { WEB_REF_SET_ID, WebRefResultSchema, WebRefSetSchema, type StoreScope, type WebRefSet } from "@stash/schema";
import { z } from "zod";
import { DETAIL_PATH, THUMB_PATH } from "./awwwards";

const StoredResultSchema = WebRefResultSchema.extend({ thumbnailPath: z.string().regex(THUMB_PATH).optional(), detailPath: z.string().regex(DETAIL_PATH).optional() });
const StoredSetSchema = WebRefSetSchema.extend({ results: z.array(StoredResultSchema).max(12) });
export type StoredResult = z.infer<typeof StoredResultSchema>;
export type StoredSet = z.infer<typeof StoredSetSchema>;

export const newSetId = () => `wr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const fileOf = (scope: StoreScope, id: string, suffix = ".json") => {
  if (!WEB_REF_SET_ID.test(id)) throw new Error("bad set id");
  return workspaceMediaPath(scope, `web-refs/${id}${suffix}`);
};
const owns = (scope: StoreScope, id: string) => getStore(scope).ownsWebRefSet(id);

export const thumbDirOf = (scope: StoreScope, id: string) => { if (!owns(scope, id)) throw new StoreAccessError(404); return fileOf(scope, id, ""); };
export const thumbFileOf = (scope: StoreScope, id: string, name: string) => {
  if (!owns(scope, id) || !/^\d{1,2}\.(jpg|png|webp)$/.test(name)) throw new StoreAccessError(404);
  return fileOf(scope, id, `/${name}`);
};

export function readSet(id: string, scope: StoreScope): StoredSet | null {
  if (!WEB_REF_SET_ID.test(id) || !owns(scope, id)) return null;
  try {
    const file = fileOf(scope, id);
    if (!existsSync(file)) return null;
    const p = StoredSetSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return p.success && p.data.id === id ? p.data : null;
  } catch { return null; }
}

export function writeSet(set: StoredSet, scope: StoreScope): void {
  const valid = StoredSetSchema.parse(set), store = getStore(scope);
  let created = false, published = false, file: string | undefined, tmp: string | undefined;
  try {
    store.transaction(() => {
      created = store.registerWebRefSet(valid.id, valid.createdAt);
      file = fileOf(scope, valid.id);
      tmp = fileOf(scope, valid.id, `.json.${crypto.randomUUID()}.tmp`);
      if (created && existsSync(file)) throw new Error("unregistered result set file");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(valid, null, 2), { flag: "wx" });
      renameSync(tmp, file);
      published = true;
    });
  } catch (e) {
    if (tmp) rmSync(tmp, { force: true });
    if (created && published && file) rmSync(file, { force: true });
    throw e;
  }
}

export const publicSet = (set: StoredSet): WebRefSet =>
  WebRefSetSchema.parse({ ...set, results: set.results.map(({ thumbnailPath: _t, detailPath: _d, ...r }) => r) });

export function pruneSets(scope: StoreScope, keep = 100): number {
  const store = getStore(scope);
  return store.transaction(() => {
    const sets = store.listWebRefSetIds();
    for (const id of sets.slice(keep)) {
      rmSync(fileOf(scope, id), { force: true });
      rmSync(fileOf(scope, id, ""), { recursive: true, force: true });
      store.deleteWebRefSet(id);
    }
    return Math.max(0, sets.length - keep);
  });
}

const locks = new Map<string, Promise<unknown>>();
export function withSetLock<T>(scope: StoreScope, id: string, fn: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([scope.workspaceId, scope.userId, id]);
  const next = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}
