import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { Store, WorkspaceSetupError, buildUserItem, commitWorkspaceSetup, openIdentityStore } from "../src/index";
import { expectStatus, fixtureMember, fixtureStore, tempDirs, type FixtureStore } from "./fixture-store";

const temps = tempDirs(), REQUEST = "0123456789abcdef0123456789abcdef", DIGEST = "a".repeat(64);
type Phase = "access" | "picks";
afterEach(() => { vi.restoreAllMocks(); temps.clean(); });

const receipts = (s: FixtureStore) =>
  s.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='workspace_setup_receipts'").get() ? s.db.prepare("SELECT * FROM temp.workspace_setup_receipts ORDER BY request_id").all() : [];
const snapshot = (s: FixtureStore) => ({
  boards: s.db.prepare("SELECT * FROM boards ORDER BY id").all(), canvases: s.db.prepare("SELECT * FROM canvases ORDER BY id").all(),
  saves: s.db.prepare("SELECT * FROM saves ORDER BY id").all(), items: s.db.prepare("SELECT * FROM items ORDER BY id").all(),
  schema: s.db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(), receipts: receipts(s),
});
const expectSetupErr = (fn: () => unknown, status: number) => expectStatus<WorkspaceSetupError>(fn, status, (e) => e instanceof WorkspaceSetupError);

function world() {
  const s = fixtureStore(), source = s.createBoard({ title: "Source" });
  const [whole] = s.addSaves(source.id, ["lib_alpha"]), [part] = s.addSaves(source.id, ["kit_one"], "palette");
  const mine = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Mine" }))).id;
  const picks = [
    { itemId: "lib_alpha", part: null, sourceSaveId: whole!.id }, { itemId: "kit_one", part: "palette", sourceSaveId: part!.id },
    { itemId: "lib_beta", part: null }, { itemId: "kit_one", part: null }, { itemId: mine, part: null }, { itemId: "lib_gamma", part: null },
  ];
  const input = { requestId: REQUEST, approvalDigest: DIGEST, expires: Date.now() + 10 * 60_000, boardTitle: "Moodboard for agent", canvasTitle: "Blank canvas", picks };
  const calls: Phase[] = [];
  return { s, source, input, calls, guard: (p: Phase) => { calls.push(p); }, sourceSaves: s.listSaves(source.id) };
}

