/**
 * Web-reference result sets on disk: <store media>/web-refs/<setId>.json, cached thumbnails in <setId>/<index>.<ext>.
 * A set keeps the thumbnail and detail paths the server parsed and checked, so a save names only { setId, index }
 * and never a URL. Store media is gitignored. The newest SET_KEEP sets stay; older ones are removed on write.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { getStore, StoreAccessError, workspaceMediaPath } from "@stash/data";
import { WEB_REF_SET_ID, WebRefResultSchema, WebRefSetSchema, type WebRefSet, type StoreScope } from "@stash/schema";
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

export function newSetId(): string {
  return `wr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function fileOf(scope:StoreScope,id:string,suffix=".json"):string {
  if (!WEB_REF_SET_ID.test(id)) throw new Error("bad set id");
  return workspaceMediaPath(scope,`web-refs/${id}${suffix}`);
}
function ownsSet(scope:StoreScope,id:string):boolean {
  return getStore(scope).ownsWebRefSet(id);
}

export function thumbDirOf(scope:StoreScope,id:string):string {
  if(!ownsSet(scope,id)) throw new StoreAccessError(404);
  return fileOf(scope,id,"");
}
export function thumbFileOf(scope:StoreScope,id:string,name:string):string {
  if(!ownsSet(scope,id) || !/^\d{1,2}\.(jpg|png|webp)$/.test(name)) throw new StoreAccessError(404);
  return fileOf(scope,id,"/"+name);
}

export function readSet(id:string,scope:StoreScope):StoredSet|null {
  if(!WEB_REF_SET_ID.test(id) || !ownsSet(scope,id)) return null;
  try {
    const file=fileOf(scope,id);
    if(!existsSync(file)) return null;
    const parsed=StoredSetSchema.safeParse(JSON.parse(readFileSync(file,"utf8")));
    return parsed.success && parsed.data.id===id ? parsed.data : null;
  } catch { return null; }
}

export function writeSet(set:StoredSet,scope:StoreScope):void {
  const valid=StoredSetSchema.parse(set);
  const store=getStore(scope);
  let created=false, published=false, file:string|undefined,tmp:string|undefined;
  try {
    store.transaction(()=>{
      created=store.registerWebRefSet(valid.id,valid.createdAt);
      file=fileOf(scope,valid.id);
      tmp=fileOf(scope,valid.id,`.json.${crypto.randomUUID()}.tmp`);
      if(created && existsSync(file)) throw new Error("unregistered result set file");
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(tmp,JSON.stringify(valid,null,2),{flag:"wx"});
      renameSync(tmp,file);
      published=true;
    });
  } catch(error) {
    if(tmp) rmSync(tmp,{force:true});
    if(created && published && file) rmSync(file,{force:true});
    throw error;
  }
}

/** What the browser and the agent see: no internal paths. */
export function publicSet(set: StoredSet): WebRefSet {
  return WebRefSetSchema.parse({ ...set, results: set.results.map(({ thumbnailPath: _t, detailPath: _d, ...r }) => r) });
}

/** Remove all but the newest `keep` sets (and their thumbnails). */
export function pruneSets(scope:StoreScope,keep=SET_KEEP):number {
  const store=getStore(scope);
  return store.transaction(()=>{
    const sets=store.listWebRefSetIds();
    for(const id of sets.slice(keep)) {
      const file=fileOf(scope,id),dir=fileOf(scope,id,"");
      rmSync(file,{force:true});
      rmSync(dir,{recursive:true,force:true});
      store.deleteWebRefSet(id);
    }
    return Math.max(0,sets.length-keep);
  });
}

/** One save at a time per set, so two clicks cannot make two items for one result. */
const locks = new Map<string, Promise<unknown>>();
export function withSetLock<T>(scope:StoreScope,id: string, fn: () => Promise<T>): Promise<T> {
  id=JSON.stringify([scope.workspaceId,scope.userId,id]);
  const prev = locks.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(id, tail);
  void tail.then(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
  return next;
}
