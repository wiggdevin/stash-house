/**
 * Make records (owner: integrator core). `rev` counts spec changes only (update with bumpRev); outputs record it.
 * Built on top: save-back and the Made board (Maker-B), make-versions.ts (Maker-D), render-jobs.ts (Maker-E).
 * Rows are parsed with MakeSchema on the way out. Tables: MAKER_LAYER_SCHEMA in store.ts. Files: config.ts makePath().
 */
import {
  MakeSchema,
  SAVED_KIND,
  StashItemSchema,
  canvasRepresentation,
  makeRights,
  type CreateMakeInput,
  type ItemKind,
  type Make,
  type MadeFrom,
  type MakeOutput,
  type Rights,
  type SizedMedia,
  type StashItem,
} from "@stash/schema";
import type { Store } from "./store";
import { USER_SOURCE, newUserItemId } from "./user-items";

type Row = Record<string, unknown>;
const hex32 = () => crypto.randomUUID().replaceAll("-", "");

/** A make edit based on an old rev (site edits, concurrent saves). Routes answer 409. */
export class MakeRevConflict extends Error {
  constructor(readonly current: number) {
    super(`make rev is ${current}`);
  }
}

function toMake(r: Row): Make {
  const extra = JSON.parse(r.json as string) as { outputs?: unknown; madeFrom?: unknown; spec?: unknown };
  return MakeSchema.parse({
    id: r.id,
    canvasId: r.canvas_id,
    frameId: r.frame_id,
    makeType: r.make_type,
    title: r.title,
    status: r.status,
    itemId: r.item_id ?? null,
    rev: Number(r.rev),
    outputs: extra.outputs ?? [],
    madeFrom: extra.madeFrom ?? [],
    spec: extra.spec ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
}

export class MakeStore {
  constructor(readonly store: Store) {}


  /** The make of a frame, created on first use (unique per canvas + frame). */
  ensure(input: CreateMakeInput): Make {
    this.store.assertCanvasReference(input.canvasId);
    const found = this.byFrame(input.canvasId, input.frameId);
    if (found) return found;
    const now = new Date().toISOString();
    const id = `m_${hex32()}`;
    this.store
      .prepare(
        "INSERT INTO makes (workspace_id, created_by, id, canvas_id, frame_id, make_type, title, status, item_id, rev, json, created_at, updated_at) VALUES (:workspace, :actor, ?,?,?,?,?,'draft',NULL,0,?,?,?) ON CONFLICT(workspace_id, canvas_id, frame_id) DO NOTHING",
      )
      .run(id, input.canvasId, input.frameId, input.makeType, input.title, JSON.stringify({ outputs: [], madeFrom: [], spec: null }), now, now);
    return this.byFrame(input.canvasId, input.frameId)!;
  }

  get(id: string): Make | null {
    const r = this.store.prepare("SELECT * FROM makes WHERE workspace_id = :workspace AND id = ?").get(id) as Row | undefined;
    return r ? toMake(r) : null;
  }

  byFrame(canvasId: string, frameId: string): Make | null {
    const r = this.store.prepare("SELECT * FROM makes WHERE workspace_id = :workspace AND canvas_id = ? AND frame_id = ?").get(canvasId, frameId) as Row | undefined;
    return r ? toMake(r) : null;
  }

  list(filter: { canvasId?: string; status?: Make["status"] } = {}): Make[] {
    const where: string[] = ["workspace_id = :workspace"];
    const args: string[] = [];
    if (filter.canvasId) (where.push("canvas_id = ?"), args.push(filter.canvasId));
    if (filter.status) (where.push("status = ?"), args.push(filter.status));
    const sql = `SELECT * FROM makes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC`;
    return (this.store.prepare(sql).all(...args) as Row[]).map(toMake);
  }

  /**
   * Change a make. With `expectRev`, refuses (MakeRevConflict) unless the stored rev matches; `bumpRev` adds one.
   * One transaction: the check and the write see the same row.
   */
  update(
    id: string,
    patch: Partial<Pick<Make, "title" | "status" | "itemId" | "outputs" | "madeFrom" | "spec">>,
    opts: { expectRev?: number; bumpRev?: boolean } = {},
  ): Make {
    return this.store.transaction(() => {
      const cur = this.get(id);
      if (!cur) throw new Error(`make ${id} not found`);
      if (opts.expectRev !== undefined && cur.rev !== opts.expectRev) throw new MakeRevConflict(cur.rev);
      if (patch.itemId) this.store.assertItemReference(patch.itemId);
      for (const source of patch.madeFrom ?? []) this.store.assertItemReference(source.itemId);
      const next = MakeSchema.parse({ ...cur, ...patch, rev: cur.rev + (opts.bumpRev ? 1 : 0), updatedAt: new Date().toISOString() });
      this.store
        .prepare("UPDATE makes SET title = ?, status = ?, item_id = ?, rev = ?, json = ?, updated_at = ? WHERE workspace_id = :workspace AND id = ?")
        .run(next.title, next.status, next.itemId, next.rev, JSON.stringify({ outputs: next.outputs, madeFrom: next.madeFrom, spec: next.spec }), next.updatedAt, id);
      return next;
    });
  }

  /**
   * Record an output file (already written under makePath) at the current rev. Outputs never bump the rev: the rev
   * counts spec changes (site builds and edits, clip timelines), so an export between two site edits cannot cause a
   * false 409 or a rev with no make_versions row. Keeps the newest 50 outputs.
   */
  addOutput(id: string, output: Omit<MakeOutput, "rev" | "createdAt">, opts: { rev?: number } = {}): Make {
    const cur = this.get(id);
    if (!cur) throw new Error(`make ${id} not found`);
    // `rev` names the rev the output was made from when that is older than the current one (a render that ran
    // while the timeline changed); never a rev the make has not reached.
    const rev = opts.rev !== undefined && opts.rev <= cur.rev ? opts.rev : cur.rev;
    const out: MakeOutput = { ...output, rev, createdAt: new Date().toISOString() };
    return this.update(id, { outputs: [...cur.outputs, out].slice(-50) }, { expectRev: cur.rev });
  }

  /**
   * Undo what a failed save-back did to a make: drop the outputs added since `before` (their files are the caller's
   * job) and give back the rev of a make that had none (the first output bumps rev 0 to 1). Everything else, such as a
   * site edit or a timeline change made meanwhile, stays. One transaction.
   */
  revertSave(id: string, before: Make): Make | null {
    return this.store.transaction(() => {
      const cur = this.get(id);
      if (!cur) return null;
      const mediaKey = (o: MakeOutput) => ("path" in o.media ? o.media.path : o.media.url);
      const same = (a: MakeOutput, b: MakeOutput) => a.createdAt === b.createdAt && mediaKey(a) === mediaKey(b);
      const kept = cur.outputs.filter((o) => before.outputs.some((b) => same(o, b)));
      const evicted = before.outputs.filter((b) => !cur.outputs.some((o) => same(o, b)) && !kept.some((o) => same(o, b)));
      const added = cur.outputs.length - kept.length;
      const outputs = [...evicted, ...kept].slice(-50);
      const rev = before.rev === 0 && cur.rev === 1 && JSON.stringify(cur.spec) === JSON.stringify(before.spec) ? 0 : cur.rev;
      if (added === 0 && rev === cur.rev && evicted.length === 0 && cur.status === before.status) return cur;
      this.store
        .prepare("UPDATE makes SET rev = ?, json = ? WHERE workspace_id = :workspace AND id = ?")
        .run(rev, JSON.stringify({ outputs, madeFrom: cur.madeFrom, spec: cur.spec }), id);
      return this.get(id);
    });
  }

  /** Library item ids of saved makes, newest first: the Made board. */
  madeItemIds(limit = 500): string[] {
    return (this.store.prepare("SELECT item_id FROM makes WHERE workspace_id = :workspace AND status = 'saved' AND item_id IS NOT NULL ORDER BY updated_at DESC LIMIT ?").all(limit) as Row[]).map(
      (r) => r.item_id as string,
    );
  }

  delete(id: string): boolean {
    return Number(this.store.prepare("DELETE FROM makes WHERE workspace_id = :workspace AND id = ?").run(id).changes) > 0;
  }
}

/**
 * The library item a saved make becomes (kind SAVED_KIND[makeType]). `payload` is the area's payload for that kind
 * (image/video by Maker-B, design-kit by Maker-C, site-template by Maker-D) and is checked by StashItemSchema here.
 * Rights: own work only when every source allows it (makeRights). provenance.madeFrom lists the sources.
 */
export function buildMadeItem(input: {
  make: Make;
  title?: string;
  payload: StashItem["payload"];
  cover: SizedMedia | null;
  colors?: string[];
  parts?: string[];
  size?: { width: number | null; height: number | null };
  sources: { itemId: string; rights: Rights }[];
  madeFrom?: MadeFrom[];
  /** Files the make wrote that belong with the item (DESIGN.md, tokens.css, preview). */
  links?: { label: string; url: string }[];
  id?: string;
  now?: string;
}): StashItem {
  const now = input.now ?? new Date().toISOString();
  const kind: ItemKind = SAVED_KIND[input.make.makeType];
  return StashItemSchema.parse({
    id: input.id ?? input.make.itemId ?? newUserItemId(),
    kind,
    title: input.title ?? input.make.title,
    summary: null,
    tags: ["made", input.make.makeType],
    colors: input.colors ?? [],
    boards: [],
    cover: input.cover,
    assets: [],
    links: input.links ?? [],
    provenance: {
      origin: "user",
      source: USER_SOURCE,
      sourceUrl: null,
      packetPath: null,
      packetType: null,
      run: null,
      derivedFrom: null,
      madeFrom: input.madeFrom ?? input.make.madeFrom,
      sourceMeta: { makeId: input.make.id, makeType: input.make.makeType, canvasId: input.make.canvasId, frameId: input.make.frameId, rev: input.make.rev },
    },
    rights: makeRights(input.sources, now.slice(0, 10)),
    commercialReference: null,
    docPath: null,
    canvas: canvasRepresentation(kind, input.size ?? { width: input.cover?.width ?? null, height: input.cover?.height ?? null }, input.parts ?? []),
    createdAt: now,
    updatedAt: now,
    payload: input.payload,
  });
}
