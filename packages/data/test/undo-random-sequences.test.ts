import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, type StoreAgentChange, type UndoConflict } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, addSavesWithChange, buildUserItem, checkAgentChangeRevert, moveSaveWithChange, removeSavesWithChange, revertAgentChange,
  revertAgentChangeWithPutBack, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Randomized sequences of agent changes, undos (each keeping its put-back), a person's edits and put-backs replayed
 * later, on a canvas's picks and on a board's saves (Devin's review of d41f8f1). Each run is seeded, so a failure
 * names its seed and the steps that led to it. After every step:
 * - no two picks share an `ord`, and no two saves share an order key;
 * - a refused undo or put-back wrote nothing (rows and order history);
 * - an undo removed exactly the rows its change made and brought back exactly the ones it removed;
 * - an undo whose put-back is replayed at once leaves rows and order history exactly as they were, and every change
 *   checks as it did;
 * - undoing the last changes of a run, a person adding rows, then replaying the put-backs oldest change first
 *   always succeeds: the rows that were there keep their order, the added rows stay in theirs, and every change
 *   checks as it did before the undo;
 * - a put-back replayed later, with nothing but added rows in between, leaves its change undoable again, and every
 *   change made after the put-back on other rows that checked clean still does; the inverse of a put-back replay,
 *   applied at once, leaves everything as it was.
 */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
/** mulberry32: a small seeded generator, so every run can be replayed from its seed. */
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const snapshot = (s: FixtureStore) => JSON.stringify({
  saves: s.db.prepare("SELECT id, board_id, item_id, ord, saved_at FROM saves ORDER BY id").all(),
  picks: s.db.prepare("SELECT canvas_id, item_id, part, role, ord, created_at FROM canvas_picks ORDER BY canvas_id, item_id, part").all(),
  moves: s.db.prepare("SELECT entity, row_key, seq, from_key, to_key FROM agent_undo_key_moves ORDER BY entity, row_key, seq").all(),
  arrivals: s.db.prepare("SELECT entity, row_key, after_seq FROM agent_row_arrivals ORDER BY entity, row_key").all(),
});
const codes = (cs: readonly UndoConflict[]) => cs.map((c) => `${c.entity}:${c.code}`).sort().join(",");
const attempt = (fn: () => void): UndoConflict[] | null => {
  try { fn(); return null; } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
};

/** One ordered group of rows (a canvas's picks or a board's saves), as the sequences see it. */
interface Group {
  /** Row ids in listed order (a pick's item id, a save's id). */
  order(): string[];
  /** Each row's position (a pick's `ord`, a save's key). */
  positions(): string[];
  /** The row id a change's row diff names. */
  idOf(change: StoreAgentChange): { made: string[]; removed: string[] };
  agent(r: () => number): { change: StoreAgentChange; what: string } | null;
  person(r: () => number): string | null;
  /** A person adds a row the run has never used. */
  addFresh(): string;
}

function canvasGroup(s: FixtureStore): Group {
  s.registerCanvas("cv1", "Canvas");
  const picks = new PickStore(s), pool: string[] = [];
  const fresh = () => { const id = userItem(s, `P${pool.length}`); pool.push(id); return id; };
  for (let i = 0; i < 6; i++) fresh();
  for (const id of pool.slice(0, 3)) picks.add("cv1", { itemId: id });
  const order = () => picks.list("cv1").map((p) => p.itemId), off = () => pool.filter((id) => !order().includes(id));
  const any = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const shuffled = (r: () => number, xs: readonly string[]) => [...xs].map((x) => [r(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
  return {
    order, positions: () => picks.list("cv1").map((p) => String(p.ord)),
    idOf: (c) => ({ made: c.rows.picks.filter((d) => !d.before).map((d) => d.after!.itemId), removed: c.rows.picks.filter((d) => !d.after).map((d) => d.before!.itemId) }),
    agent(r) {
      const on = order(), free = off(), roll = r();
      if (free.length && (roll < 0.3 || !on.length)) { const id = any(r, free); return { change: updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: id }); }).change, what: `agent adds ${id.slice(-4)}` }; }
      if (on.length && roll < 0.55) {
        const gone = shuffled(r, on).slice(0, 1 + Math.floor(r() * Math.min(2, on.length)));
        return { change: updatePicksWithChange(s, "cv1", (w) => { for (const id of gone) w.remove(id); }).change, what: `agent removes ${gone.map((id) => id.slice(-4))}` };
      }
      if (on.length >= 2 && roll < 0.85) {
        const next = shuffled(r, on);
        return { change: updatePicksWithChange(s, "cv1", (w) => w.reorder(next.map((itemId) => ({ itemId })))).change, what: `agent reorders to ${next.map((id) => id.slice(-4))}` };
      }
      if (!on.length || !free.length) return null;
      const out = any(r, on), into = any(r, free);
      return { change: updatePicksWithChange(s, "cv1", (w) => { w.remove(out); w.add({ itemId: into }); }).change, what: `agent swaps ${out.slice(-4)} for ${into.slice(-4)}` };
    },
    person(r) {
      const on = order(), free = off(), roll = r();
      if (roll < 0.4 && free.length) { const id = any(r, free); picks.add("cv1", { itemId: id }); return `person adds ${id.slice(-4)}`; }
      if (roll < 0.7 && on.length) { const id = any(r, on); picks.remove("cv1", id); return `person removes ${id.slice(-4)}`; }
      if (on.length >= 2) { const next = shuffled(r, on); picks.reorder("cv1", next.map((itemId) => ({ itemId }))); return `person reorders to ${next.map((id) => id.slice(-4))}`; }
      return null;
    },
    addFresh() { const id = fresh(); picks.add("cv1", { itemId: id }); return id; },
  };
}

