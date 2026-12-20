import { vi } from "vitest";
import { CreateItemInputSchema, PICKS_MAX, pickRowKey, type StoreAgentChange, type UndoConflict } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, addSavesWithChange, buildUserItem, checkAgentChangeRevert, moveSaveWithChange, removeSavesWithChange, revertAgentChange,
  revertAgentChangeWithPutBack, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Randomized sequences of agent changes (run by undo-random-sequences, undo-random-saves and undo-random-rich), undos (each keeping its put-back), a person's edits and put-backs replayed
 * later, on a canvas's picks and on a board's saves (Devin's reviews of d41f8f1 and 3955844). Each run is seeded,
 * and ids are numbered from the seed too, so a failure names its seed and the steps that led to it and replays alike.
 *
 * Beside the store, each run keeps its own model of which row is where: every add, the agent's or a person's, makes a
 * new row instance on its key (a pick's item on the canvas, a save's item on the board), even when it is alike in
 * every column to one there before; an undo or put-back brings back the very instances its change recorded. A
 * change records, for each row it touches, the instance there before it and the one it left. From that model alone:
 * - a check reports a row `missing` exactly where the instance a change or put-back left is no longer on its key
 *   (gone, or another instance in its place), and `occupied` exactly where a key it would put a row back on holds one;
 * - an undo or put-back that goes through was allowed by the model, and leaves the rows and roles the model says;
 * - the rows a change or put-back records are rows the model has there, with the roles it has.
 * And as before, after every step:
 * - no two picks share an `ord`, and no two saves share an order key, after any agent change, undo or put-back;
 * - a refused undo or put-back wrote nothing (rows, identities and order history);
 * - an undo removed exactly the rows its change made and brought back exactly the ones it removed;
 * - an undo whose put-back is replayed at once leaves rows, identities and order history exactly as they were, and
 *   every change checks as it did;
 * - undoing the last changes of a run, a person adding rows, then replaying the put-backs oldest change first always
 *   succeeds and leaves the rows that were there in their order with the added rows after them, and every change
 *   checks as it did before the undo;
 * - a put-back replayed later, with only rows a person added in between, leaves the rows in the order they had right
 *   before its undo with those rows after them, and its change undoable again; every change made after the put-back
 *   on other rows that checked clean still does; the inverse of a put-back replay, applied at once, leaves everything
 *   as it was.
 * The rich runs also edit roles (the agent and a person), let the agent remove a pick and add it again in one change,
 * and start one canvas in three from older data: picks with tied `ord`s and no identity or arrival records.
 */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
/** mulberry32: a small seeded generator, so every run can be replayed from its seed. */
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const hasTable = (s: FixtureStore, name: string) => !!s.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const snapshot = (s: FixtureStore) => JSON.stringify({
  saves: s.db.prepare("SELECT id, board_id, item_id, ord, saved_at FROM saves ORDER BY id").all(),
  // Each pick with its identity (a record left on a key no row holds says nothing, and is not compared).
  picks: s.db.prepare(hasTable(s, "agent_row_identities")
    ? `SELECT p.canvas_id, p.item_id, p.part, p.role, p.ord, p.created_at, i.identity FROM canvas_picks p LEFT JOIN agent_row_identities i
       ON i.workspace_id=p.workspace_id AND i.entity='pick' AND i.row_key=(p.canvas_id || char(0) || p.item_id || char(0) || p.part) ORDER BY p.canvas_id, p.item_id, p.part`
    : "SELECT canvas_id, item_id, part, role, ord, created_at FROM canvas_picks ORDER BY canvas_id, item_id, part").all(),
  moves: s.db.prepare("SELECT entity, row_key, seq, from_key, to_key FROM agent_undo_key_moves ORDER BY entity, row_key, seq").all(),
  arrivals: s.db.prepare("SELECT entity, row_key, after_seq FROM agent_row_arrivals ORDER BY entity, row_key").all(),
});
const codes = (cs: readonly UndoConflict[]) => cs.map((c) => `${c.entity}:${c.code}`).sort().join(",");
const attempt = (fn: () => void): UndoConflict[] | null => {
  try { fn(); return null; } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
};
const ROLES = [null, "hero", "reference"] as const;

/** What a step did to the rows, as the model counts it: each add is a new instance on its key. */
type Event = { add: string; role: string | null } | { remove: string } | { key: string; role: string | null };
/** A row a change or put-back records, by model key, with the role it read before and after (null: no row). */
interface Touch { key: string; rowKey: string; before: { role: string | null } | null; after: { role: string | null } | null }

/** One ordered group of rows (a canvas's picks or a board's saves), as the sequences see it. */
interface Group {
  entity: "pick" | "save";
  /** Row ids in listed order (a pick's item id, a save's id). */
  order(): string[];
  /** Each row's position (a pick's `ord`, a save's key). */
  positions(): string[];
  /** The row ids a change made and removed. */
  idOf(change: StoreAgentChange): { made: string[]; removed: string[] };
  /** The rows a change or put-back records, by model key. */
  touches(change: StoreAgentChange): Touch[];
  /** The rows there now: model key -> role. */
  rows(): Map<string, string | null>;
  agent(r: () => number): { change: StoreAgentChange; what: string; events: Event[] } | null;
  /** A person's edit; `added` is the row id of a row it added. */
  person(r: () => number): { what: string; events: Event[]; added?: string } | null;
  /** A person adds a row the run has never used: its row id, and the event. */
  addFresh(): { id: string; event: Event };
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
    // Older data: picks from before identities and arrival records, two of them on one `ord`.
    s.db.prepare("UPDATE canvas_picks SET ord = CASE WHEN ord = 0 THEN 1 ELSE ord END").run();
    s.db.prepare("DELETE FROM agent_row_identities").run();
    s.db.prepare("DELETE FROM agent_row_arrivals").run();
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
    return { change: updatePicksWithChange(s, "cv1", (w) => w.reorder(next.map((itemId) => ({ itemId })))).change, what: `agent reorders to ${next.map((id) => id.slice(-4))}`, events: [] };
  };
  return {
    entity: "pick", cap: PICKS_MAX,
    order, positions: () => list().map((p) => String(p.ord)),
    idOf: (c) => ({ made: c.rows.picks.filter((d) => !d.before).map((d) => d.after!.itemId), removed: c.rows.picks.filter((d) => !d.after).map((d) => d.before!.itemId) }),
    touches: (c) => c.rows.picks.map((d) => ({ key: (d.after ?? d.before)!.itemId, rowKey: pickRowKey((d.after ?? d.before)!), before: d.before && { role: d.before.role }, after: d.after && { role: d.after.role } })),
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
      if (on.length >= 2) { const next = shuffled(r, on); picks.reorder("cv1", next.map((itemId) => ({ itemId }))); return { what: `person reorders to ${next.map((id) => id.slice(-4))}`, events: [] }; }
      return null;
    },
    addFresh() { const id = fresh(); picks.add("cv1", { itemId: id }); return { id, event: { add: id, role: null } }; },
  };
}

