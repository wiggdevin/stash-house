/**
 * Pill row storage (`pills` table): the built-in pills (All plus one per kind) and saved filters. Add, rename,
 * reorder (fractional `position`) and hide. Built-in pills are seeded on first read and can never be deleted.
 * Owner: Maker-B (docs/CONTRACT.md "Library: pill row, facets, search").
 */
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  ITEM_KINDS,
  PILL_SLUG_PATTERN,
  PillSchema,
  SavedFilterSchema,
  type CreatePillInput,
  type ItemKind,
  type Pill,
  type UpdatePillInput,
} from "@stash/schema";
import type { Store } from "./store";

/** A pill request that cannot be applied (the route answers `status`). */
export class PillError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

/** Plural labels for the built-in kind pills (the row reads like Savee's Explore strip). */
export const KIND_PILL_LABELS: Record<ItemKind, string> = {
  image: "Images",
  video: "Videos",
  gif: "GIFs",
  link: "Links",
  "font-family": "Fonts",
  "design-kit": "Design kits",
  motion: "Motion",
  recipe: "Recipes",
  "editing-tactic": "Editing tactics",
  prompt: "Prompts",
  palette: "Palettes",
  "brand-guideline": "Brand guidelines",
  "site-template": "Site templates",
};

export const ALL_PILL_SLUG = "all";

type Row = Record<string, unknown>;

function toPill(r: Row): Pill {
  return PillSchema.parse({
    id: r.id,
    slug: r.slug,
    label: r.label,
    source: r.source,
    filter: SavedFilterSchema.parse(JSON.parse(r.filter as string)),
    hidden: r.hidden === 1,
    position: r.position,
  });
}

/** Inserts any built-in pill that is missing (idempotent; a renamed or hidden built-in keeps its state). */
function seedBuiltins(store: Store): void {
  const builtins: { slug: string; label: string; filter: Pill["filter"] }[] = [
    { slug: ALL_PILL_SLUG, label: "All", filter: {} },
    ...ITEM_KINDS.map((kind) => ({ slug: kind, label: KIND_PILL_LABELS[kind], filter: { kinds: [kind] } })),
  ];
  const have = new Set((store.prepare("SELECT slug FROM pills WHERE workspace_id = :workspace AND user_id = :actor AND source = 'builtin'").all() as Row[]).map((r) => r.slug as string));
  const missing = builtins.filter((b) => !have.has(b.slug));
  if (missing.length === 0) return;
  const last = store.prepare("SELECT position FROM pills WHERE workspace_id = :workspace AND user_id = :actor ORDER BY position DESC LIMIT 1").get() as Row | undefined;
  const keys = generateNKeysBetween((last?.position as string | undefined) ?? null, null, missing.length);
  const now = new Date().toISOString();
  const insert = store.prepare(
    "INSERT INTO pills (workspace_id, user_id, id, slug, label, source, filter, hidden, position, created_at, updated_at) VALUES (:workspace, :actor, ?,?,?,'builtin',?,0,?,?,?) ON CONFLICT(workspace_id, user_id, slug) DO NOTHING",
  );
  missing.forEach((b, i) => insert.run(`pill_${b.slug}`, b.slug, b.label, JSON.stringify(b.filter), keys[i]!, now, now));
}

/** Every pill in row order (hidden ones included; the UI decides whether to show them). */
export function listPills(store: Store): Pill[] {
  seedBuiltins(store);
  return (store.prepare("SELECT * FROM pills WHERE workspace_id = :workspace AND user_id = :actor ORDER BY position, id").all() as Row[]).map(toPill);
}

export function getPill(store: Store, id: string): Pill | null {
  seedBuiltins(store);
  const r = store.prepare("SELECT * FROM pills WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").get(id) as Row | undefined;
  return r ? toPill(r) : null;
}

/** The pill a `?tab=` slug names, or null (callers fall back to All). */
export function pillBySlug(store: Store, slug: string): Pill | null {
  seedBuiltins(store);
  const r = store.prepare("SELECT * FROM pills WHERE workspace_id = :workspace AND user_id = :actor AND slug = ?").get(slug) as Row | undefined;
  return r ? toPill(r) : null;
}

