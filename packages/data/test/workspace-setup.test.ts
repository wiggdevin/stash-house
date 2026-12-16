/**
 * Owner-approved workspace setup (#14 data half): one new board, one registered blank canvas, the exact picks as saves
 * and a TEMP receipt, all in one store transaction. Synthetic in-memory stores only; ids without a user item row stand
 * for read-only library items.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { Store, WorkspaceSetupError, buildUserItem, commitWorkspaceSetup, openIdentityStore } from "../src/index";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

afterEach(() => { vi.restoreAllMocks(); });

const REQUEST = "0123456789abcdef0123456789abcdef";
const DIGEST = "a".repeat(64);
type Phase = "access" | "picks";

function receipts(s: FixtureStore): unknown[] {
  if (!s.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='workspace_setup_receipts'").get()) return [];
  return s.db.prepare("SELECT * FROM temp.workspace_setup_receipts ORDER BY request_id").all();
}
/** Every row a setup could touch, plus the persistent schema. */
function snapshot(s: FixtureStore) {
  return {
    boards: s.db.prepare("SELECT * FROM boards ORDER BY id").all(),
    canvases: s.db.prepare("SELECT * FROM canvases ORDER BY id").all(),
    saves: s.db.prepare("SELECT * FROM saves ORDER BY id").all(),
    items: s.db.prepare("SELECT * FROM items ORDER BY id").all(),
    schema: s.db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
    receipts: receipts(s),
  };
}

/** A source board with a whole save and a part save, plus one user item: six picks in a fixed order. */
function world() {
  const s = fixtureStore();
  const source = s.createBoard({ title: "Source" });
  const [whole] = s.addSaves(source.id, ["lib_alpha"]);
  const [part] = s.addSaves(source.id, ["kit_one"], "palette");
  const mine = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Mine" }))).id;
  const picks = [
    { itemId: "lib_alpha", part: null, sourceSaveId: whole!.id },
    { itemId: "kit_one", part: "palette", sourceSaveId: part!.id },
    { itemId: "lib_beta", part: null },
    { itemId: "kit_one", part: null },
    { itemId: mine, part: null },
    { itemId: "lib_gamma", part: null },
  ];
  const input = {
    requestId: REQUEST, approvalDigest: DIGEST, expires: Date.now() + 10 * 60_000,
    boardTitle: "Moodboard for agent", canvasTitle: "Blank canvas", picks,
  };
  const calls: Phase[] = [];
  const guard = (phase: Phase) => { calls.push(phase); };
  return { s, source, input, calls, guard, sourceSaves: s.listSaves(source.id) };
}

function expectSetupError(fn: () => unknown, status: number): WorkspaceSetupError {
  try { fn(); } catch (e) {
    expect(e, String(e)).toBeInstanceOf(WorkspaceSetupError);
    expect((e as WorkspaceSetupError).status).toBe(status);
    return e as WorkspaceSetupError;
  }
  throw new Error("expected a refusal");
}

