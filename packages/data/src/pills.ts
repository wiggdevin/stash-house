import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import { ITEM_KINDS, PILL_SLUG_PATTERN, PillSchema, SavedFilterSchema, type CreatePillInput, type ItemKind, type Pill, type UpdatePillInput } from "@stash/schema";
import type { Store } from "./store";
import { hex32, neighborIndex, nowIso } from "./util";

export class PillError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); }
}

const LABELS: Record<ItemKind, string> = {
  image: "Images", video: "Videos", gif: "GIFs", link: "Links", "font-family": "Fonts", "design-kit": "Design kits",
  motion: "Motion", recipe: "Recipes", "editing-tactic": "Editing tactics", prompt: "Prompts", palette: "Palettes",
  "brand-guideline": "Brand guidelines", "site-template": "Site templates",
};
const ALL = "all", W = "workspace_id=:workspace AND user_id=:actor";
type Row = Record<string, unknown>;
const toPill = (r: Row): Pill => PillSchema.parse({
  id: r.id, slug: r.slug, label: r.label, source: r.source,
  filter: SavedFilterSchema.parse(JSON.parse(r.filter as string)), hidden: r.hidden === 1, position: r.position,
});
const lastPos = (s: Store) => (s.prepare(`SELECT position FROM pills WHERE ${W} ORDER BY position DESC LIMIT 1`).get() as Row | undefined)?.position as string | undefined ?? null;

function seedBuiltins(store: Store): void {
  const builtins: { slug: string; label: string; filter: Pill["filter"] }[] = [
    { slug: ALL, label: "All", filter: {} }, ...ITEM_KINDS.map((k) => ({ slug: k, label: LABELS[k], filter: { kinds: [k] } })),
  ];
  const have = new Set((store.prepare(`SELECT slug FROM pills WHERE ${W} AND source='builtin'`).all() as Row[]).map((r) => r.slug as string));
  const missing = builtins.filter((b) => !have.has(b.slug));
  if (!missing.length) return;
  const keys = generateNKeysBetween(lastPos(store), null, missing.length), now = nowIso();
  const ins = store.prepare("INSERT INTO pills (workspace_id,user_id,id,slug,label,source,filter,hidden,position,created_at,updated_at) VALUES (:workspace,:actor,?,?,?,'builtin',?,0,?,?,?) ON CONFLICT(workspace_id,user_id,slug) DO NOTHING");
  missing.forEach((b, i) => ins.run(`pill_${b.slug}`, b.slug, b.label, JSON.stringify(b.filter), keys[i]!, now, now));
}

export const listPills = (store: Store): Pill[] =>
  (seedBuiltins(store), (store.prepare(`SELECT * FROM pills WHERE ${W} ORDER BY position, id`).all() as Row[]).map(toPill));

const findPill = (store: Store, col: "id" | "slug", val: string): Pill | null => {
  seedBuiltins(store);
  const r = store.prepare(`SELECT * FROM pills WHERE ${W} AND ${col}=?`).get(val) as Row | undefined;
  return r ? toPill(r) : null;
};
export const getPill = (store: Store, id: string): Pill | null => findPill(store, "id", id);
export const pillBySlug = (store: Store, slug: string): Pill | null => findPill(store, "slug", slug);

function uniqueSlug(store: Store, label: string): string {
  const base = label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "filter";
  const ok = (s: string) => PILL_SLUG_PATTERN.test(s) && !store.prepare(`SELECT 1 FROM pills WHERE ${W} AND slug=?`).get(s);
  if (ok(base)) return base;
  for (let n = 2; n < 1000; n++) { const s = `${base.slice(0, 34)}-${n}`; if (ok(s)) return s; }
  return `filter-${crypto.randomUUID().slice(0, 8)}`;
}

export function createPill(store: Store, input: CreatePillInput): Pill {
  seedBuiltins(store);
  const filter = SavedFilterSchema.parse(input.filter), label = input.label.trim(), id = `pill_${hex32().slice(0, 20)}`, now = nowIso();
  for (const boardId of filter.boardIds ?? []) store.assertBoardReference(boardId);
  store.prepare("INSERT INTO pills (workspace_id,user_id,id,slug,label,source,filter,hidden,position,created_at,updated_at) VALUES (:workspace,:actor,?,?,?,'saved',?,0,?,?,?)")
    .run(id, uniqueSlug(store, label), label, JSON.stringify(filter), generateKeyBetween(lastPos(store), null), now, now);
  return getPill(store, id)!;
}

export function updatePill(store: Store, id: string, input: UpdatePillInput): Pill | null {
  const pill = getPill(store, id);
  if (!pill) return null;
  let position = pill.position;
  if (input.before !== undefined || input.after !== undefined) {
    const rest = listPills(store).filter((p) => p.id !== id);
    const at = neighborIndex(rest.map((p) => p.id), id, input.before ?? null, input.after ?? null, {
      allowBothNull: true, selfMsg: "a pill cannot be its own neighbour",
      missingMsg: (o) => `unknown neighbour pill ${o}`, notAdjMsg: "before and after are not adjacent",
    }, (m) => new PillError(m, 400));
    try { position = generateKeyBetween(rest[at - 1]?.position ?? null, rest[at]?.position ?? null); }
    catch {
      const order = [...rest.slice(0, at).map((p) => p.id), id, ...rest.slice(at).map((p) => p.id)];
      const keys = generateNKeysBetween(null, null, order.length);
      store.transaction(() => {
        const set = store.prepare(`UPDATE pills SET position=? WHERE ${W} AND id=?`);
        order.forEach((pid, i) => set.run(keys[i]!, pid));
      });
      position = keys[at]!;
    }
  }
  if (input.hidden === true && pill.slug === ALL) throw new PillError("the All pill cannot be hidden", 409);
  store.prepare(`UPDATE pills SET label=?, hidden=?, position=?, updated_at=? WHERE ${W} AND id=?`)
    .run(input.label?.trim() ?? pill.label, (input.hidden ?? pill.hidden) ? 1 : 0, position, nowIso(), id);
  return getPill(store, id);
}

export function deletePill(store: Store, id: string): boolean {
  const pill = getPill(store, id);
  if (!pill) return false;
  if (pill.source === "builtin") throw new PillError("built-in pills cannot be deleted; hide it instead", 409);
  return Number(store.prepare(`DELETE FROM pills WHERE ${W} AND id=?`).run(id).changes) > 0;
}
