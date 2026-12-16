// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * POST /api/saves/batch: the JSON contract of team request 1 (board actions). Temp store with synthetic ids; ids
 * without a user item row stand for read-only library items, so no library data is needed.
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  ApiErrorSchema, BATCH_SAVES_MAX, BatchSavesResponseSchema, CreateItemInputSchema, DeletePreviewResponseSchema,
  DeleteSavedItemsResponseSchema, MADE_BOARD_ID,
} from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { BASE, post, tempStore } from "../agent/server/helpers";

const dir = tempStore("batch-saves");
const { buildUserItem, getStore, saveUpload, uploadExists } = await import("@stash/data");
const batch = await import("@/app/api/saves/batch/route");
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

const store = () => getStore(fixtureScope());
const send = (body: unknown, headers: Record<string, string> = {}) => batch.POST(post("/api/saves/batch", body, headers));
async function ok<T>(res: Response, schema: { parse(v: unknown): T }): Promise<T> {
  expect(res.status).toBe(200);
  return schema.parse(await res.json());
}
async function refused(res: Response, status: number) {
  expect(res.status).toBe(status);
  ApiErrorSchema.parse(await res.json());
}
const snapshot = () => store().listBoards().map((b) => [b.id, store().listSaves(b.id)]);
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}_${String(i).padStart(2, "0")}`);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe("POST /api/saves/batch", () => {
  it("copies and moves 32 saves when 31 are already on the destination, with no duplicate", async () => {
    const s = store();
    const src = s.createBoard({ title: "Source" }), dest = s.createBoard({ title: "Destination" });
    const saveIds = s.addSaves(src.id, ids("ref", 32)).map((x) => x.id);
    s.addSaves(dest.id, ids("ref", 31));
    expect(await ok(await send({ action: "copy", boardId: src.id, saveIds, destinationId: dest.id }), BatchSavesResponseSchema)).toEqual({ changed: 1, existing: 31 });
    expect(await ok(await send({ action: "copy", boardId: src.id, saveIds, destinationId: dest.id }), BatchSavesResponseSchema)).toEqual({ changed: 0, existing: 32 });
    const third = s.createBoard({ title: "Third" });
    s.addSaves(third.id, ids("ref", 31));
    expect(await ok(await send({ action: "move", boardId: src.id, saveIds, destinationId: third.id }), BatchSavesResponseSchema)).toEqual({ changed: 32, existing: 31 });
    expect(s.listSaves(src.id)).toEqual([]);
    expect(new Set(s.listSaves(third.id).map((x) => x.itemId)).size).toBe(32);
    expect(s.listSaves(third.id)).toHaveLength(32);
  });

  it("refuses a bad body, the source, Made, unknown boards and stale saves without changing anything", async () => {
    const s = store();
    const a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    const saveIds = s.addSaves(a.id, ids("x", 3)).map((x) => x.id);
    const [other] = s.addSaves(b.id, ["y"]);
    const before = snapshot();
    const move = { action: "move", boardId: a.id, saveIds, destinationId: b.id };
    for (const body of [
      {}, { ...move, action: "rename" }, { ...move, saveIds: [] }, { ...move, saveIds: [""] }, { ...move, saveIds: [saveIds[0], saveIds[0]] },
      { ...move, saveIds: ids("s", BATCH_SAVES_MAX + 1) }, { ...move, extra: 1 }, { action: "remove", boardId: a.id, saveIds, destinationId: b.id },
      { action: "delete", boardId: a.id, saveIds }, { action: "delete", boardId: a.id, saveIds, confirmation: "" },
    ]) await refused(await send(body), 400);
    await refused(await send({ ...move, destinationId: a.id }), 400);
    await refused(await send({ ...move, destinationId: MADE_BOARD_ID }), 409);
    await refused(await send({ ...move, destinationId: "library-board" }), 404);
    await refused(await send({ ...move, boardId: "nope" }), 404);
    await refused(await send({ ...move, saveIds: [...saveIds, other!.id] }), 409);
    await refused(await send({ ...move, saveIds: [...saveIds, "s_gone"] }), 409);
    await refused(await send({ action: "remove", boardId: MADE_BOARD_ID, saveIds }), 409);
    await refused(await send(move, { "sec-fetch-site": "cross-site" }), 403);
    expect(snapshot()).toEqual(before);
    // 500 unique ids is the limit, not a cap: all of them pass the schema and reach the store check.
    await refused(await send({ ...move, saveIds: ids("s", BATCH_SAVES_MAX) }), 409);
  });

  it("moves exactly 500 saves in one request", async () => {
    const s = store();
    const a = s.createBoard({ title: "Big" }), b = s.createBoard({ title: "Bigger" });
    const saveIds = s.addSaves(a.id, ids("big", BATCH_SAVES_MAX)).map((x) => x.id);
    expect(await ok(await send({ action: "move", boardId: a.id, saveIds, destinationId: b.id }), BatchSavesResponseSchema)).toEqual({ changed: BATCH_SAVES_MAX, existing: 0 });
    expect(s.listSaves(a.id)).toEqual([]);
    expect(s.listSaves(b.id)).toHaveLength(BATCH_SAVES_MAX);
  });

  it("removes saves from one board only; the item and its other boards stay", async () => {
    const s = store();
    const a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    const item = s.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.link))).id;
    const saveIds = s.addSaves(a.id, [item, "lib_1"]).map((x) => x.id);
    s.addSaves(b.id, [item, "lib_1"]);
    expect(await ok(await send({ action: "remove", boardId: a.id, saveIds }), BatchSavesResponseSchema)).toEqual({ changed: 2, existing: 0 });
    expect(s.listSaves(a.id)).toEqual([]);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual([item, "lib_1"]);
    expect(s.getItem(item)).not.toBeNull();
  });

  it("previews a delete first, deletes only user items, keeps library originals and cleans upload files", async () => {
    const s = store();
    const a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    const upload = saveUpload(PNG, s).path;
    const image = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.image, payload: { media: { root: "store", path: upload }, width: 1, height: 1 } }))).id;
    const partOnly = s.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.link))).id;
    const saveIds = [...s.addSaves(a.id, [image, "lib_original"]), ...s.addSaves(a.id, [partOnly], "palette")].map((x) => x.id);
    s.addSaves(b.id, [image, "lib_original"]);
    s.addSaves(b.id, [image], "assets[0]");
    const before = snapshot();
    const preview = await ok(await send({ action: "previewDelete", boardId: a.id, saveIds }), DeletePreviewResponseSchema);
    expect(preview).toMatchObject({ eligible: 1, skipped: 2, boards: [{ id: a.id, title: "A", count: 1 }, { id: b.id, title: "B", count: 2 }] });
    expect(snapshot()).toEqual(before);
    await refused(await send({ action: "delete", boardId: a.id, saveIds, confirmation: "stale" }), 409);
    expect(snapshot()).toEqual(before);
    expect(await ok(await send({ action: "delete", boardId: a.id, saveIds, confirmation: preview.confirmation }), DeleteSavedItemsResponseSchema))
      .toEqual({ deleted: 1, removedSaves: 3 });
    expect(s.getItem(image)).toBeNull();
    expect(uploadExists(upload, s)).toBe(false);
    expect(s.getItem(partOnly)).not.toBeNull();
    expect(s.listSaves(a.id).map((x) => x.itemId)).toEqual(["lib_original", partOnly]);
    expect(s.listSaves(b.id).map((x) => x.itemId)).toEqual(["lib_original"]);
    // The same confirmation no longer matches: its selection is gone.
    await refused(await send({ action: "delete", boardId: a.id, saveIds, confirmation: preview.confirmation }), 409);
  });

  it("answers OPTIONS with POST only", async () => {
    const res = await batch.OPTIONS(new Request(`${BASE}/api/saves/batch`, { method: "OPTIONS" }));
    expect(res.headers.get("allow")).toBe("OPTIONS, POST");
  });
});