describe("commitWorkspaceSetup", () => {
  it("creates exactly one board, one blank canvas, six ordered saves and one receipt", () => {
    const { s, source, input, calls, guard, sourceSaves } = world();
    const before = snapshot(s);
    const result = commitWorkspaceSetup(s, input, guard);
    expect(Object.keys(result).sort()).toEqual(["added", "boardId", "canvasId", "existing", "requestId"]);
    expect(result).toMatchObject({ requestId: REQUEST, added: 6, existing: 0 });
    expect(calls).toEqual(["access", "picks", "access"]);

    const after = snapshot(s);
    expect(after.boards).toHaveLength(before.boards.length + 1);
    const board = s.getBoard(result.boardId)!;
    expect(board).toMatchObject({ title: "Moodboard for agent", parentId: null, isPrivate: false, itemCount: 6 });
    expect(s.listSaves(result.boardId).map((x) => [x.itemId, x.part])).toEqual(input.picks.map((p) => [p.itemId, p.part]));
    expect(after.canvases).toHaveLength(1);
    expect(s.listCanvases()).toEqual([{ id: result.canvasId, title: "Blank canvas" }]);
    expect(result.canvasId).toMatch(/^[0-9a-f-]{36}$/);
    expect(after.receipts).toHaveLength(1);
    // Originals and the persistent schema are untouched.
    expect(s.listSaves(source.id)).toEqual(sourceSaves);
    expect(after.items).toEqual(before.items);
    expect(after.schema).toEqual(before.schema);
    expect(s.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%setup%'").all()).toEqual([]);
  });

  it("replays a lost response with the identical result and zero writes", () => {
    const { s, input, calls, guard } = world();
    const first = commitWorkspaceSetup(s, input, guard);
    const written = snapshot(s);
    calls.length = 0;
    const changes = () => s.db.prepare("SELECT total_changes() AS n").get()!.n;
    const writes = changes();
    const again = commitWorkspaceSetup(s, structuredClone(input), guard);
    expect(again).toEqual(first);
    expect(snapshot(s)).toEqual(written);
    expect(calls).toEqual(["access", "access"]);
    expect(commitWorkspaceSetup(s, input, guard)).toEqual(first);
    expect(snapshot(s)).toEqual(written);
    expect(changes()).toBe(writes);
  });

  it.each(["first write", "replay"])("checks expiry after the final access guard on %s", mode => {
    const { s, input, guard } = world();
    if (mode === "replay") commitWorkspaceSetup(s, input, guard);
    const before = snapshot(s);
    let accessCalls = 0;
    const expire = (phase: Phase) => {
      if (phase === "access" && ++accessCalls === 2) vi.spyOn(Date, "now").mockReturnValue(input.expires);
    };
    expectSetupError(() => commitWorkspaceSetup(s, input, expire), 410);
    expect(accessCalls).toBe(2);
    expect(snapshot(s)).toEqual(before);
  });

  it("refuses a skipped receipt and leaves the request safe to retry once", () => {
    const { s, input, guard } = world();
    s.prepareSetupReceipts(Date.now());
    const before = snapshot(s);
    s.db.exec("CREATE TEMP TRIGGER skip_receipt BEFORE INSERT ON temp.workspace_setup_receipts BEGIN SELECT RAISE(IGNORE); END");
    expectSetupError(() => commitWorkspaceSetup(s, input, guard), 409);
    expect(snapshot(s)).toEqual(before);
    s.db.exec("DROP TRIGGER temp.skip_receipt");
    const result = commitWorkspaceSetup(s, input, guard);
    expect(commitWorkspaceSetup(s, input, guard)).toEqual(result);
    expect(snapshot(s).boards).toHaveLength(before.boards.length + 1);
    expect(receipts(s)).toHaveLength(1);
  });

  it.each(["skipped", "misordered", "changed part"])("verifies the stored picks on the first write (%s)", issue => {
    const { s, input, guard } = world();
    const before = snapshot(s);
    const action = issue === "skipped" ? "SELECT RAISE(IGNORE)" :
      issue === "misordered" ? "UPDATE saves SET ord='0' WHERE id=NEW.id" :
      "UPDATE saves SET part='other' WHERE id=NEW.id";
    const when = issue === "skipped" ? "BEFORE" : "AFTER";
    s.db.exec(`CREATE TEMP TRIGGER alter_selection ${when} INSERT ON main.saves WHEN NEW.item_id='lib_beta' BEGIN ${action}; END`);
    expectSetupError(() => commitWorkspaceSetup(s, input, guard), 409);
    expect(snapshot(s)).toEqual(before);
  });

  it("leaves nothing behind when a save fails mid-way, then succeeds once with the same request", () => {
    const { s, input, guard } = world();
    const before = snapshot(s);
    s.db.exec("CREATE TEMP TRIGGER inject_mid_save BEFORE INSERT ON main.saves WHEN NEW.item_id='lib_beta' BEGIN SELECT RAISE(ABORT,'injected mid-save failure'); END");
    expect(() => commitWorkspaceSetup(s, input, guard)).toThrow("injected mid-save failure");
    expect(snapshot(s)).toEqual(before);
    s.db.exec("DROP TRIGGER temp.inject_mid_save");
    const result = commitWorkspaceSetup(s, input, guard);
    expect(result).toMatchObject({ added: 6, existing: 0 });
    expect(snapshot(s).boards).toHaveLength(before.boards.length + 1);
    expect(commitWorkspaceSetup(s, input, guard)).toEqual(result);
  });

  it("rolls back when access is revoked just before commit, and passes the guard's error through", () => {
    const { s, input } = world();
    const before = snapshot(s);
    const revoked = new Error("revoked");
    let accessCalls = 0;
    const guard = (phase: Phase) => { if (phase === "access" && ++accessCalls === 2) throw revoked; };
    expect(() => commitWorkspaceSetup(s, input, guard)).toThrow(revoked);
    expect(snapshot(s)).toEqual(before);
  });

  it("rolls back when the picks check refuses", () => {
    const { s, input } = world();
    const before = snapshot(s);
    const stale = new Error("stale source");
    expect(() => commitWorkspaceSetup(s, input, (phase) => { if (phase === "picks") throw stale; })).toThrow(stale);
    expect(snapshot(s)).toEqual(before);
  });

  it("rolls back with 410 when the approval expires during the write", () => {
    const { s, input } = world();
    const before = snapshot(s);
    const guard = (phase: Phase) => { if (phase === "picks") vi.spyOn(Date, "now").mockReturnValue(input.expires); };
    expectSetupError(() => commitWorkspaceSetup(s, input, guard), 410);
    expect(snapshot(s)).toEqual(before);
  });

  it("answers 410 for an expired request and an expired replay, then prunes the expired receipt", () => {
    const { s, input, guard, calls } = world();
    expectSetupError(() => commitWorkspaceSetup(s, { ...input, expires: Date.now() - 1 }, guard), 410);
    expect(calls).toEqual([]);
    commitWorkspaceSetup(s, input, guard);
    const written = snapshot(s);
    const later = input.expires + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    calls.length = 0;
    expectSetupError(() => commitWorkspaceSetup(s, input, guard), 410);
    expect(calls).toEqual([]);
    expect(snapshot(s)).toEqual(written);
    // The next live setup drops the expired receipt: at most the live ones stay.
    const next = { ...input, requestId: "f".repeat(32), expires: later + 60_000 };
    commitWorkspaceSetup(s, next, guard);
    expect(receipts(s)).toEqual([expect.objectContaining({ request_id: next.requestId })]);
  });

  it("refuses a reused request id with changed inputs (409) and writes nothing", () => {
    const { s, input, guard } = world();
    commitWorkspaceSetup(s, input, guard);
    const written = snapshot(s);
    const changed = [
      { ...input, boardTitle: "Other" },
      { ...input, canvasTitle: "Other" },
      { ...input, approvalDigest: "b".repeat(64) },
      { ...input, expires: input.expires - 1 },
      { ...input, picks: [...input.picks].reverse() },
      { ...input, picks: input.picks.slice(1) },
      { ...input, picks: input.picks.map((p, i) => (i === 2 ? { ...p, sourceSaveId: "s_other" } : p)) },
    ];
    for (const c of changed) expectSetupError(() => commitWorkspaceSetup(s, c, guard), 409);
    expect(snapshot(s)).toEqual(written);
  });

  it("never recreates a result that was removed after it was created", () => {
    const { s, input, guard } = world();
    const first = commitWorkspaceSetup(s, input, guard);
    s.deleteBoard(first.boardId);
    const gone = snapshot(s);
    expectSetupError(() => commitWorkspaceSetup(s, input, guard), 409);
    expect(snapshot(s)).toEqual(gone);

    const other = world();
    const made = commitWorkspaceSetup(other.s, other.input, other.guard);
    other.s.db.prepare("UPDATE canvases SET deleted_at='2026-12-12T00:00:00.000Z' WHERE id=?").run(made.canvasId);
    const deleted = snapshot(other.s);
    expectSetupError(() => commitWorkspaceSetup(other.s, other.input, other.guard), 409);
    expect(snapshot(other.s)).toEqual(deleted);
  });

  it("refuses malformed input with 400 before any guard call or write", () => {
    const { s, input, guard, calls } = world();
    const before = snapshot(s);
    const bad: unknown[] = [
      { ...input, requestId: REQUEST.toUpperCase() },
      { ...input, requestId: REQUEST.slice(1) },
      { ...input, approvalDigest: "A".repeat(64) },
      { ...input, approvalDigest: "a".repeat(63) },
      { ...input, boardTitle: "   " },
      { ...input, canvasTitle: "" },
      { ...input, canvasTitle: "x".repeat(201) },
      { ...input, picks: [] },
      { ...input, picks: Array.from({ length: 501 }, (_, i) => ({ itemId: `lib_${i}`, part: null })) },
      { ...input, picks: [...input.picks, { itemId: "kit_one", part: "palette" }] },
      { ...input, picks: [{ itemId: "lib_alpha", part: "" }] },
      { ...input, picks: [{ itemId: "lib_alpha" }] },
      { ...input, picks: [{ itemId: "lib_alpha", part: null, extra: 1 }] },
      { ...input, boardId: "b_chosen" },
      { ...input, expires: 1.5 },
      { ...input, expires: Date.now() + 16 * 60_000 },
    ];
    for (const b of bad) expectSetupError(() => commitWorkspaceSetup(s, b as typeof input, guard), 400);
    expect(calls).toEqual([]);
    expect(snapshot(s)).toEqual(before);
  });

  it("refuses a workspace member who is not the owner (403) with no writes", () => {
    const { s, input, guard, calls } = world();
    const member = fixtureMember(s, "member_1");
    const before = snapshot(s);
    expectSetupError(() => commitWorkspaceSetup(member, input, guard), 403);
    expect(calls).toEqual([]);
    expect(snapshot(s)).toEqual(before);
  });

  it("keeps receipts out of the database file and forgets them when the connection closes", () => {
    const media = process.env.STASH_STORE_MEDIA;
    const dir = mkdtempSync(join(tmpdir(), "stash-setup-"));
    try {
      const path = join(dir, "stash.db");
      const s = fixtureStore(path);
      const { input, guard } = world();
      const first = commitWorkspaceSetup(s, input, guard);
      expect(receipts(s)).toHaveLength(1);
      const scope = s.scope;
      s.close();
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        expect(reader.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%setup%'").all()).toEqual([]);
        expect(reader.prepare("SELECT id FROM boards WHERE id=?").get(first.boardId)).toBeTruthy();
      } finally { reader.close(); }
      const db = openIdentityStore(path).db;
      const reopened = Object.assign(new Store(scope, db), { db });
      try {
        expect(receipts(reopened)).toEqual([]);
        // A restart ends every approval: the new connection holds no receipts.
        expect(reopened.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='workspace_setup_receipts'").get()).toBeUndefined();
      } finally { db.close(); }
    } finally {
      if (media === undefined) delete process.env.STASH_STORE_MEDIA; else process.env.STASH_STORE_MEDIA = media;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back a save ID collision instead of counting a missing pick as already saved", () => {
    const { s, input, guard } = world();
    const before = snapshot(s);
    vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
    expect(() => commitWorkspaceSetup(s, input, guard)).toThrow();
    expect(snapshot(s)).toEqual(before);
  });
});
