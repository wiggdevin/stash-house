import { vi } from "vitest";
import { CreateItemInputSchema, PICKS_MAX, pickRowKey, type StoreAgentChange, type UndoConflict } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, addSavesWithChange, buildUserItem, checkAgentChangeRevert, moveSaveWithChange, removeSavesWithChange, revertAgentChange,
  revertAgentChangeWithPutBack, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Randomized sequences of agent changes (run by undo-random-sequences, undo-random-saves and undo-random-rich), undos
 * (each keeping its put-back), a person's edits and put-backs replayed later, on a canvas's picks and on a board's
 * saves (Devin's reviews of d41f8f1, 3955844 and 19e6b47). Each run is seeded, and ids are numbered from the seed too,
 * so a failure names its seed and the steps that led to it and replays alike.
 *
 * Beside the store, each run keeps a model of its own, built from what each step means, never from the store's
 * instance records or position log: the group's rows as an ordered list, each a row instance on its key (a pick's item
 * on the canvas, a save's item on the board) with its role and the order change that placed it. Every add, the
 * agent's or a person's, is a new instance with a new order change, even when it is alike in every column to a row
 * there before; every write by the agent or a person that changes a row's position key gives it a new order change
 * (the agent's change first parts tied picks, which keeps theirs); an undo or put-back brings back the very instances
 * and order changes its change recorded, and the rows it only re-keys keep theirs. The model numbers moments as the
 * store numbers changes (each agent change, and each undo that keeps a put-back, starts one) and keeps the order as it
 * stood at the end of each. From that alone it predicts, and the run checks after every step:
 * - each check's result exactly: `missing` where the instance a change or put-back left is not on its key, `changed`
 *   where it is but holds other content (a role) than it left, or was reordered since a reorder it records, `occupied`
 *   where a key it would put a row back on holds one or the canvas would pass PICKS_MAX picks, or undone already;
 * - where an undo or put-back leaves every row: each row it puts back goes right after the last row there now that sat
 *   below it at the end of the moment before its change (or, for a row taken away since, of the moment before that),
 *   compared only while the row put back was there then as the instance and order change it puts back; the other rows
 *   keep their order;
 * - the exact order of the rows (never sorted), their roles, and what each change and put-back records (instances,
 *   whether it reordered a row, and its number).
 * And as before:
 * - no two picks share an `ord`, and no two saves share an order key, after any agent change, undo or put-back;
 * - a refused undo or put-back wrote nothing (rows, instance records, position log and change counter);
 * - an undo removed exactly the rows its change made and brought back exactly the ones it removed, and its put-back
 *   names every row of its change the undo changed, and no other;
 * - an undo whose put-back is replayed at once leaves the rows in their order, with their instances, order changes and
 *   content, exactly as they were (a row the undo only re-keyed keeps its new key), and every change checks as it did;
 * - undoing the last changes of a run, a person adding rows, then replaying the put-backs oldest change first always
 *   succeeds and leaves the rows that were there in their order with the added rows after them, and every change
 *   checks as it did before the undo;
 * - a put-back replayed later, with only rows a person added in between, leaves the rows in the order they had right
 *   before its undo with those rows after them, and its change undoable again; every change made after the put-back
 *   on other rows that checked clean still does; the inverse of a put-back replay, applied at once, leaves everything
 *   as it was.
 * The rich runs also edit roles (the agent and a person), let the agent remove a pick and add it again in one change,
 * and start one canvas in three from older data: picks with tied `ord`s and no instance records or position log.
 */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
/** mulberry32: a small seeded generator, so every run can be replayed from its seed. */
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/** Every byte an undo can write: the row tables, the instance records, the position log and the change counter. */
const exact = (s: FixtureStore) => JSON.stringify({
  saves: s.db.prepare("SELECT * FROM saves ORDER BY id").all(),
  picks: s.db.prepare("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id, part").all(),
  identities: s.db.prepare("SELECT * FROM agent_row_identities ORDER BY entity, row_key").all(),
  positions: s.db.prepare("SELECT * FROM agent_row_positions ORDER BY entity, row_key, seq").all(),
  seq: s.db.prepare("SELECT * FROM agent_change_seq").all(),
});
/** The rows of each group in their listed order, with their content, instance and order change: everything but keys. */
const state = (s: FixtureStore) => JSON.stringify({
  saves: s.db.prepare(`SELECT t.id, t.board_id, t.item_id, t.saved_at, i.identity, i.placed_by FROM saves t LEFT JOIN agent_row_identities i
    ON i.workspace_id=t.workspace_id AND i.entity='save' AND i.row_key=t.id ORDER BY t.board_id, t.ord, t.id`).all(),
  picks: s.db.prepare(`SELECT p.canvas_id, p.item_id, p.part, p.role, p.created_at, i.identity, i.placed_by FROM canvas_picks p LEFT JOIN agent_row_identities i
    ON i.workspace_id=p.workspace_id AND i.entity='pick' AND i.row_key=(p.canvas_id || char(0) || p.item_id || char(0) || p.part)
    ORDER BY p.canvas_id, p.ord, p.created_at, p.item_id, p.part`).all(),
});
const codes = (cs: readonly UndoConflict[]) => cs.map((c) => `${c.entity}:${c.code}`).sort().join(",");
const attempt = (fn: () => void): UndoConflict[] | null => {
  try { fn(); return null; } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
};
const ROLES = [null, "hero", "reference"] as const;

/** What a step did to the rows, as the model counts it: each add is a new instance on its key. */
type Event =
  | { add: string; role: string | null }
  | { remove: string }
  | { key: string; role: string | null }
  /** The group's keys in a new order. */
  | { order: string[] }
  /** One key moved right after another (null: first). */
  | { move: string; after: string | null };
/**
 * A row a change or put-back records, by model key, with the role it read before and after (null: no row), whether
 * it is the same row instance before and after, and if so whether an order change placed it anew.
 */
interface Touch { key: string; rowKey: string; before: { role: string | null } | null; after: { role: string | null } | null; same: boolean; moved: boolean }
const sameAndMoved = (d: { before: { identity?: string; placedBy?: string } | null; after: { identity?: string; placedBy?: string } | null }) => {
  const same = !!d.before && !!d.after && d.before.identity === d.after.identity;
  return { same, moved: same && d.before!.placedBy !== d.after!.placedBy };
};

/** One ordered group of rows (a canvas's picks or a board's saves), as the sequences see it, by model key. */
interface Group {
  entity: "pick" | "save";
  /** The canvas or board: the id a conflict about the whole group names. */
  groupId: string;
  /** Model keys in listed order. */
  order(): string[];
  /** Each row's position key (a pick's `ord`, a save's key), by model key. */
  positions(): Map<string, string>;
  /** The position keys the agent's change gives rows before it writes, in quiet mode (picks: parting tied `ord`s). */
  untie(positions: Map<string, string>, order: readonly string[]): Map<string, string>;
  /** The model keys a change made and removed. */
  idOf(change: StoreAgentChange): { made: string[]; removed: string[] };
  /** The rows a change or put-back records, by model key. */
  touches(change: StoreAgentChange): Touch[];
  /** The rows there now: model key -> role. */
  rows(): Map<string, string | null>;
  agent(r: () => number): { change: StoreAgentChange; what: string; events: Event[] } | null;
  /** A person's edit; `added` is the model key of a row it added. */
  person(r: () => number): { what: string; events: Event[]; added?: string } | null;
  /** A person adds a row the run has never used: its model key, and the event. */
  addFresh(): { key: string; event: Event };
  /** How many rows the group can hold. */
  cap: number;
  /** The rows there at the start, as add events. */
  initial(): Event[];
}

function canvasGroup(s: FixtureStore, rich: boolean, older: boolean): Group {
  s.registerCanvas("cv1", "Canvas");
  const picks = new PickStore(s), pool: string[] = [];
  const fresh = () => { const id = userItem(s, `P${pool.length}`); pool.push(id); return id; };
  for (let i = 0; i < 6; i++) fresh();
  for (const id of pool.slice(0, 3)) picks.add("cv1", { itemId: id });
  if (older) {
    // Older data: picks from before instance records and the position log, two of them on one `ord`.
    s.db.prepare("UPDATE canvas_picks SET ord = CASE WHEN ord = 0 THEN 1 ELSE ord END").run();
    s.db.prepare("DELETE FROM agent_row_identities").run();
    s.db.prepare("DELETE FROM agent_row_positions").run();
  }
  const list = () => picks.list("cv1"), order = () => list().map((p) => p.itemId), off = () => pool.filter((id) => !order().includes(id));
  const any = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const shuffled = (r: () => number, xs: readonly string[]) => [...xs].map((x) => [r(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
  const role = (r: () => number) => any(r, ROLES);
  const tag = (x: string | null) => x ?? "-";
  const removes = (r: () => number, on: readonly string[]) => {
    const gone = shuffled(r, on).slice(0, 1 + Math.floor(r() * Math.min(2, on.length)));
    return { change: updatePicksWithChange(s, "cv1", (w) => { for (const id of gone) w.remove(id); }).change, what: `agent removes ${gone.map((id) => id.slice(-4))}`, events: gone.map((id) => ({ remove: id })) };
  };
  const reorders = (r: () => number, on: readonly string[]) => {
    const next = shuffled(r, on);
    return { change: updatePicksWithChange(s, "cv1", (w) => w.reorder(next.map((itemId) => ({ itemId })))).change, what: `agent reorders to ${next.map((id) => id.slice(-4))}`, events: [{ order: next }] };
  };
  return {
    entity: "pick", groupId: "cv1", cap: PICKS_MAX,
    order, positions: () => new Map(list().map((p) => [p.itemId, String(p.ord)])),
    untie(positions, keys) {
      // untiePicks: unless the ords rise in listing order, each pick the one before it reaches or passes moves to one past it.
      const ords = keys.map((k) => Number(positions.get(k)));
      if (ords.every((o, i) => i === 0 || ords[i - 1]! < o)) return positions;
      const out = new Map(positions);
      let prev = -Infinity;
      keys.forEach((k, i) => { const next = Math.max(ords[i]!, prev + 1); out.set(k, String(next)); prev = next; });
      return out;
    },
    idOf: (c) => ({ made: c.rows.picks.filter((d) => !d.before).map((d) => d.after!.itemId), removed: c.rows.picks.filter((d) => !d.after).map((d) => d.before!.itemId) }),
    touches: (c) => c.rows.picks.map((d) => ({
      key: (d.after ?? d.before)!.itemId, rowKey: pickRowKey((d.after ?? d.before)!), before: d.before && { role: d.before.role }, after: d.after && { role: d.after.role }, ...sameAndMoved(d),
    })),
    rows: () => new Map(list().map((p) => [p.itemId, p.role])),
    initial: () => pool.slice(0, 3).map((id) => ({ add: id, role: null })),
    agent(r) {
      const on = order(), free = on.length < PICKS_MAX ? off() : [], roll = r();
      if (rich) {
        if (free.length && (roll < 0.25 || !on.length)) {
          const id = any(r, free), as = role(r);
          return { change: updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: id, role: as }); }).change, what: `agent adds ${id.slice(-4)} as ${tag(as)}`, events: [{ add: id, role: as }] };
        }
        if (on.length && roll < 0.4) return removes(r, on);
        if (on.length >= 2 && roll < 0.55) return reorders(r, on);
        if (on.length && roll < 0.75) {
          const id = any(r, on), as = role(r);
          return { change: updatePicksWithChange(s, "cv1", (w) => { w.setRole(id, as); }).change, what: `agent sets ${id.slice(-4)} to ${tag(as)}`, events: [{ key: id, role: as }] };
        }
        if (on.length && roll < 0.87) {
          // Removed and added again in one change: alike in every column (role, `ord`, creation time) it is the row
          // it was; otherwise it is a new one.
          const id = any(r, on), was = list().find((p) => p.itemId === id)!, as = r() < 0.6 ? was.role : role(r);
          const change = updatePicksWithChange(s, "cv1", (w) => { w.remove(id); w.add({ itemId: id, role: as }); }).change, now = list().find((p) => p.itemId === id)!;
          const alike = was.role === now.role && was.ord === now.ord && was.createdAt === now.createdAt;
          return { change, what: `agent removes and adds ${id.slice(-4)} as ${tag(as)}${alike ? " (alike)" : ""}`, events: alike ? [] : [{ remove: id }, { add: id, role: as }] };
        }
      } else {
        if (free.length && (roll < 0.3 || !on.length)) { const id = any(r, free); return { change: updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: id }); }).change, what: `agent adds ${id.slice(-4)}`, events: [{ add: id, role: null }] }; }
        if (on.length && roll < 0.55) return removes(r, on);
        if (on.length >= 2 && roll < 0.85) return reorders(r, on);
      }
      if (!on.length || !free.length) return null;
      const out = any(r, on), into = any(r, free);
      return { change: updatePicksWithChange(s, "cv1", (w) => { w.remove(out); w.add({ itemId: into }); }).change, what: `agent swaps ${out.slice(-4)} for ${into.slice(-4)}`, events: [{ remove: out }, { add: into, role: null }] };
    },
    person(r) {
      const on = order(), free = on.length < PICKS_MAX ? off() : [], roll = r();
      if (rich) {
        if (roll < 0.3 && free.length) { const id = any(r, free), as = role(r); picks.add("cv1", { itemId: id, role: as }); return { what: `person adds ${id.slice(-4)} as ${tag(as)}`, events: [{ add: id, role: as }], added: id }; }
        if (roll < 0.5 && on.length) { const id = any(r, on); picks.remove("cv1", id); return { what: `person removes ${id.slice(-4)}`, events: [{ remove: id }] }; }
        if (roll < 0.7 && on.length) { const id = any(r, on), as = role(r); picks.setRole("cv1", id, as); return { what: `person sets ${id.slice(-4)} to ${tag(as)}`, events: [{ key: id, role: as }] }; }
      } else {
        if (roll < 0.4 && free.length) { const id = any(r, free); picks.add("cv1", { itemId: id }); return { what: `person adds ${id.slice(-4)}`, events: [{ add: id, role: null }], added: id }; }
        if (roll < 0.7 && on.length) { const id = any(r, on); picks.remove("cv1", id); return { what: `person removes ${id.slice(-4)}`, events: [{ remove: id }] }; }
      }
      if (on.length >= 2) { const next = shuffled(r, on); picks.reorder("cv1", next.map((itemId) => ({ itemId }))); return { what: `person reorders to ${next.map((id) => id.slice(-4))}`, events: [{ order: next }] }; }
      return null;
    },
    addFresh() { const id = fresh(); picks.add("cv1", { itemId: id }); return { key: id, event: { add: id, role: null } }; },
  };
}