function uniqueSlug(store: Store, label: string): string {
  const base =
    label
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "filter";
  const taken = (s: string) => !!store.prepare("SELECT 1 FROM pills WHERE workspace_id = :workspace AND user_id = :actor AND slug = ?").get(s);
  const ok = (s: string) => PILL_SLUG_PATTERN.test(s) && !taken(s);
  if (ok(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const s = `${base.slice(0, 34)}-${n}`;
    if (ok(s)) return s;
  }
  return `filter-${crypto.randomUUID().slice(0, 8)}`;
}

/** A saved filter pill, appended at the end of the row. */
export function createPill(store: Store, input: CreatePillInput): Pill {
  seedBuiltins(store);
  const filter = SavedFilterSchema.parse(input.filter);
  for (const boardId of filter.boardIds ?? []) store.assertBoardReference(boardId);
  const label = input.label.trim();
  const last = store.prepare("SELECT position FROM pills WHERE workspace_id = :workspace AND user_id = :actor ORDER BY position DESC LIMIT 1").get() as Row | undefined;
  const position = generateKeyBetween((last?.position as string | undefined) ?? null, null);
  const id = `pill_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const now = new Date().toISOString();
  store
    .prepare("INSERT INTO pills (workspace_id, user_id, id, slug, label, source, filter, hidden, position, created_at, updated_at) VALUES (:workspace, :actor, ?,?,?,'saved',?,0,?,?,?)")
    .run(id, uniqueSlug(store, label), label, JSON.stringify(filter), position, now, now);
  return getPill(store, id)!;
}

/**
 * Rename, hide/show, or move a pill between neighbours (`before` = the pill that will precede it, `after` = the one
 * that will follow it; null = that edge). Returns null for an unknown id.
 */
export function updatePill(store: Store, id: string, input: UpdatePillInput): Pill | null {
  const pill = getPill(store, id);
  if (!pill) return null;
  let position = pill.position;
  if (input.before !== undefined || input.after !== undefined) {
    const rest = listPills(store).filter((p) => p.id !== id);
    const indexOf = (other: string) => {
      const i = rest.findIndex((p) => p.id === other);
      if (i < 0) throw new PillError(`unknown neighbour pill ${other}`, 400);
      return i;
    };
    let at: number;
    const before = input.before ?? null;
    const after = input.after ?? null;
    if (before === id || after === id) throw new PillError("a pill cannot be its own neighbour", 400);
    if (before !== null) {
      at = indexOf(before) + 1;
      if (after !== null && indexOf(after) !== at) throw new PillError("before and after are not adjacent", 400);
    } else if (after !== null) {
      at = indexOf(after);
    } else {
      at = rest.length;
    }
    try {
      position = generateKeyBetween(rest[at - 1]?.position ?? null, rest[at]?.position ?? null);
    } catch {
      // Tied or malformed neighbour keys (an old bug or a hand edit): re-key the whole row in the wanted order.
      const order = [...rest.slice(0, at).map((p) => p.id), id, ...rest.slice(at).map((p) => p.id)];
      const keys = generateNKeysBetween(null, null, order.length);
      store.transaction(() => {
        const set = store.prepare("UPDATE pills SET position = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ?");
        order.forEach((pid, i) => set.run(keys[i]!, pid));
      });
      position = keys[at]!;
    }
  }
  if (input.hidden === true && pill.slug === ALL_PILL_SLUG) throw new PillError("the All pill cannot be hidden", 409);
  store
    .prepare("UPDATE pills SET label = ?, hidden = ?, position = ?, updated_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ?")
    .run(input.label?.trim() ?? pill.label, (input.hidden ?? pill.hidden) ? 1 : 0, position, new Date().toISOString(), id);
  return getPill(store, id);
}

/** Deletes a saved filter pill. Built-in pills are hidden instead (PillError 409). False for an unknown id. */
export function deletePill(store: Store, id: string): boolean {
  const pill = getPill(store, id);
  if (!pill) return false;
  if (pill.source === "builtin") throw new PillError("built-in pills cannot be deleted; hide it instead", 409);
  return Number(store.prepare("DELETE FROM pills WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").run(id).changes) > 0;
}