function boardGroup(s: FixtureStore): Group {
  const board = s.createBoard({ title: "Board" }).id, pool: string[] = [];
  const fresh = () => { const id = userItem(s, `S${pool.length}`); pool.push(id); return id; };
  for (let i = 0; i < 6; i++) fresh();
  s.addSaves(board, pool.slice(0, 3));
  const rows = () => s.db.prepare("SELECT id, item_id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(board).map((r) => ({ id: String(r.id), itemId: String(r.item_id), ord: String(r.ord) }));
  const order = () => rows().map((r) => r.id), off = () => pool.filter((id) => !rows().some((r) => r.itemId === id));
  const itemOf = (id: string) => rows().find((r) => r.id === id)!.itemId;
  const any = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  /** A random place for `id` among the other saves: its neighbours. */
  const place = (r: () => number, id: string): [string | null, string | null] | null => {
    const rest = order().filter((x) => x !== id);
    if (!rest.length) return null;
    const at = Math.floor(r() * (rest.length + 1));
    return [rest[at - 1] ?? null, rest[at] ?? null];
  };
  return {
    entity: "save", cap: Infinity,
    order, positions: () => rows().map((r) => r.ord),
    idOf: (c) => ({ made: c.rows.saves.filter((d) => !d.before).map((d) => d.after!.id), removed: c.rows.saves.filter((d) => !d.after).map((d) => d.before!.id) }),
    touches: (c) => c.rows.saves.map((d) => ({ key: (d.after ?? d.before)!.itemId, rowKey: (d.after ?? d.before)!.id, before: d.before && { role: null }, after: d.after && { role: null } })),
    rows: () => new Map(rows().map((r) => [r.itemId, null])),
    initial: () => pool.slice(0, 3).map((id) => ({ add: id, role: null })),
    agent(r) {
      const on = order(), free = off(), roll = r();
      if (free.length && (roll < 0.35 || !on.length)) { const item = any(r, free); return { change: addSavesWithChange(s, board, [item]).change, what: `agent saves ${item.slice(-4)}`, events: [{ add: item, role: null }] }; }
      if (on.length && roll < 0.6) { const id = any(r, on), item = itemOf(id); return { change: removeSavesWithChange(s, [id]).change, what: `agent removes ${id.slice(-4)}`, events: [{ remove: item }] }; }
      if (on.length >= 2) {
        const id = any(r, on), where = place(r, id)!;
        return { change: moveSaveWithChange(s, id, where[0], where[1]).change, what: `agent moves ${id.slice(-4)} between ${where.map((x) => x?.slice(-4))}`, events: [] };
      }
      return null;
    },
    person(r) {
      const on = order(), free = off(), roll = r();
      if (roll < 0.4 && free.length) { const item = any(r, free), id = s.addSaves(board, [item])[0]!.id; return { what: `person saves ${item.slice(-4)}`, events: [{ add: item, role: null }], added: id }; }
      if (roll < 0.7 && on.length) { const id = any(r, on), item = itemOf(id); s.removeSaves([id]); return { what: `person removes ${id.slice(-4)}`, events: [{ remove: item }] }; }
      if (on.length >= 2) { const id = any(r, on), where = place(r, id)!; s.moveSave(id, where[0], where[1]); return { what: `person moves ${id.slice(-4)} between ${where.map((x) => x?.slice(-4))}`, events: [] }; }
      return null;
    },
    addFresh() { const item = fresh(); return { id: s.addSaves(board, [item])[0]!.id, event: { add: item, role: null } }; },
  };
}

interface Applied { change: StoreAgentChange; n: number }
/** A put-back not replayed yet: the order right before its undo, and the rows a person added since (null once anything else happened). */
interface Pending extends Applied { putBack: StoreAgentChange; before: string[]; adds: string[] | null }
/** A row instance in the model: numbered by the add that made it. */
interface Inst { inst: number; role: string | null }
/** What the model knows of a change or put-back: the instance on each key it records, before it and as it left it. */
interface Recorded { touches: Touch[]; before: Map<string, Inst>; left: Map<string, number> }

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
  const noTies = () => { const p = g.positions(); if (new Set(p).size !== p.length) fail(`two rows share a position: ${p.join(" ")}`); };
  const short = (id: string) => id.slice(-4);
  let live: Applied[] = [], pending: Pending[] = [], made = 0;
  const checks = (xs: readonly Applied[]) => Object.fromEntries(xs.map((x) => [x.n, codes(checkAgentChangeRevert(s, x.change))]));
  // The rows a change touches, by what makes them one: a pick is its item on the canvas, and a save is its id and
  // also its item on the board, since a board holds an item once (a save of the same item under a new id is the
  // same place, and a put-back of one makes the undo of a removal of the other "occupied").
  const rowKeys = (c: StoreAgentChange) => new Set([
    ...c.rows.picks.map((d) => (d.after ?? d.before)!.itemId),
    ...c.rows.saves.flatMap((d) => { const row = (d.after ?? d.before)!; return [row.id, `${row.boardId}\u0000${row.itemId}\u0000${row.part ?? ""}`]; }),
  ]);

  // The model: model key -> the row instance there now.
  let model = new Map<string, Inst>(), nextInst = 0;
  const records = new Map<StoreAgentChange, Recorded>();
  const clone = (m: ReadonlyMap<string, Inst>) => new Map([...m].map(([k, v]) => [k, { ...v }]));
  const play = (events: readonly Event[]) => {
    for (const e of events) {
      if ("add" in e) { if (model.has(e.add)) fail(`the model already has ${short(e.add)} there`); model.set(e.add, { inst: nextInst++, role: e.role }); }
      else if ("remove" in e) { if (!model.delete(e.remove)) fail(`the model has no ${short(e.remove)} to remove`); }
      else model.get(e.key)!.role = e.role;
    }
  };
  /** The rows the store has must be the rows, with the roles, the model has. */
  const sameRows = (why: string) => expectSame([...model].map(([k, m]) => [k, m.role]).sort(), [...g.rows()].sort(), `${why}: the rows are not the ones the model has`);
  /** Records what the model knows of `c`, made between `was` and the model now: every row it records is one the model has there. */
  const track = (c: StoreAgentChange, was: ReadonlyMap<string, Inst>, label: string) => {
    const touches = g.touches(c), before = new Map<string, Inst>(), left = new Map<string, number>();
    for (const t of touches) {
      const then = was.get(t.key), now = model.get(t.key);
      if (!!t.before !== !!then || (t.before && then && t.before.role !== then.role)) fail(`${label} records ${short(t.key)} before it as ${JSON.stringify(t.before)}; the model had ${JSON.stringify(then ?? null)}`);
      if (!!t.after !== !!now || (t.after && now && t.after.role !== now.role)) fail(`${label} records ${short(t.key)} after it as ${JSON.stringify(t.after)}; the model has ${JSON.stringify(now ?? null)}`);
      if (then) before.set(t.key, { ...then });
      if (now) left.set(t.key, now.inst);
    }
    records.set(c, { touches, before, left });
  };
  /** The model after reverting `c`: the rows it made go, the instances it removed come back, roles it changed go back. */
  const revertModel = (c: StoreAgentChange) => {
    const rec = records.get(c)!;
    for (const t of rec.touches) {
      if (!t.before) model.delete(t.key);
      else if (!t.after) model.set(t.key, { ...rec.before.get(t.key)! });
      else model.set(t.key, { inst: rec.before.get(t.key)!.inst, role: t.before.role !== t.after.role ? t.before.role : model.get(t.key)!.role });
    }
  };
  /** Where `c`'s revert must be refused, by the model alone: rows it left that are not there as it left them, keys it would fill that hold a row. */
  const predict = (c: StoreAgentChange) => {
    const rec = records.get(c)!, missing: string[] = [], occupied: string[] = [];
    for (const t of rec.touches) {
      if (t.after && model.get(t.key)?.inst !== rec.left.get(t.key)) missing.push(t.key);
      if (!t.after && model.has(t.key)) occupied.push(t.key);
    }
    return { missing: missing.sort(), occupied: occupied.sort(), any: missing.length + occupied.length > 0 };
  };
  /** `c`'s check against the model's prediction. */
  const verify = (c: StoreAgentChange, label: string) => {
    const conflicts = checkAgentChangeRevert(s, c), want = predict(c);
    const rec = records.get(c)!;
    if (codes(conflicts) === "change:already_undone") {
      // Every row it records looks as it did before it: by the model, each must be the instance there before it, or none.
      const unlike = rec.touches.filter((t) => (t.before ? model.get(t.key)?.inst !== rec.before.get(t.key)!.inst : model.has(t.key))).map((t) => short(t.key));
      if (unlike.length) fail(`${label} checks as undone already, but the model has other rows than before it on ${unlike.join(", ")}`);
      return;
    }
    const keyOf = new Map(rec.touches.map((t) => [t.rowKey, t.key]));
    const got = (code: string) => conflicts.filter((x) => x.entity === g.entity && x.code === code).map((x) => keyOf.get(x.id)).filter((k): k is string => !!k).sort();
    expectSame(want.missing, got("missing"), `${label}: the rows it reports missing are not the ones the model has gone or replaced (${codes(conflicts)})`);
    expectSame(want.occupied, got("occupied"), `${label}: the keys it reports occupied are not the ones the model has taken (${codes(conflicts)})`);
  };
  const verifyAll = () => {
    for (const x of live) verify(x.change, `c${x.n}`);
    for (const p of pending) verify(p.putBack, `the put-back of c${p.n}`);
  };
  /** Runs an undo or replay that may be refused: a refusal must have written nothing. */
  const guarded = (fn: () => void): UndoConflict[] | null => {
    const was = snapshot(s), refused = attempt(fn);
    if (refused) expectSame(was, snapshot(s), `refused (${codes(refused)}) but wrote`);
    return refused;
  };
  const undo = (x: Applied): StoreAgentChange | null => {
    const was = g.order(), { made: madeRows, removed } = g.idOf(x.change), wasModel = clone(model), want = predict(x.change);
    let putBack: StoreAgentChange | null = null;
    const refused = guarded(() => { putBack = revertAgentChangeWithPutBack(s, x.change).putBack; });
    if (refused) { log.push(`undo c${x.n}: refused ${codes(refused)}`); return null; }
    log.push(`undo c${x.n}`);
    if (want.any) fail(`the undo of c${x.n} went through, but the model has ${JSON.stringify(want)} in its way`);
    noTies();
    const expected = new Set([...was.filter((id) => !madeRows.includes(id)), ...removed]);
    expectSame([...expected].sort(), [...g.order()].sort(), `undo of c${x.n} did not remove exactly what it made and bring back what it removed`);
    revertModel(x.change);
    sameRows(`after undoing c${x.n}`);
    track(putBack!, wasModel, `the put-back of c${x.n}`);
    return putBack;
  };
  /** Replays a put-back (or reverts any recorded change) the model allows, keeping the model in step. */
  const replay = (c: StoreAgentChange, why: string) => {
    if (predict(c).any) fail(`${why}: the model has ${JSON.stringify(predict(c))} in its way`);
    revertAgentChange(s, c);
    revertModel(c);
  };
  play(g.initial());

  for (let step = 0; step < steps; step++) {
    if (r() < 0.5) tick(); // about half the steps share a millisecond with the one before
    const roll = r();
    if (roll < 0.3 || !live.length) {
      const was = clone(model), done = g.agent(r);
      if (done) {
        live.push({ change: done.change, n: made }); log.push(`c${made}: ${done.what}`);
        play(done.events);
        sameRows(`after c${made}`);
        track(done.change, was, `c${made++}`);
        noTies();
        for (const p of pending) p.adds = null;
      }
    } else if (roll < 0.5) {
      const done = g.person(r);
      if (done) {
        log.push(done.what);
        play(done.events);
        sameRows(`after "${done.what}"`);
        for (const p of pending) p.adds = done.added && p.adds ? [...p.adds, done.added] : null;
      }
    } else if (roll < 0.65) {
      // Undo one change; half the time its put-back is replayed at once, which must leave everything as it was.
      const x = live[Math.floor(r() * live.length)]!, was = snapshot(s), before = checks(live), order = g.order(), wasModel = clone(model);
      const putBack = undo(x);
      if (!putBack) continue;
      verifyAll();
      for (const p of pending) p.adds = null;
      if (r() < 0.5) {
        const refused = guarded(() => replay(putBack, `the put-back of c${x.n}, replayed at once`));
        if (refused) fail(`the put-back of c${x.n}, replayed at once, was refused: ${codes(refused)}`);
        log.push(`put back c${x.n} at once`);
        expectSame(was, snapshot(s), `undoing c${x.n} and putting it back at once changed rows, identities or order history`);
        expectSame(before, checks(live), "a change checks differently after an undo put back at once");
        expectSame([...wasModel].sort(), [...model].sort(), `undoing c${x.n} and putting it back at once left other row instances in the model`);
        verifyAll();
      } else {
        live = live.filter((y) => y !== x);
        pending.push({ ...x, putBack, before: order, adds: [] });
      }
    } else if (roll < 0.75) {
      // The undo of a run: its last changes newest first, all or nothing; a person adds rows; the compensation
      // replays the put-backs oldest change first, all or nothing, and must succeed.
      const k = 1 + Math.floor(r() * Math.min(3, live.length)), chain = live.slice(-k).reverse();
      const was = g.order(), before = checks(live), putBacks: StoreAgentChange[] = [], snap = snapshot(s), wasModel = clone(model);
      const refused = guarded(() => s.transaction(() => {
        for (const x of chain) {
          const then = clone(model), putBack = revertAgentChangeWithPutBack(s, x.change).putBack;
          revertModel(x.change);
          track(putBack, then, `the put-back of c${x.n} in a run`);
          putBacks.push(putBack);
        }
      }));
      if (refused) { model = wasModel; log.push(`undo run c${chain.map((x) => x.n)}: refused ${codes(refused)}`); continue; }
      noTies();
      sameRows(`after undoing the run c${chain.map((x) => x.n)}`);
      for (const p of pending) p.adds = null;
      // As many as the group can hold now and once the run is put back (a canvas holds at most PICKS_MAX picks).
      const added = Array.from({ length: Math.min(Math.floor(r() * 3), g.cap - Math.max(was.length, g.order().length)) }, () => { const a = g.addFresh(); play([a.event]); return a.id; });
      log.push(`undo run c${chain.map((x) => x.n)}, person adds ${added.map(short)}`);
      const failed = attempt(() => s.transaction(() => { for (const [i, p] of [...putBacks].reverse().entries()) replay(p, `replaying the run's put-back ${i}`); }));
      if (failed) fail(`replaying the run's put-backs after a person only added rows was refused: ${codes(failed)}`);
      log.push("put the run back");
      noTies();
      sameRows("after putting the run back");
      expectSame([...was, ...added], g.order(), "the rows that were there before the undo are not back in their order with the added rows after them");
      expectSame(before, checks(live), "a change checks differently after its run's undo was put back");
      if (!added.length) expectSame(snap, snapshot(s), "a run's undo put back with nothing in between changed rows, identities or order history");
      verifyAll();
    } else if (pending.length) {
      // A put-back replayed later; sometimes through its own put-back, which is applied at once to check it is exact.
      const p = pending[Math.floor(r() * pending.length)]!, was = snapshot(s), before = checks(live), inverse = r() < 0.4, wasModel = clone(model);
      const want = predict(p.putBack);
      let back: StoreAgentChange | null = null;
      const refused = guarded(() => { if (inverse) back = revertAgentChangeWithPutBack(s, p.putBack).putBack; else revertAgentChange(s, p.putBack); });
      if (refused) {
        log.push(`put back c${p.n}: refused ${codes(refused)}`);
        if (r() < 0.5) pending = pending.filter((y) => y !== p); // the person gives up on it
        continue;
      }
      log.push(`put back c${p.n}${inverse ? " (with its inverse)" : ""}`);
      if (want.any) fail(`putting back c${p.n} went through, but the model has ${JSON.stringify(want)} in its way`);
      revertModel(p.putBack);
      sameRows(`after putting back c${p.n}`);
      if (back) track(back, wasModel, `the inverse of c${p.n}'s put-back`);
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
        expectSame(was, snapshot(s), `putting back c${p.n} and undoing that at once changed rows, identities or order history`);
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