function boardGroup(s: FixtureStore): Group {
  const board = s.createBoard({ title: "Board" }).id, pool: string[] = [];
  const fresh = () => { const id = userItem(s, `S${pool.length}`); pool.push(id); return id; };
  for (let i = 0; i < 6; i++) fresh();
  s.addSaves(board, pool.slice(0, 3));
  const rows = () => s.db.prepare("SELECT id, item_id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(board).map((r) => ({ id: String(r.id), itemId: String(r.item_id), ord: String(r.ord) }));
  const ids = () => rows().map((r) => r.id), off = () => pool.filter((id) => !rows().some((r) => r.itemId === id));
  const itemOf = (id: string | null) => (id === null ? null : rows().find((r) => r.id === id)!.itemId);
  const any = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  /** A random place for save `id` among the other saves: its neighbours. */
  const place = (r: () => number, id: string): [string | null, string | null] | null => {
    const rest = ids().filter((x) => x !== id);
    if (!rest.length) return null;
    const at = Math.floor(r() * (rest.length + 1));
    return [rest[at - 1] ?? null, rest[at] ?? null];
  };
  const moved = (id: string, where: [string | null, string | null]): Event => ({ move: itemOf(id)!, after: itemOf(where[0]) });
  return {
    entity: "save", groupId: board, cap: Infinity,
    order: () => rows().map((r) => r.itemId), positions: () => new Map(rows().map((r) => [r.itemId, r.ord])), untie: (positions) => positions,
    idOf: (c) => ({ made: c.rows.saves.filter((d) => !d.before).map((d) => d.after!.itemId), removed: c.rows.saves.filter((d) => !d.after).map((d) => d.before!.itemId) }),
    touches: (c) => c.rows.saves.map((d) => ({ key: (d.after ?? d.before)!.itemId, rowKey: (d.after ?? d.before)!.id, before: d.before && { role: null }, after: d.after && { role: null }, ...sameAndMoved(d) })),
    rows: () => new Map(rows().map((r) => [r.itemId, null])),
    initial: () => pool.slice(0, 3).map((id) => ({ add: id, role: null })),
    agent(r) {
      const on = ids(), free = off(), roll = r();
      if (free.length && (roll < 0.35 || !on.length)) { const item = any(r, free); return { change: addSavesWithChange(s, board, [item]).change, what: `agent saves ${item.slice(-4)}`, events: [{ add: item, role: null }] }; }
      if (on.length && roll < 0.6) { const id = any(r, on), item = itemOf(id)!; return { change: removeSavesWithChange(s, [id]).change, what: `agent removes ${id.slice(-4)}`, events: [{ remove: item }] }; }
      if (on.length >= 2) {
        const id = any(r, on), where = place(r, id)!, event = moved(id, where);
        return { change: moveSaveWithChange(s, id, where[0], where[1]).change, what: `agent moves ${id.slice(-4)} between ${where.map((x) => x?.slice(-4))}`, events: [event] };
      }
      return null;
    },
    person(r) {
      const on = ids(), free = off(), roll = r();
      if (roll < 0.4 && free.length) { const item = any(r, free); s.addSaves(board, [item]); return { what: `person saves ${item.slice(-4)}`, events: [{ add: item, role: null }], added: item }; }
      if (roll < 0.7 && on.length) { const id = any(r, on), item = itemOf(id)!; s.removeSaves([id]); return { what: `person removes ${id.slice(-4)}`, events: [{ remove: item }] }; }
      if (on.length >= 2) { const id = any(r, on), where = place(r, id)!, event = moved(id, where); s.moveSave(id, where[0], where[1]); return { what: `person moves ${id.slice(-4)} between ${where.map((x) => x?.slice(-4))}`, events: [event] }; }
      return null;
    },
    addFresh() { const item = fresh(); s.addSaves(board, [item]); return { key: item, event: { add: item, role: null } }; },
  };
}

interface Applied { change: StoreAgentChange; n: number }
/** A put-back not replayed yet: the order right before its undo, and the rows a person added since (null once anything else happened). */
interface Pending extends Applied { putBack: StoreAgentChange; before: string[]; adds: string[] | null }
/** A row in the model: its key, its instance (numbered by the add that made it), its role and its order change. */
interface Row { key: string; inst: number; role: string | null; placedBy: number }
/** What the model knows of a change or put-back: its moment, and for each row it records the model's row before it and as it left it. */
interface Recorded { moment: number; touches: { t: Touch; before: Row | null; after: Row | null }[] }
/** A check's result in the model's terms: undone already, or each conflict as `<model key>:<code>` (`#group` for the whole group). */
interface Verdict { already: boolean; conflicts: string[] }
type Kind = "created" | "removed" | "replaced" | "edited";
const kindOf = (before: Row | null, after: Row | null): Kind => (!before ? "created" : !after ? "removed" : before.inst !== after.inst ? "replaced" : "edited");

/**
 * The seeds a test file runs: RAND_SEEDS when set ("201-600", or "1,5,9-12"), else `fallback`, each with RAND_STEPS
 * steps when set, else its own. For sweeps run by hand; the check runs the fallbacks.
 */
export function seedsOr(fallback: readonly (readonly [number, number])[]): [number, number][] {
  const env = process.env.RAND_SEEDS, steps = Number(process.env.RAND_STEPS) || undefined;
  if (!env) return fallback.map(([seed, n]) => [seed, steps ?? n]);
  return env.split(",").flatMap((part) => {
    const [a, b] = part.split("-").map((x) => Number(x.trim()));
    if (!Number.isSafeInteger(a) || (b !== undefined && !Number.isSafeInteger(b))) throw new Error(`RAND_SEEDS: cannot read ${part}`);
    return Array.from({ length: b === undefined ? 1 : b - a! + 1 }, (_, i): [number, number] => [a! + i, steps ?? 100]);
  });
}

/**
 * Lets the test worker answer its runner between runs: a long synchronous loop starves it, and vitest then reports
 * "Timeout calling onTaskUpdate" though every test passed.
 */
export const yieldToWorker = () => new Promise<void>((resolve) => setImmediate(resolve));

export function run(kind: "picks" | "saves", seed: number, steps: number, rich = false): void {
  // Ids numbered from the seed, so a run replays exactly (item ids break ties in listing order).
  let ids = seed * 1_000_000;
  const uuid = vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
    const h = (ids++).toString(16).padStart(32, "0");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` as ReturnType<typeof crypto.randomUUID>;
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  let clock = Date.UTC(2026, 11, 20, 12);
  vi.setSystemTime(clock);
  try {
    const s = fixtureStore(), g = kind === "picks" ? canvasGroup(s, rich, rich && seed % 3 === 0) : boardGroup(s);
    runSteps(s, g, `${kind}${rich ? " (rich)" : ""}`, seed, steps, generator(seed), () => vi.setSystemTime(++clock));
  } finally {
    uuid.mockRestore();
    vi.useRealTimers();
  }
}

function runSteps(s: FixtureStore, g: Group, kind: string, seed: number, steps: number, r: () => number, tick: () => void): void {
  const log: string[] = [];
  const fail = (why: string): never => { throw new Error(`${kind}, seed ${seed}: ${why}\n    ${log.join("\n    ")}`); };
  const expectSame = (a: unknown, b: unknown, why: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${why}\n      was ${JSON.stringify(a)}\n      now ${JSON.stringify(b)}`); };
  const noTies = () => { const p = [...g.positions().values()]; if (new Set(p).size !== p.length) fail(`two rows share a position: ${p.join(" ")}`); };
  const short = (id: string) => id.slice(-4);
  let live: Applied[] = [], pending: Pending[] = [], made = 0;
  const checks = (xs: readonly Applied[]) => Object.fromEntries(xs.map((x) => [x.n, codes(checkAgentChangeRevert(s, x.change))]));
  /** As checks, leaving out conflicts about the whole group (the canvas limit), which rows a person added can bring on. */
  const rowChecks = (xs: readonly Applied[]) => Object.fromEntries(xs.map((x) => [x.n, codes(checkAgentChangeRevert(s, x.change).filter((c) => c.id !== g.groupId))]));
  // The rows a change touches, by what makes them one: a pick is its item on the canvas, and a save is its id and
  // also its item on the board, since a board holds an item once (a save of the same item under a new id is the
  // same place, and a put-back of one makes the undo of a removal of the other "occupied").
  const rowKeys = (c: StoreAgentChange) => new Set([
    ...c.rows.picks.map((d) => (d.after ?? d.before)!.itemId),
    ...c.rows.saves.flatMap((d) => { const row = (d.after ?? d.before)!; return [row.id, `${row.boardId}\u0000${row.itemId}\u0000${row.part ?? ""}`]; }),
  ]);

  // The model: the rows in their order, the next instance and order change numbers, the current moment, and the order
  // at the end of each earlier moment.
  let rows: Row[] = [], nextInst = 0, nextPlace = 0, moment = 0, ends = new Map<number, Row[]>(), seqOffset: number | null = null;
  const records = new Map<StoreAgentChange, Recorded>();
  const copy = (xs: readonly Row[]) => xs.map((x) => ({ ...x }));
  const on = (key: string, xs: readonly Row[] = rows) => xs.find((x) => x.key === key);
  const saved = () => ({ rows: copy(rows), nextInst, nextPlace, moment, ends: new Map(ends) });
  const restore = (m: ReturnType<typeof saved>) => { rows = copy(m.rows); nextInst = m.nextInst; nextPlace = m.nextPlace; moment = m.moment; ends = new Map(m.ends); };
  /** A new moment starts (an agent change, or an undo that keeps a put-back): the order now ends the one before. */
  const begin = () => { ends.set(moment, copy(rows)); return ++moment; };
  /** Plays a step's events; returns the keys whose row it added or removed. */
  const play = (events: readonly Event[]): Set<string> => {
    const fresh = new Set<string>();
    for (const e of events) {
      if ("add" in e) {
        if (on(e.add)) fail(`the model already has ${short(e.add)} there`);
        rows.push({ key: e.add, inst: nextInst++, role: e.role, placedBy: nextPlace++ });
        fresh.add(e.add);
      } else if ("remove" in e) {
        if (!on(e.remove)) fail(`the model has no ${short(e.remove)} to remove`);
        rows = rows.filter((x) => x.key !== e.remove);
        fresh.add(e.remove);
      } else if ("order" in e) {
        const by = new Map(rows.map((x) => [x.key, x]));
        if (e.order.length !== rows.length || e.order.some((k) => !by.has(k))) fail(`a new order of other rows than the model has: ${e.order.map(short)}`);
        rows = e.order.map((k) => by.get(k)!);
      } else if ("move" in e) {
        const row = on(e.move) ?? fail(`the model has no ${short(e.move)} to move`);
        rows = rows.filter((x) => x !== row);
        rows.splice(e.after === null ? 0 : rows.findIndex((x) => x.key === e.after) + 1, 0, row);
      } else (on(e.key) ?? fail(`the model has no ${short(e.key)}`)).role = e.role;
    }
    return fresh;
  };
  /** A write by the agent or a person: each row it kept whose position key it changed is placed by a new order change. */
  const placedAnew = (was: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>, fresh: ReadonlySet<string>) => {
    for (const row of rows) if (!fresh.has(row.key) && was.has(row.key) && was.get(row.key) !== now.get(row.key)) row.placedBy = nextPlace++;
  };
  /** The store's rows must be the model's, in its order, with its roles. */
  const sameAsModel = (why: string) => {
    expectSame(rows.map((x) => x.key), g.order(), `${why}: the rows are not in the order the model has`);
    expectSame(rows.map((x) => [x.key, x.role]).sort(), [...g.rows()].sort(), `${why}: the rows are not the ones the model has`);
  };
  /** Records what the model knows of `c`, made between `was` and the model now, in moment `at`: what it records must be what the model has. */
  const track = (c: StoreAgentChange, was: readonly Row[], label: string, at: number) => {
    if (c.seq === undefined) fail(`${label} has no number`);
    if (seqOffset === null) seqOffset = c.seq! - at;
    else if (c.seq! - at !== seqOffset) fail(`${label} is numbered ${c.seq}, but the model counts it as moment ${at} (and ${seqOffset} apart before)`);
    const touches = g.touches(c).map((t) => {
      const then = on(t.key, was), now = on(t.key);
      if (!!t.before !== !!then || (t.before && then && t.before.role !== then.role)) fail(`${label} records ${short(t.key)} before it as ${JSON.stringify(t.before)}; the model had ${JSON.stringify(then ?? null)}`);
      if (!!t.after !== !!now || (t.after && now && t.after.role !== now.role)) fail(`${label} records ${short(t.key)} after it as ${JSON.stringify(t.after)}; the model has ${JSON.stringify(now ?? null)}`);
      if (then && now) {
        if (t.same !== (then.inst === now.inst)) fail(`${label} records ${short(t.key)} as ${t.same ? "the same row" : "another row"}; the model has instances ${then.inst} and ${now.inst}`);
        if (t.same && t.moved !== (then.placedBy !== now.placedBy)) fail(`${label} records ${short(t.key)} as ${t.moved ? "" : "not "}reordered; the model has order changes ${then.placedBy} and ${now.placedBy}`);
      }
      return { t, before: then ? { ...then } : null, after: now ? { ...now } : null };
    });
    records.set(c, { moment: at, touches });
  };
  /** What `c`'s check must answer, by the model alone (planRevert's rule, in the model's terms). */
  const predict = (c: StoreAgentChange): Verdict => {
    const rec = records.get(c)!, out: string[] = [];
    let allBefore = true, restores = false;
    for (const { t, before, after } of rec.touches) {
      const cur = on(t.key), k = kindOf(before, after), moved = k === "edited" && before!.placedBy !== after!.placedBy;
      const content = k !== "edited" || before!.role !== after!.role; // whether the role is compared
      if (!before) { if (cur) allBefore = false; } else {
        restores = true;
        if (!cur || cur.inst !== before.inst || (content && cur.role !== before.role) || ((k !== "edited" || moved) && cur.placedBy !== before.placedBy)) allBefore = false;
      }
      if (after) {
        if (!cur || cur.inst !== after.inst) out.push(`${t.key}:missing`);
        else if (moved && cur.placedBy !== after.placedBy) out.push(`${t.key}:changed`);
        else if (content && cur.role !== after.role) out.push(`${t.key}:changed`);
      } else if (cur) out.push(`${t.key}:occupied`);
    }
    if (allBefore && restores && out.length) return { already: true, conflicts: [] };
    if (g.entity === "pick" && rec.touches.some((x) => x.before && !x.after)) {
      const touched = new Set(rec.touches.map((x) => x.t.key));
      if (rows.filter((x) => !touched.has(x.key)).length + rec.touches.filter((x) => x.before).length > g.cap) out.push("#group:occupied");
    }
    return { already: false, conflicts: out.sort() };
  };
  /** The store's answer in the model's terms. */
  const observed = (c: StoreAgentChange, conflicts: readonly UndoConflict[]): Verdict => {
    if (codes(conflicts) === "change:already_undone") return { already: true, conflicts: [] };
    const keyOf = new Map(records.get(c)!.touches.map((x) => [x.t.rowKey, x.t.key]));
    return {
      already: false,
      conflicts: conflicts.map((x) => {
        const key = x.entity !== g.entity ? undefined : x.id === g.groupId ? "#group" : keyOf.get(x.id);
        return key === undefined ? fail(`a conflict the model has no row for: ${x.entity} ${x.id} ${x.code} (${x.message})`) : `${key}:${x.code}`;
      }).sort(),
    };
  };
  const refusedBy = (v: Verdict) => v.already || v.conflicts.length > 0;
  const verify = (c: StoreAgentChange, label: string) => expectSame(predict(c), observed(c, checkAgentChangeRevert(s, c)), `${label} does not check as the model predicts`);
  const verifyAll = () => {
    for (const x of live) verify(x.change, `c${x.n}`);
    for (const p of pending) verify(p.putBack, `the put-back of c${p.n}`);
  };
  /**
   * The model after reverting `c` (which it allows): the rows `c` made go; the rows it removed or replaced come back
   * as it recorded them before it, as do rows it reordered (with their role back where `c` changed it); a role it
   * changed alone goes back in place. Each row put back goes right after the last row there now that sat below it at
   * the end of the moment before `c` or, for a row taken away since, at the end of the last moment it was there,
   * compared then only while the row put back was there as the instance and order change it puts back. Rows put back
   * keep their order then; the other rows keep theirs.
   */
  const revertModel = (c: StoreAgentChange) => {
    const rec = records.get(c)!, S = rec.moment, then = ends.get(S - 1)!, back: Row[] = [], gone = new Set<Row>();
    for (const { t, before, after } of rec.touches) {
      const cur = on(t.key), k = kindOf(before, after);
      if (k === "created") gone.add(cur!);
      else if (k === "removed") back.push({ ...before! });
      else if (k === "replaced") { gone.add(cur!); back.push({ ...before! }); } else {
        const role = before!.role !== after!.role ? before!.role : cur!.role;
        if (before!.placedBy !== after!.placedBy) { gone.add(cur!); back.push({ ...cur!, role, placedBy: before!.placedBy }); } else cur!.role = role;
      }
    }
    const existing = rows.filter((x) => !gone.has(x)), at = (end: readonly Row[], key: string) => end.findIndex((x) => x.key === key);
    for (const b of back) {
      const i = at(then, b.key);
      if (i < 0 || then[i]!.inst !== b.inst || then[i]!.placedBy !== b.placedBy) fail(`the model puts ${short(b.key)} back as a row that was not there right before moment ${S}`);
    }
    back.sort((x, y) => at(then, x.key) - at(then, y.key));
    const frames = existing.flatMap((e, i) => {
      for (let T = S - 1; T >= 0; T--) { const j = ends.get(T)!.findIndex((x) => x.inst === e.inst); if (j >= 0) return [{ i, T, j }]; }
      return [];
    });
    const after = new Map<number, Row[]>();
    let last = -1;
    for (const b of back) {
      for (const f of frames) {
        const end = ends.get(f.T)!, k = at(end, b.key);
        if (k < 0 || (f.T !== S - 1 && (end[k]!.inst !== b.inst || end[k]!.placedBy !== b.placedBy))) continue;
        if (f.j < k) last = Math.max(last, f.i);
      }
      after.set(last, [...(after.get(last) ?? []), b]);
    }
    rows = [...(after.get(-1) ?? []), ...existing.flatMap((e, i) => [e, ...(after.get(i) ?? [])])];
  };
  /** A put-back names every row of its change that the undo changed (instance, role or order change), and no other. */
  const namesWhatChanged = (c: StoreAgentChange, putBack: StoreAgentChange, was: readonly Row[], label: string) => {
    const named = new Set(g.touches(putBack).map((t) => t.key)), mine = new Set(records.get(c)!.touches.map((x) => x.t.key));
    for (const key of mine) {
      const b = on(key, was), a = on(key);
      const same = b && a ? b.inst === a.inst && b.role === a.role && b.placedBy === a.placedBy : !b && !a;
      if (!same && !named.has(key)) fail(`${label} leaves out ${short(key)}, which the undo changed`);
    }
    for (const key of named) if (!mine.has(key)) fail(`${label} names ${short(key)}, which its change does not`);
  };
  /** Runs an undo or replay that may be refused: a refusal must have written nothing. */
  const guarded = (fn: () => void): UndoConflict[] | null => {
    const was = exact(s), refused = attempt(fn);
    if (refused) expectSame(was, exact(s), `refused (${codes(refused)}) but wrote`);
    return refused;
  };
  const undo = (x: Applied): StoreAgentChange | null => {
    const was = g.order(), { made: madeRows, removed } = g.idOf(x.change), wasRows = copy(rows), wasModel = saved(), want = predict(x.change);
    const S = begin();
    let putBack: StoreAgentChange | null = null;
    const refused = guarded(() => { putBack = revertAgentChangeWithPutBack(s, x.change).putBack; });
    if (refused) {
      restore(wasModel);
      expectSame(want, observed(x.change, refused), `the undo of c${x.n} was refused, but not as the model predicts`);
      log.push(`undo c${x.n}: refused ${codes(refused)}`);
      return null;
    }
    log.push(`undo c${x.n}`);
    if (refusedBy(want)) fail(`the undo of c${x.n} went through, but the model predicts ${JSON.stringify(want)}`);
    noTies();
    const expected = new Set([...was.filter((id) => !madeRows.includes(id)), ...removed]);
    expectSame([...expected].sort(), [...g.order()].sort(), `undo of c${x.n} did not remove exactly what it made and bring back what it removed`);
    revertModel(x.change);
    sameAsModel(`after undoing c${x.n}`);
    track(putBack!, wasRows, `the put-back of c${x.n}`, S);
    namesWhatChanged(x.change, putBack!, wasRows, `the put-back of c${x.n}`);
    return putBack;
  };
  /** Replays a put-back (or reverts any recorded change) the model allows, keeping the model in step. */
  const replay = (c: StoreAgentChange, why: string) => {
    const want = predict(c);
    if (refusedBy(want)) fail(`${why}: the model predicts ${JSON.stringify(want)}`);
    revertAgentChange(s, c);
    revertModel(c);
  };
  play(g.initial());
  sameAsModel("at the start");

  for (let step = 0; step < steps; step++) {
    if (r() < 0.5) tick(); // about half the steps share a millisecond with the one before
    const roll = r();
    if (roll < 0.3 || !live.length) {
      const was = copy(rows), wasModel = saved(), positions = g.untie(g.positions(), g.order()), S = begin(), done = g.agent(r);
      if (!done) { restore(wasModel); continue; }
      live.push({ change: done.change, n: made }); log.push(`c${made}: ${done.what}`);
      placedAnew(positions, g.positions(), play(done.events));
      sameAsModel(`after c${made}`);
      track(done.change, was, `c${made++}`, S);
      noTies();
      for (const p of pending) p.adds = null;
    } else if (roll < 0.5) {
      const positions = g.positions(), done = g.person(r);
      if (done) {
        log.push(done.what);
        placedAnew(positions, g.positions(), play(done.events));
        sameAsModel(`after "${done.what}"`);
        for (const p of pending) p.adds = done.added && p.adds ? [...p.adds, done.added] : null;
      }
    } else if (roll < 0.65) {
      // Undo one change; half the time its put-back is replayed at once, which must leave everything as it was.
      const x = live[Math.floor(r() * live.length)]!, was = state(s), before = checks(live), order = g.order(), wasRows = copy(rows);
      const putBack = undo(x);
      if (!putBack) continue;
      verifyAll();
      for (const p of pending) p.adds = null;
      if (r() < 0.5) {
        const refused = guarded(() => replay(putBack, `the put-back of c${x.n}, replayed at once`));
        if (refused) fail(`the put-back of c${x.n}, replayed at once, was refused: ${codes(refused)}`);
        log.push(`put back c${x.n} at once`);
        sameAsModel(`after putting back c${x.n} at once`);
        expectSame(was, state(s), `undoing c${x.n} and putting it back at once changed rows, their order, instances or order changes`);
        expectSame(before, checks(live), "a change checks differently after an undo put back at once");
        expectSame(wasRows, rows, `undoing c${x.n} and putting it back at once left other rows in the model`);
        verifyAll();
      } else {
        live = live.filter((y) => y !== x);
        pending.push({ ...x, putBack, before: order, adds: [] });
      }
    } else if (roll < 0.75) {
      // The undo of a run: its last changes newest first, all or nothing; a person adds rows; the compensation
      // replays the put-backs oldest change first, all or nothing, and must succeed.
      const k = 1 + Math.floor(r() * Math.min(3, live.length)), chain = live.slice(-k).reverse();
      const was = g.order(), before = rowChecks(live), putBacks: StoreAgentChange[] = [], snap = state(s), wasModel = saved(), held = [was.length];
      let refusedAt: { x: Applied; want: Verdict } | null = null;
      const refused = guarded(() => s.transaction(() => {
        for (const x of chain) {
          const then = copy(rows), want = predict(x.change), S = begin();
          let putBack: StoreAgentChange;
          try { putBack = revertAgentChangeWithPutBack(s, x.change).putBack; } catch (e) { refusedAt = { x, want }; throw e; }
          if (refusedBy(want)) fail(`the undo of c${x.n} in a run went through, but the model predicts ${JSON.stringify(want)}`);
          revertModel(x.change);
          track(putBack, then, `the put-back of c${x.n} in a run`, S);
          namesWhatChanged(x.change, putBack, then, `the put-back of c${x.n} in a run`);
          putBacks.push(putBack);
          held.push(g.order().length);
        }
      }));
      if (refused) {
        restore(wasModel);
        const at = refusedAt as { x: Applied; want: Verdict } | null;
        if (!at) fail(`the undo of a run was refused (${codes(refused)}) outside an undo`);
        expectSame(at!.want, observed(at!.x.change, refused), `the undo of c${at!.x.n} in a run was refused, but not as the model predicts`);
        log.push(`undo run c${chain.map((x) => x.n)}: refused ${codes(refused)} at c${at!.x.n}`);
        continue;
      }
      noTies();
      sameAsModel(`after undoing the run c${chain.map((x) => x.n)}`);
      for (const p of pending) p.adds = null;
      // As many as the group can hold at every step of putting the run back (a canvas holds at most PICKS_MAX picks):
      // each replay brings back the rows there before its undo, so the run passes through every count it held, plus
      // the added rows. (Devin's review of 19e6b47: rich seeds 179 and 198 at 150 steps added past the limit.)
      const added = Array.from({ length: Math.max(0, Math.min(Math.floor(r() * 3), g.cap - Math.max(...held))) }, () => { const a = g.addFresh(); play([a.event]); return a.key; });
      log.push(`undo run c${chain.map((x) => x.n)}, person adds ${added.map(short)}`);
      const failed = attempt(() => s.transaction(() => { for (const [i, p] of [...putBacks].reverse().entries()) replay(p, `replaying the run's put-back ${i}`); }));
      if (failed) fail(`replaying the run's put-backs after a person only added rows was refused: ${codes(failed)}`);
      log.push("put the run back");
      noTies();
      sameAsModel("after putting the run back");
      expectSame([...was, ...added], g.order(), "the rows that were there before the undo are not back in their order with the added rows after them");
      expectSame(before, rowChecks(live), "a change checks differently after its run's undo was put back");
      if (!added.length) expectSame(snap, state(s), "a run's undo put back with nothing in between changed rows, their order, instances or order changes");
      verifyAll();
    } else if (pending.length) {
      // A put-back replayed later; sometimes through its own put-back, which is applied at once to check it is exact.
      const p = pending[Math.floor(r() * pending.length)]!, was = state(s), before = checks(live), inverse = r() < 0.4, wasRows = copy(rows), wasModel = saved();
      const want = predict(p.putBack), S = inverse ? begin() : moment;
      let back: StoreAgentChange | null = null;
      const refused = guarded(() => { if (inverse) back = revertAgentChangeWithPutBack(s, p.putBack).putBack; else revertAgentChange(s, p.putBack); });
      if (refused) {
        restore(wasModel);
        expectSame(want, observed(p.putBack, refused), `putting back c${p.n} was refused, but not as the model predicts`);
        log.push(`put back c${p.n}: refused ${codes(refused)}`);
        if (r() < 0.5) pending = pending.filter((y) => y !== p); // the person gives up on it
        continue;
      }
      log.push(`put back c${p.n}${inverse ? " (with its inverse)" : ""}`);
      if (refusedBy(want)) fail(`putting back c${p.n} went through, but the model predicts ${JSON.stringify(want)}`);
      revertModel(p.putBack);
      sameAsModel(`after putting back c${p.n}`);
      if (back) { track(back, wasRows, `the inverse of c${p.n}'s put-back`, S); namesWhatChanged(p.putBack, back, wasRows, `the inverse of c${p.n}'s put-back`); }
      noTies();
      if (p.adds) {
        expectSame("", codes(checkAgentChangeRevert(s, p.change)), `c${p.n}, put back with only added rows since its undo, cannot be undone again`);
        expectSame([...p.before, ...p.adds], g.order(), `c${p.n}, put back with only added rows since its undo, is not in the order it had with the added rows after it`);
      }
      for (const q of pending) q.adds = null;
      const after = checks(live), mine = rowKeys(p.putBack);
      for (const x of live) {
        if (x.change.seq! > p.putBack.seq! && before[x.n] === "" && ![...rowKeys(x.change)].some((k) => mine.has(k)) && after[x.n] !== "")
          fail(`c${x.n}, made after c${p.n}'s undo on other rows, checked clean before c${p.n} was put back and does not now: ${after[x.n]}`);
      }
      if (back && r() < 0.5) {
        const again = guarded(() => replay(back!, `the inverse of c${p.n}'s put-back, applied at once`));
        if (again) fail(`the inverse of c${p.n}'s put-back, applied at once, was refused: ${codes(again)}`);
        log.push(`undid putting back c${p.n}`);
        sameAsModel(`after undoing putting back c${p.n}`);
        expectSame(was, state(s), `putting back c${p.n} and undoing that at once changed rows, their order, instances or order changes`);
        expectSame(wasRows, rows, `putting back c${p.n} and undoing that at once left other rows in the model`);
        verifyAll();
        continue;
      }
      pending = pending.filter((y) => y !== p);
      live.push(p);
      live.sort((a, b) => a.n - b.n);
      verifyAll();
    }
  }
  verifyAll();
}