describe("commitWorkspaceSetup", () => {
  it("creates one board, one blank canvas, ordered saves and temp receipt, then replays with zero writes", () => {
    const { s, source, input, calls, guard, sourceSaves } = world(), before = snapshot(s), result = commitWorkspaceSetup(s, input, guard);
    expect([Object.keys(result).sort(), calls, /^[0-9a-f-]{36}$/.test(result.canvasId)]).toEqual([["added", "boardId", "canvasId", "existing", "requestId"], ["access", "picks", "access"], true]);
    expect(result).toMatchObject({ requestId: REQUEST, added: 6, existing: 0 });
    const after = snapshot(s);
    expect([after.boards.length, after.canvases.length, after.receipts.length, s.listSaves(result.boardId).map((x) => [x.itemId, x.part]), s.listCanvases(), s.listSaves(source.id), after.items, after.schema, s.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%setup%'").all()])
      .toEqual([before.boards.length + 1, 1, 1, input.picks.map((p) => [p.itemId, p.part]), [{ id: result.canvasId, title: "Blank canvas" }], sourceSaves, before.items, before.schema, []]);
    expect(s.getBoard(result.boardId)).toMatchObject({ title: "Moodboard for agent", parentId: null, isPrivate: false, itemCount: 6 });

    calls.length = 0; const writes = s.db.prepare("SELECT total_changes() AS n").get()!.n;
    expect([commitWorkspaceSetup(s, structuredClone(input), guard), snapshot(s), calls, s.db.prepare("SELECT total_changes() AS n").get()!.n]).toEqual([result, after, ["access", "access"], writes]);
  });

  it.each(["first write", "replay"])("checks expiry after the final access guard on %s", (mode) => {
    const { s, input, guard } = world();
    if (mode === "replay") commitWorkspaceSetup(s, input, guard);
    const before = snapshot(s); let n = 0;
    expectSetupErr(() => commitWorkspaceSetup(s, input, (p) => { if (p === "access" && ++n === 2) vi.spyOn(Date, "now").mockReturnValue(input.expires); }), 410);
    expect([n, snapshot(s)]).toEqual([2, before]);
  });

  it.each([["skipped", "BEFORE", "SELECT RAISE(IGNORE)"], ["misordered", "AFTER", "UPDATE saves SET ord='0' WHERE id=NEW.id"], ["changed part", "AFTER", "UPDATE saves SET part='other' WHERE id=NEW.id"]])(
    "verifies stored picks on first write (%s)", (_label, when, action) => {
      const { s, input, guard } = world(), before = snapshot(s);
      s.db.exec(`CREATE TEMP TRIGGER alter_sel ${when} INSERT ON main.saves WHEN NEW.item_id='lib_beta' BEGIN ${action}; END`);
      expectSetupErr(() => commitWorkspaceSetup(s, input, guard), 409);
      expect(snapshot(s)).toEqual(before);
    },
  );

  it("rolls back skipped receipt, mid-save failure, guard errors, expiry during write, and save ID collision", () => {
    const w1 = world(); w1.s.prepareSetupReceipts(Date.now()); const b1 = snapshot(w1.s);
    w1.s.db.exec("CREATE TEMP TRIGGER skip_r BEFORE INSERT ON temp.workspace_setup_receipts BEGIN SELECT RAISE(IGNORE); END");
    expectSetupErr(() => commitWorkspaceSetup(w1.s, w1.input, w1.guard), 409);
    expect(snapshot(w1.s)).toEqual(b1);
    w1.s.db.exec("DROP TRIGGER temp.skip_r");
    const r1 = commitWorkspaceSetup(w1.s, w1.input, w1.guard);
    expect(commitWorkspaceSetup(w1.s, w1.input, w1.guard)).toEqual(r1);

    const w2 = world(), b2 = snapshot(w2.s);
    w2.s.db.exec("CREATE TEMP TRIGGER mid BEFORE INSERT ON main.saves WHEN NEW.item_id='lib_beta' BEGIN SELECT RAISE(ABORT,'injected mid-save'); END");
    expect(() => commitWorkspaceSetup(w2.s, w2.input, w2.guard)).toThrow("injected mid-save");
    expect(snapshot(w2.s)).toEqual(b2);
    w2.s.db.exec("DROP TRIGGER temp.mid");
    expect(commitWorkspaceSetup(w2.s, w2.input, w2.guard)).toMatchObject({ added: 6, existing: 0 });

    const w3 = world(), b3 = snapshot(w3.s); let ac = 0;
    expect(() => commitWorkspaceSetup(w3.s, w3.input, (p) => { if (p === "access" && ++ac === 2) throw new Error("revoked"); })).toThrow("revoked");
    expect(() => commitWorkspaceSetup(w3.s, w3.input, (p) => { if (p === "picks") throw new Error("stale"); })).toThrow("stale");
    expectSetupErr(() => commitWorkspaceSetup(w3.s, w3.input, (p) => { if (p === "picks") vi.spyOn(Date, "now").mockReturnValue(w3.input.expires); }), 410);
    vi.restoreAllMocks(); vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
    expect(() => commitWorkspaceSetup(w3.s, w3.input, w3.guard)).toThrow();
    expect(snapshot(w3.s)).toEqual(b3);
  });

  it("enforces expiry/pruning, changed-input 409, removed board/canvas 409, malformed 400, non-owner 403, and temp-only persistence", () => {
    const { s, input, guard, calls } = world(), before = snapshot(s);
    expectSetupErr(() => commitWorkspaceSetup(s, { ...input, expires: Date.now() - 1 }, guard), 410);
    expectSetupErr(() => commitWorkspaceSetup(fixtureMember(s, "member_1"), input, guard), 403);
    for (const b of [
      { ...input, requestId: REQUEST.toUpperCase() }, { ...input, requestId: REQUEST.slice(1) }, { ...input, approvalDigest: "A".repeat(64) },
      { ...input, approvalDigest: "a".repeat(63) }, { ...input, boardTitle: "   " }, { ...input, canvasTitle: "" }, { ...input, canvasTitle: "x".repeat(201) },
      { ...input, picks: [] }, { ...input, picks: Array.from({ length: 501 }, (_, i) => ({ itemId: `lib_${i}`, part: null })) },
      { ...input, picks: [...input.picks, { itemId: "kit_one", part: "palette" }] }, { ...input, picks: [{ itemId: "lib_alpha", part: "" }] },
      { ...input, picks: [{ itemId: "lib_alpha" }] }, { ...input, picks: [{ itemId: "lib_alpha", part: null, extra: 1 }] },
      { ...input, boardId: "b_chosen" }, { ...input, expires: 1.5 }, { ...input, expires: Date.now() + 16 * 60_000 },
    ]) expectSetupErr(() => commitWorkspaceSetup(s, b as typeof input, guard), 400);
    expect([calls, snapshot(s)]).toEqual([[], before]);

    commitWorkspaceSetup(s, input, guard); const written = snapshot(s);
    for (const c of [
      { ...input, boardTitle: "Other" }, { ...input, canvasTitle: "Other" }, { ...input, approvalDigest: "b".repeat(64) }, { ...input, expires: input.expires - 1 },
      { ...input, picks: [...input.picks].reverse() }, { ...input, picks: input.picks.slice(1) },
      { ...input, picks: input.picks.map((p, i) => (i === 2 ? { ...p, sourceSaveId: "s_other" } : p)) },
    ]) expectSetupErr(() => commitWorkspaceSetup(s, c, guard), 409);
    expect(snapshot(s)).toEqual(written);

    const later = input.expires + 1; vi.spyOn(Date, "now").mockReturnValue(later); calls.length = 0;
    expectSetupErr(() => commitWorkspaceSetup(s, input, guard), 410);
    const next = { ...input, requestId: "f".repeat(32), expires: later + 60_000 };
    commitWorkspaceSetup(s, next, guard);
    expect([calls, receipts(s)]).toEqual([["access", "picks", "access"], [expect.objectContaining({ request_id: next.requestId })]]);
    vi.restoreAllMocks();

    const wB = world(); wB.s.deleteBoard(commitWorkspaceSetup(wB.s, wB.input, wB.guard).boardId);
    expectSetupErr(() => commitWorkspaceSetup(wB.s, wB.input, wB.guard), 409);
    const wC = world(), rC = commitWorkspaceSetup(wC.s, wC.input, wC.guard);
    wC.s.db.prepare("UPDATE canvases SET deleted_at='2026-12-12T00:00:00.000Z' WHERE id=?").run(rC.canvasId);
    expectSetupErr(() => commitWorkspaceSetup(wC.s, wC.input, wC.guard), 409);

    const media = process.env.STASH_STORE_MEDIA, path = join(temps.make("stash-setup-"), "stash.db");
    try {
      const fs = fixtureStore(path), r = commitWorkspaceSetup(fs, world().input, guard), scope = fs.scope;
      expect(receipts(fs)).toHaveLength(1); fs.close();
      const reader = new DatabaseSync(path, { readOnly: true });
      try { expect([reader.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%setup%'").all(), !!reader.prepare("SELECT id FROM boards WHERE id=?").get(r.boardId)]).toEqual([[], true]); } finally { reader.close(); }
      const db = openIdentityStore(path).db;
      try { expect(receipts(Object.assign(new Store(scope, db), { db }))).toEqual([]); } finally { db.close(); }
    } finally { if (media === undefined) delete process.env.STASH_STORE_MEDIA; else process.env.STASH_STORE_MEDIA = media; }
  });
});