function boardGroup(s: FixtureStore): Group {
  const board = s.createBoard({ title: "Board" }).id, pool: string[] = [];
  const fresh = () => { const id = userItem(s, `S${pool.length}`); pool.push(id); return id; };
  for (let i = 0; i < 6; i++) fresh();
  s.addSaves(board, pool.slice(0, 3));
  const rows = () => s.db.prepare("SELECT id, item_id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(board).map((r) => ({ id: String(r.id), itemId: String(r.item_id), ord: String(r.ord) }));
  const order = () => rows().map((r) => r.id), off = () => pool.filter((id) => !rows().some((r) => r.itemId === id));
  const any = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  /** A random place for `id` among the other saves: its neighbours. */
  const place = (r: () => number, id: string): [string | null, string | null] | null => {
    const rest = order().filter((x) => x !== id);
    if (!rest.length) return null;
    const at = Math.floor(r() * (rest.length + 1));
    return [rest[at - 1] ?? null, rest[at] ?? null];
  };
  return {
    order, positions: () => rows().map((r) => r.ord),
    idOf: (c) => ({ made: c.rows.saves.filter((d) => !d.before).map((d) => d.after!.id), removed: c.rows.saves.filter((d) => !d.after).map((d) => d.before!.id) }),
    agent(r) {
      const on = order(), free = off(), roll = r();
      if (free.length && (roll < 0.35 || !on.length)) { const item = any(r, free); return { change: addSavesWithChange(s, board, [item]).change, what: `agent saves ${item.slice(-4)}` }; }
      if (on.length && roll < 0.6) { const id = any(r, on); return { change: removeSavesWithChange(s, [id]).change, what: `agent removes ${id.slice(-4)}` }; }
      if (on.length >= 2) {
        const id = any(r, on), where = place(r, id)!;
        return { change: moveSaveWithChange(s, id, where[0], where[1]).change, what: `agent moves ${id.slice(-4)} between ${where.map((x) => x?.slice(-4))}` };
      }
      return null;
    },
    person(r) {
      const on = order(), free = off(), roll = r();
      if (roll < 0.4 && free.length) { const item = any(r, free); s.addSaves(board, [item]); return `person saves ${item.slice(-4)}`; }
      if (roll < 0.7 && on.length) { const id = any(r, on); s.removeSaves([id]); return `person removes ${id.slice(-4)}`; }
      if (on.length >= 2) { const id = any(r, on), where = place(r, id)!; s.moveSave(id, where[0], where[1]); return `person moves ${id.slice(-4)} between ${where.map((x) => x?.slice(-4))}`; }
      return null;
    },
    addFresh() { const item = fresh(); return s.addSaves(board, [item])[0]!.id; },
  };
}

interface Applied { change: StoreAgentChange; n: number }
interface Pending extends Applied { putBack: StoreAgentChange; quiet: boolean }

function run(kind: "picks" | "saves", seed: number, steps: number): void {
  const r = generator(seed);
  vi.useFakeTimers({ toFake: ["Date"] });
  let clock = Date.UTC(2026, 11, 20, 12);
  vi.setSystemTime(clock);
  const s = fixtureStore(), g = kind === "picks" ? canvasGroup(s) : boardGroup(s);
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
  /** Runs an undo or replay that may be refused: a refusal must have written nothing. */
  const guarded = (fn: () => void): UndoConflict[] | null => {
    const was = snapshot(s), refused = attempt(fn);
    if (refused) expectSame(was, snapshot(s), `refused (${codes(refused)}) but wrote`);
    return refused;
  };
  const undo = (x: Applied): StoreAgentChange | null => {
    const was = g.order(), { made: madeRows, removed } = g.idOf(x.change);
    let putBack: StoreAgentChange | null = null;
    const refused = guarded(() => { putBack = revertAgentChangeWithPutBack(s, x.change).putBack; });
    if (refused) { log.push(`undo c${x.n}: refused ${codes(refused)}`); return null; }
    log.push(`undo c${x.n}`);
    noTies();
    const expected = new Set([...was.filter((id) => !madeRows.includes(id)), ...removed]);
    expectSame([...expected].sort(), [...g.order()].sort(), `undo of c${x.n} did not remove exactly what it made and bring back what it removed`);
    return putBack;
  };

  for (let step = 0; step < steps; step++) {
    if (r() < 0.5) vi.setSystemTime(++clock); // about half the steps share a millisecond with the one before
    const roll = r();
    if (roll < 0.3 || !live.length) {
      const done = g.agent(r);
      if (done) { live.push({ change: done.change, n: made }); log.push(`c${made++}: ${done.what}`); for (const p of pending) p.quiet = false; }
    } else if (roll < 0.5) {
      const what = g.person(r);
      if (what) { log.push(what); for (const p of pending) p.quiet = false; }
    } else if (roll < 0.65) {
      // Undo one change; half the time its put-back is replayed at once, which must leave everything as it was.
      const x = live[Math.floor(r() * live.length)]!, was = snapshot(s), before = checks(live);
      const putBack = undo(x);
      if (!putBack) continue;
      for (const p of pending) p.quiet = false;
      if (r() < 0.5) {
        const refused = guarded(() => revertAgentChange(s, putBack!));
        if (refused) fail(`the put-back of c${x.n}, replayed at once, was refused: ${codes(refused)}`);
        log.push(`put back c${x.n} at once`);
        expectSame(was, snapshot(s), `undoing c${x.n} and putting it back at once changed rows or order history`);
        expectSame(before, checks(live), "a change checks differently after an undo put back at once");
      } else {
        live = live.filter((y) => y !== x);
        pending.push({ ...x, putBack, quiet: true });
      }
    } else if (roll < 0.75) {
      // The undo of a run: its last changes newest first, all or nothing; a person adds rows; the compensation
      // replays the put-backs oldest change first, all or nothing, and must succeed.
      const k = 1 + Math.floor(r() * Math.min(3, live.length)), chain = live.slice(-k).reverse();
      const was = g.order(), before = checks(live), putBacks: StoreAgentChange[] = [], snap = snapshot(s);
      const refused = guarded(() => s.transaction(() => { for (const x of chain) putBacks.push(revertAgentChangeWithPutBack(s, x.change).putBack); }));
      if (refused) { log.push(`undo run c${chain.map((x) => x.n)}: refused ${codes(refused)}`); continue; }
      noTies();
      for (const p of pending) p.quiet = false;
      const added = Array.from({ length: Math.floor(r() * 3) }, () => g.addFresh());
      log.push(`undo run c${chain.map((x) => x.n)}, person adds ${added.map(short)}`);
      const failed = attempt(() => s.transaction(() => { for (const p of [...putBacks].reverse()) revertAgentChange(s, p); }));
      if (failed) fail(`replaying the run's put-backs after a person only added rows was refused: ${codes(failed)}`);
      log.push("put the run back");
      noTies();
      const now = g.order();
      expectSame(was, now.filter((id) => was.includes(id)), "the rows that were there before the undo are in another order");
      expectSame(added, now.filter((id) => added.includes(id)), "the rows the person added are in another order");
      expectSame(before, checks(live), "a change checks differently after its run's undo was put back");
      if (!added.length) expectSame(snap, snapshot(s), "a run's undo put back with nothing in between changed rows or order history");
    } else if (pending.length) {
      // A put-back replayed later; sometimes through its own put-back, which is applied at once to check it is exact.
      const p = pending[Math.floor(r() * pending.length)]!, was = snapshot(s), before = checks(live), inverse = r() < 0.4;
      let back: StoreAgentChange | null = null;
      const refused = guarded(() => { if (inverse) back = revertAgentChangeWithPutBack(s, p.putBack).putBack; else revertAgentChange(s, p.putBack); });
      if (refused) {
        log.push(`put back c${p.n}: refused ${codes(refused)}`);
        if (r() < 0.5) pending = pending.filter((y) => y !== p); // the person gives up on it
        continue;
      }
      log.push(`put back c${p.n}${inverse ? " (with its inverse)" : ""}`);
      noTies();
      if (p.quiet) expectSame("", codes(checkAgentChangeRevert(s, p.change)), `c${p.n}, put back with only added rows since its undo, cannot be undone again`);
      const after = checks(live), mine = rowKeys(p.putBack);
      for (const x of live) {
        if (x.change.seq! > p.putBack.seq! && before[x.n] === "" && ![...rowKeys(x.change)].some((k) => mine.has(k)) && after[x.n] !== "")
          fail(`c${x.n}, made after c${p.n}'s undo on other rows, checked clean before c${p.n} was put back and does not now: ${after[x.n]}`);
      }
      if (back && r() < 0.5) {
        const again = guarded(() => revertAgentChange(s, back!));
        if (again) fail(`the inverse of c${p.n}'s put-back, applied at once, was refused: ${codes(again)}`);
        log.push(`undid putting back c${p.n}`);
        expectSame(was, snapshot(s), `putting back c${p.n} and undoing that at once changed rows or order history`);
        continue;
      }
      pending = pending.filter((y) => y !== p);
      live.push(p);
      live.sort((a, b) => a.n - b.n);
    }
  }
}

afterEach(() => { vi.useRealTimers(); });

describe("randomized undo sequences", () => {
  for (const kind of ["picks", "saves"] as const) {
    it(`${kind}: change, undo, a person's edits and put-backs keep rows, positions and undo history (200 seeds)`, () => {
      for (let seed = 1; seed <= 200; seed++) run(kind, seed, 40);
      expect(true).toBe(true);
    }, 300_000);
  }
});
