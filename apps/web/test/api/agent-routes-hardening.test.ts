// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeStore, ComponentStore, PickStore, ReceiptStore, getStore, saveUpload, uploadExists } from "@stash/data";
import { ConversationResponseSchema, type ChatEvent } from "@stash/schema";
import { agentGlobals, agentStore, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("api-hardening");
const libDir = mkdtempSync(join(tmpdir(), "stash-api-hardening-lib-"));
writeFileSync(
  join(libDir, "library.json"),
  JSON.stringify({
    version: 1,
    generated: new Date().toISOString(),
    boards: [],
    items: [
      {
        id: "lib_fixture_1",
        source: "fixture",
        boards: [],
        title: "Library Fixture",
        tags: ["test"],
        kind: "image",
        file: null,
        remote: "https://example.com/lib.png",
        poster: null,
        width: 100,
        height: 100,
        sourceUrl: "https://example.com/lib",
      },
    ],
  }),
);
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const [
  clientCmdRoute,
  clientAckRoute,
  undoRoute,
  boardsRoute,
  boardByIdRoute,
  boardsReorderRoute,
  savesRoute,
  savesBatchRoute,
  itemsRoute,
  itemByIdRoute,
  canvasByIdRoute,
  chromeRoute,
  componentsRoute,
  componentByIdRoute,
  picksRoute,
  convByIdRoute,
] = await Promise.all([
  import("@/app/api/agent/client-command/route"),
  import("@/app/api/agent/client-ack/route"),
  import("@/app/api/agent/undo/route"),
  import("@/app/api/boards/route"),
  import("@/app/api/boards/[id]/route"),
  import("@/app/api/boards/reorder/route"),
  import("@/app/api/saves/route"),
  import("@/app/api/saves/batch/route"),
  import("@/app/api/items/route"),
  import("@/app/api/items/[id]/route"),
  import("@/app/api/canvases/[canvasId]/route"),
  import("@/app/api/chrome/route"),
  import("@/app/api/components/route"),
  import("@/app/api/components/[id]/route"),
  import("@/app/api/picks/route"),
  import("@/app/api/agent/conversations/[id]/route"),
]);

const jsonReq = (
  path: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request =>
  new Request(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const canvasCtx = (canvasId: string) => ({ params: Promise.resolve({ canvasId }) });

function registerLiveRun(
  runId: string,
  opts: { workspaceId?: string; userId?: string; scope?: string; onEvent?: (e: ChatEvent) => void } = {},
): LiveRun {
  const baseScope = fixtureScope();
  const run: LiveRun = {
    runId,
    scope: opts.scope ?? "library",
    agentName: "test-agent",
    conversationId: "c_" + "1".repeat(32),
    storeScope: {
      workspaceId: opts.workspaceId ?? baseScope.workspaceId,
      userId: opts.userId ?? baseScope.userId,
    },
    allowGeneration: false,
    maxGenerations: 0,
    generations: 0,
    sourceItemIds: new Set(),
    ended: new AbortController(),
    push: (e) => opts.onEvent?.(e),
  };
  agentGlobals().runs.set(runId, run);
  return run;
}

describe("API route hardening, receipt recording, and undo", () => {
  beforeEach(() => {
    agentGlobals().runs.clear();
  });

  describe("client-command & client-ack scope hardening", () => {
    it("returns 404 for non-live run, 403 for cross-scope run, and 404 for unknown ack", async () => {
      const missingRes = await clientCmdRoute.POST(
        jsonReq("/api/agent/client-command", "POST", {
          runId: "r_" + "0".repeat(32),
          command: { type: "close_modal" },
        }),
      );
      expect(missingRes.status).toBe(404);

      const foreignRunId = "r_" + "a".repeat(32);
      registerLiveRun(foreignRunId, { workspaceId: "ws_other", userId: "u_other" });
      const forbiddenRes = await clientCmdRoute.POST(
        jsonReq("/api/agent/client-command", "POST", {
          runId: foreignRunId,
          command: { type: "close_modal" },
        }),
      );
      expect(forbiddenRes.status).toBe(403);

      const unknownAck = await clientAckRoute.POST(
        jsonReq("/api/agent/client-ack", "POST", { commandId: "cmd_missing", ok: true }),
      );
      expect(unknownAck.status).toBe(404);
    });

    it("dispatches and acknowledges commands for matching actor scope", async () => {
      const ownRunId = "r_" + "b".repeat(32);
      let pushedCmdId = "";
      registerLiveRun(ownRunId, {
        onEvent: (e) => {
          if (e.type === "client_command") {
            pushedCmdId = e.commandId;
            void clientAckRoute.POST(
              jsonReq("/api/agent/client-ack", "POST", {
                commandId: e.commandId,
                ok: true,
                result: { closed: true },
              }),
            );
          }
        },
      });

      const res = await clientCmdRoute.POST(
        jsonReq("/api/agent/client-command", "POST", {
          runId: ownRunId,
          command: { type: "close_modal" },
          timeoutMs: 2000,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; commandId: string; result?: unknown };
      expect(body).toEqual({ ok: true, commandId: pushedCmdId, result: { closed: true } });
    });
  });

  describe("boards, reorder (with parentId), saves, items, canvases, chrome, components, picks receipts & undo", () => {
    it("forwards parentId on /api/boards/reorder and rolls back via /api/agent/undo", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const runId = "r_" + "c".repeat(32);
      const run = registerLiveRun(runId);

      const parent = store.createBoard({ title: "Parent" });
      const childA = store.createBoard({ title: "Child A" });
      const childB = store.createBoard({ title: "Child B" });

      const reorderRes = await boardsReorderRoute.POST(
        jsonReq(
          "/api/boards/reorder",
          "POST",
          { boardIds: [childB.id, childA.id], parentId: parent.id },
          { "x-stash-agent-run": runId },
        ),
      );
      expect(reorderRes.status).toBe(200);
      expect(store.getBoard(childA.id)?.parentId).toBe(parent.id);
      expect(store.getBoard(childB.id)?.parentId).toBe(parent.id);

      const { changes } = takeRunChanges(run);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.action).toBe("reorder_boards");

      const receipts = new ReceiptStore(store);
      const receipt = receipts.record({ runId, scope: "library", summary: "Reordered boards", changes });
      const undoRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: receipt.id }));
      expect(undoRes.status).toBe(200);
      expect(store.getBoard(childA.id)?.parentId).toBeNull();
      expect(store.getBoard(childB.id)?.parentId).toBeNull();
    });

    it("records and undoes board create/update/delete, saves add/remove, items CRUD, canvases, chrome, components, and picks", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);
      const runId = "r_" + "d".repeat(32);
      const run = registerLiveRun(runId);
      const hdr = { "x-stash-agent-run": runId };

      // 1. Board create -> update -> delete (trash)
      const createBoardRes = await boardsRoute.POST(jsonReq("/api/boards", "POST", { title: "Mood" }, hdr));
      expect(createBoardRes.status).toBe(201);
      const createdBoard = ((await createBoardRes.json()) as { board: { id: string } }).board;

      const patchBoardRes = await boardByIdRoute.PATCH(
        jsonReq(`/api/boards/${createdBoard.id}`, "PATCH", { title: "Mood v2" }, hdr),
        idCtx(createdBoard.id),
      );
      expect(patchBoardRes.status).toBe(200);

      // 2. Item create -> save to board -> remove save -> item update -> item delete (trash)
      const createItemRes = await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "P1", payload: { text: "hello" } }, hdr),
      );
      expect(createItemRes.status).toBe(201);
      const createdItem = ((await createItemRes.json()) as { item: { id: string } }).item;

      const addSaveRes = await savesRoute.POST(
        jsonReq("/api/saves", "POST", { boardId: createdBoard.id, itemIds: [createdItem.id] }, hdr),
      );
      expect(addSaveRes.status).toBe(201);
      const savedList = ((await addSaveRes.json()) as { saves: { id: string }[] }).saves;

      const delSaveRes = await savesRoute.DELETE(
        jsonReq("/api/saves", "DELETE", { saveIds: savedList.map((s) => s.id) }, hdr),
      );
      expect(delSaveRes.status).toBe(200);

      // Re-add save then undo add_saves later
      const patchItemRes = await itemByIdRoute.PATCH(
        jsonReq(`/api/items/${createdItem.id}`, "PATCH", { title: "P1 edited" }, hdr),
        idCtx(createdItem.id),
      );
      expect(patchItemRes.status).toBe(200);

      // 3. Picks: reject unknown itemId, accept user & library items, normalize role, record update_picks
      const badPick = await picksRoute.POST(
        jsonReq("/api/picks", "POST", { canvasId: "c1", itemId: "nonexistent_item", role: "background" }, hdr),
      );
      expect(badPick.status).toBe(404);

      const libPick = await picksRoute.POST(
        jsonReq("/api/picks", "POST", { canvasId: "c1", itemId: "lib_fixture_1", role: "background" }),
      );
      expect(libPick.status).toBe(200);
      expect(((await libPick.json()) as { picks: { itemId: string; role: string | null }[] }).picks[0]?.role).toBe("background");
      await picksRoute.DELETE(jsonReq("/api/picks", "DELETE", { canvasId: "c1", clear: true }));

      const okPick = await picksRoute.POST(
        jsonReq("/api/picks", "POST", { canvasId: "c1", itemId: createdItem.id, role: "custom-hero" }, hdr),
      );
      expect(okPick.status).toBe(200);
      const pickBody = (await okPick.json()) as { picks: { itemId: string; role: string | null }[] };
      expect(pickBody.picks).toHaveLength(1);
      expect(pickBody.picks[0]?.role).toBe("component");

      // 4. Chrome PUT -> DELETE
      const putChrome = await chromeRoute.PUT(
        jsonReq("/api/chrome", "PUT", {
          scope: "canvas:c1",
          config: {
            version: 1,
            tools: [{ id: "t1", name: "My Tool", icon: "sparkles", placement: "rail", order: 0, action: { kind: "prompt", prompt: "hi" } }],
          },
        }, hdr),
      );
      expect(putChrome.status).toBe(200);

      // 5. Component create -> patch -> delete (ALWAYS trashes even without runId too!)
      const createComp = await componentsRoute.POST(
        jsonReq("/api/components", "POST", { title: "Widget A", runtime: "html", code: "<div>a</div>" }, hdr),
      );
      expect(createComp.status).toBe(201);
      const compId = ((await createComp.json()) as { artifact: { id: string } }).artifact.id;

      const patchComp = await componentByIdRoute.PATCH(
        jsonReq(`/api/components/${compId}`, "PATCH", { title: "Widget B", code: "<div>b</div>" }, hdr),
        idCtx(compId),
      );
      expect(patchComp.status).toBe(200);

      const delComp = await componentByIdRoute.DELETE(
        jsonReq(`/api/components/${compId}`, "DELETE", undefined, hdr),
        idCtx(compId),
      );
      expect(delComp.status).toBe(200);
      expect(new ComponentStore(store).get(compId)).toBeNull();

      // Verify DELETE /api/components/[id] ALWAYS trashes even without x-stash-agent-run
      const compNoRun = new ComponentStore(store).create({ title: "NoRun", runtime: "html", code: "<p>x</p>" });
      const delNoRun = await componentByIdRoute.DELETE(
        jsonReq(`/api/components/${compNoRun.id}`, "DELETE"),
        idCtx(compNoRun.id),
      );
      expect(delNoRun.status).toBe(200);
      const delNoRunBody = (await delNoRun.json()) as { deleted: boolean; trashId: string };
      expect(receipts.getTrash(delNoRunBody.trashId)?.entityType).toBe("component");

      // 6. Canvas rename & delete
      store.registerCanvas("cv_undo_1", "Original Canvas");
      const renameCanvas = await canvasByIdRoute.PATCH(
        jsonReq("/api/canvases/cv_undo_1", "PATCH", { title: "Renamed Canvas" }, hdr),
        canvasCtx("cv_undo_1"),
      );
      expect(renameCanvas.status).toBe(200);

      const delCanvas = await canvasByIdRoute.DELETE(
        jsonReq("/api/canvases/cv_undo_1", "DELETE", undefined, hdr),
        canvasCtx("cv_undo_1"),
      );
      expect(delCanvas.status).toBe(200);

      // 7. Delete item & board under runId (trashes both)
      const delItem = await itemByIdRoute.DELETE(
        jsonReq(`/api/items/${createdItem.id}`, "DELETE", undefined, hdr),
        idCtx(createdItem.id),
      );
      expect(delItem.status).toBe(200);

      const delBoard = await boardByIdRoute.DELETE(
        jsonReq(`/api/boards/${createdBoard.id}`, "DELETE", undefined, hdr),
        idCtx(createdBoard.id),
      );
      expect(delBoard.status).toBe(200);

      // Check all recorded changes and test GET /api/agent/undo?runId=...
      const { changes } = takeRunChanges(run);
      const actions = changes.map((c) => c.action);
      expect(actions).toEqual([
        "create_board",
        "update_board",
        "create_item",
        "add_saves",
        "remove_saves",
        "update_item",
        "update_picks",
        "update_chrome",
        "create_component",
        "update_component",
        "delete_component",
        "rename_canvas",
        "delete_canvas",
        "delete_item",
        "delete_board",
      ]);

      // Test individual inverse handlers cleanly via receipts
      // a) Undo delete_component -> update_component restores Widget A
      const compRec = receipts.record({
        runId,
        scope: "library",
        summary: "Component edit and delete",
        changes: changes.filter((c) => c.action === "update_component" || c.action === "delete_component"),
      });
      const listByRunRes = await undoRoute.GET(jsonReq(`/api/agent/undo?runId=${encodeURIComponent(runId)}`, "GET"));
      expect(listByRunRes.status).toBe(200);
      const listed = ((await listByRunRes.json()) as { receipts: { id: string }[] }).receipts;
      expect(listed.some((r) => r.id === compRec.id)).toBe(true);

      const undoCompRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { runId }));
      expect(undoCompRes.status).toBe(200);
      expect(new ComponentStore(store).get(compId)?.title).toBe("Widget A");

      // b) The run's later item delete already took the pick it added away, so undoing the add on its own is
      //    refused as missing and changes nothing. (Once the item's restore brings the pick back, below, it goes through.)
      const pickRec = receipts.record({
        runId: "r_" + "e".repeat(32),
        scope: "canvas:c1",
        summary: "Added pick",
        changes: changes.filter((c) => c.action === "update_picks"),
      });
      const undoPickRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: pickRec.id }));
      expect(undoPickRes.status).toBe(409);
      expect(await undoPickRes.json()).toMatchObject({ outcome: "refused", undone: false, conflicts: [{ entity: "pick", code: "missing" }] });
      expect(receipts.get(pickRec.id)?.undoneAt).toBeNull();
      expect(new PickStore(store).list("c1")).toEqual([]);

      // c) Undo update_chrome resets chrome back to null
      const chromeRec = receipts.record({
        runId: "r_" + "f".repeat(32),
        scope: "canvas:c1",
        summary: "Updated chrome",
        changes: changes.filter((c) => c.action === "update_chrome"),
      });
      const undoChromeRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: chromeRec.id }));
      expect(undoChromeRes.status).toBe(200);
      expect(new ChromeStore(store).get("canvas:c1")).toBeNull();

      // d) Undo delete_canvas restores canvas title
      const canvasRec = receipts.record({
        runId: "r_" + "1".repeat(32),
        scope: "library",
        summary: "Deleted canvas",
        changes: changes.filter((c) => c.action === "delete_canvas"),
      });
      const undoCanvasRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: canvasRec.id }));
      expect(undoCanvasRes.status).toBe(200);
      expect(store.listCanvasSummaries().some((c) => c.title === "Renamed Canvas")).toBe(true);

      // e) Undo add_saves & remove_saves round-trip on live board + item
      const saveBoard = store.createBoard({ title: "Save Board" });
      const saveItemRes = await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "Save Item", payload: { text: "s" } }),
      );
      const saveItemId = ((await saveItemRes.json()) as { item: { id: string } }).item.id;
      const runSaves = "r_" + "2".repeat(32);
      const liveSaveRun = registerLiveRun(runSaves);
      const addRes = await savesRoute.POST(
        jsonReq("/api/saves", "POST", { boardId: saveBoard.id, itemIds: [saveItemId] }, { "x-stash-agent-run": runSaves }),
      );
      expect(addRes.status).toBe(201);
      expect(store.listSaves(saveBoard.id)).toHaveLength(1);
      const addRec = receipts.record({
        runId: runSaves,
        scope: "library",
        summary: "Added save",
        changes: takeRunChanges(liveSaveRun).changes,
      });
      const undoAddSave = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: addRec.id }));
      expect(undoAddSave.status).toBe(200);
      expect(store.listSaves(saveBoard.id)).toHaveLength(0);

      // Re-add then delete under runId, then undo remove_saves restores it
      const readded = store.addSaves(saveBoard.id, [saveItemId]);
      const rmRes = await savesRoute.DELETE(
        jsonReq("/api/saves", "DELETE", { saveIds: [readded[0]!.id] }, { "x-stash-agent-run": runSaves }),
      );
      expect(rmRes.status).toBe(200);
      expect(store.listSaves(saveBoard.id)).toHaveLength(0);
      const rmRec = receipts.record({
        runId: runSaves,
        scope: "library",
        summary: "Removed save",
        changes: takeRunChanges(liveSaveRun).changes,
      });
      const undoRmSave = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: rmRec.id }));
      expect(undoRmSave.status).toBe(200);
      expect(store.listSaves(saveBoard.id)).toHaveLength(1);
      expect(store.listSaves(saveBoard.id)[0]?.itemId).toBe(saveItemId);

      // f) Undo delete_item & delete_board from earlier trash entries
      const restoreItemRec = receipts.record({
        runId: "r_" + "3".repeat(32),
        scope: "library",
        summary: "Deleted item",
        changes: changes.filter((c) => c.action === "delete_item"),
      });
      expect((await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: restoreItemRec.id }))).status).toBe(200);
      expect(store.getItem(createdItem.id)?.title).toBe("P1 edited");
      // The item's restore put its pick back exactly, so the pick's own undo now removes exactly that pick.
      expect(new PickStore(store).list("c1").map((p) => [p.itemId, p.role])).toEqual([[createdItem.id, "component"]]);
      expect((await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: pickRec.id }))).status).toBe(200);
      expect(new PickStore(store).list("c1")).toEqual([]);

      const restoreBoardRec = receipts.record({
        runId: "r_" + "4".repeat(32),
        scope: "library",
        summary: "Deleted board",
        changes: changes.filter((c) => c.action === "delete_board"),
      });
      expect((await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: restoreBoardRec.id }))).status).toBe(200);
      expect(store.listBoards().some((b) => b.title === "Mood v2")).toBe(true);
    });

    it("does NOT mark receipt undone and returns 422 when nothing could be rolled back", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);

      const badReceipt = receipts.record({
        runId: "r_" + "9".repeat(32),
        scope: "library",
        summary: "Un-undoable action",
        changes: [{ action: "create_component", artifactId: "cmp_does_not_exist", after: { id: "cmp_does_not_exist" } }],
      });

      const res = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: badReceipt.id }));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { ok: boolean; undone: boolean; errors: string[] };
      expect(body.ok).toBe(false);
      expect(body.undone).toBe(false);
      expect(body.errors.length).toBeGreaterThan(0);

      // Must NOT have been marked undone in the DB!
      expect(receipts.get(badReceipt.id)?.undoneAt).toBeNull();
    });

    it("restores full board subtree (parent + child) with exact original IDs, parent link, and saves", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);
      const runId = "r_" + "5".repeat(32);
      const run = registerLiveRun(runId);
      const hdr = { "x-stash-agent-run": runId };

      const itemP = ((await (await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "Parent Item", payload: { text: "p" } }),
      )).json()) as { item: { id: string } }).item;
      const itemC = ((await (await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "Child Item", payload: { text: "c" } }),
      )).json()) as { item: { id: string } }).item;

      const parent = store.createBoard({ title: "Subtree Parent", cover: itemP.id });
      const child = store.createBoard({ title: "Subtree Child", parentId: parent.id });
      store.addSaves(parent.id, [itemP.id]);
      store.addSaves(child.id, [itemC.id]);

      const delRes = await boardByIdRoute.DELETE(
        jsonReq(`/api/boards/${parent.id}`, "DELETE", undefined, hdr),
        idCtx(parent.id),
      );
      expect(delRes.status).toBe(200);
      expect(store.getBoard(parent.id)).toBeNull();
      expect(store.getBoard(child.id)).toBeNull();

      const { changes } = takeRunChanges(run);
      const receipt = receipts.record({ runId, scope: "library", summary: "Deleted subtree", changes });
      const undoRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: receipt.id }));
      expect(undoRes.status).toBe(200);

      const restoredParent = store.getBoard(parent.id);
      const restoredChild = store.getBoard(child.id);
      expect(restoredParent?.id).toBe(parent.id);
      expect(restoredParent?.title).toBe("Subtree Parent");
      expect(restoredParent?.cover).toBe(itemP.id);
      expect(restoredChild?.id).toBe(child.id);
      expect(restoredChild?.parentId).toBe(parent.id);
      expect(store.listSaves(parent.id).map((s) => s.itemId)).toEqual([itemP.id]);
      expect(store.listSaves(child.id).map((s) => s.itemId)).toEqual([itemC.id]);
    });

    it("rejects corrupted or unsupported trash payloads with 422 and leaves restoredAt null", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);

      const badItemTrash = receipts.trashEntity("item", "i_corrupt_1", { notAnItem: true });
      const directRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { trashId: badItemTrash.id }));
      expect(directRes.status).toBe(422);
      const directBody = (await directRes.json()) as { ok: boolean; undone: boolean; errors: string[] };
      expect(directBody.ok).toBe(false);
      expect(directBody.undone).toBe(false);
      expect(receipts.getTrash(badItemTrash.id)?.restoredAt).toBeNull();

      const unsupportedTrash = receipts.trashEntity("unknown_entity", "u_1", { foo: "bar" });
      const badRec = receipts.record({
        runId: "r_" + "6".repeat(32),
        scope: "library",
        summary: "Corrupted trash receipt",
        changes: [{ action: "delete_unknown", trashId: unsupportedTrash.id }],
      });
      const recRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: badRec.id }));
      expect(recRes.status).toBe(422);
      expect(receipts.getTrash(unsupportedTrash.id)?.restoredAt).toBeNull();
      expect(receipts.get(badRec.id)?.undoneAt).toBeNull();
    });

    it("restores item, multi-board saves, and memberships after POST /api/saves/batch delete undo", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);
      const runId = "r_" + "8".repeat(32);
      const run = registerLiveRun(runId);
      const hdr = { "x-stash-agent-run": runId };

      const boardA = store.createBoard({ title: "Batch Board A" });
      const boardB = store.createBoard({ title: "Batch Board B" });
      const kitItem = ((await (await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "Batch Kit", payload: { text: "k" } }),
      )).json()) as { item: { id: string } }).item;
      const targetItem = ((await (await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "Batch Target", payload: { text: "t" } }),
      )).json()) as { item: { id: string } }).item;

      const [saveA] = store.addSaves(boardA.id, [targetItem.id]);
      store.addSaves(boardB.id, [targetItem.id]);
      store.addMembership({ kitId: kitItem.id, itemId: targetItem.id, part: null, role: "color" });

      const previewRes = await savesBatchRoute.POST(
        jsonReq("/api/saves/batch", "POST", {
          action: "previewDelete",
          boardId: boardA.id,
          saveIds: [saveA!.id],
        }),
      );
      expect(previewRes.status).toBe(200);
      const { confirmation } = (await previewRes.json()) as { confirmation: string };

      const delRes = await savesBatchRoute.POST(
        jsonReq(
          "/api/saves/batch",
          "POST",
          { action: "delete", boardId: boardA.id, saveIds: [saveA!.id], confirmation },
          hdr,
        ),
      );
      expect(delRes.status).toBe(200);
      expect(store.getItem(targetItem.id)).toBeNull();
      expect(store.listSaves(boardA.id)).toHaveLength(0);
      expect(store.listSaves(boardB.id)).toHaveLength(0);
      expect(store.listMemberships(kitItem.id)).toHaveLength(0);

      const { changes } = takeRunChanges(run);
      const receipt = receipts.record({ runId, scope: "library", summary: "Batch deleted item", changes });
      const undoRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: receipt.id }));
      expect(undoRes.status).toBe(200);

      expect(store.getItem(targetItem.id)?.title).toBe("Batch Target");
      expect(store.listSaves(boardA.id).map((s) => s.itemId)).toEqual([targetItem.id]);
      expect(store.listSaves(boardB.id).map((s) => s.itemId)).toEqual([targetItem.id]);
      expect(store.listMemberships(kitItem.id)).toEqual([
        expect.objectContaining({ kitId: kitItem.id, itemId: targetItem.id, role: "color" }),
      ]);
    });

    it("restores kit membership on item delete undo and retains replaced upload on agent PATCH", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);
      const runId = "r_" + "a1".repeat(16);
      const run = registerLiveRun(runId);
      const hdr = { "x-stash-agent-run": runId };

      const png = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ]);
      const up1 = saveUpload(png, store);
      const up2 = saveUpload(png, store);

      const kitItem = ((await (await itemsRoute.POST(
        jsonReq("/api/items", "POST", { kind: "prompt", title: "Kit Root", payload: { text: "kit" } }),
      )).json()) as { item: { id: string } }).item;
      const memberItem = ((await (await itemsRoute.POST(
        jsonReq("/api/items", "POST", {
          kind: "image",
          title: "Member Image",
          payload: { media: { root: "store", path: up1.path }, width: 10, height: 10 },
        }),
      )).json()) as { item: { id: string } }).item;
      store.addMembership({ kitId: kitItem.id, itemId: memberItem.id, part: null, role: "hero" });

      // Agent PATCH replacing upload must NOT delete up1 so undo can still restore it
      const patchRes = await itemByIdRoute.PATCH(
        jsonReq(
          `/api/items/${memberItem.id}`,
          "PATCH",
          { payload: { media: { root: "store", path: up2.path }, width: 10, height: 10 } },
          hdr,
        ),
        idCtx(memberItem.id),
      );
      expect(patchRes.status).toBe(200);
      expect(uploadExists(up1.path, store)).toBe(true);

      // Delete member item under agent run -> undo restores item + kit membership
      const delRes = await itemByIdRoute.DELETE(
        jsonReq(`/api/items/${memberItem.id}`, "DELETE", undefined, hdr),
        idCtx(memberItem.id),
      );
      expect(delRes.status).toBe(200);
      expect(store.getItem(memberItem.id)).toBeNull();
      expect(store.listMemberships(kitItem.id)).toHaveLength(0);

      const { changes } = takeRunChanges(run);
      const delChange = changes.filter((c) => c.action === "delete_item");
      const receipt = receipts.record({ runId, scope: "library", summary: "Deleted member item", changes: delChange });
      const undoRes = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: receipt.id }));
      expect(undoRes.status).toBe(200);

      expect(store.getItem(memberItem.id)?.id).toBe(memberItem.id);
      expect(store.listMemberships(kitItem.id)).toEqual([
        expect.objectContaining({ kitId: kitItem.id, itemId: memberItem.id, role: "hero" }),
      ]);
    });

    it("rolls back all partial writes and keeps receipt un-undone when one change fails", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);

      const live = new ComponentStore(store).create({ title: "Must Survive Partial Undo", runtime: "html", code: "<p>live</p>" });
      // Undo iterates changes in reverse: create_component(live) runs FIRST and succeeds,
      // then create_component(missing) runs SECOND and fails -> transaction must roll back the live deletion!
      const partialReceipt = receipts.record({
        runId: "r_" + "b2".repeat(16),
        scope: "library",
        summary: "Partial failure receipt",
        changes: [
          { action: "create_component", artifactId: "cmp_missing_partial_undo", after: { id: "cmp_missing_partial_undo" } },
          { action: "create_component", artifactId: live.id, after: live },
        ],
      });

      const res = await undoRoute.POST(jsonReq("/api/agent/undo", "POST", { receiptId: partialReceipt.id }));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { ok: boolean; undone: boolean; errors: string[] };
      expect(body.ok).toBe(false);
      expect(body.undone).toBe(false);
      expect(body.errors.length).toBeGreaterThan(0);

      // The first undo step (deleting the live component) MUST have been rolled back!
      expect(new ComponentStore(store).get(live.id)?.title).toBe("Must Survive Partial Undo");
      // Receipt must still be un-undone (retryable)!
      expect(receipts.get(partialReceipt.id)?.undoneAt).toBeNull();
    });
  });

  describe("conversations/[id] GET joins ReceiptStore for undone receipts", () => {
    it("reflects undone receipt state on reload while staying schema-valid", async () => {
      const scope = fixtureScope();
      const store = getStore(scope);
      const receipts = new ReceiptStore(store);
      const aStore = agentStore(scope);

      const rec = receipts.record({
        runId: "r_" + "7".repeat(32),
        scope: "library",
        summary: "Created board",
        changes: [],
      });
      receipts.markUndone(rec.id);

      const conv = aStore.createConversation("library", "Receipt reload test");
      aStore.appendMessage({
        conversationId: conv.id,
        role: "assistant",
        text: "Done",
        events: [
          { type: "receipt", receiptId: rec.id, summary: "Created board", undoable: true, changeCount: 1 },
        ],
      });

      const res = await convByIdRoute.GET(
        jsonReq(`/api/agent/conversations/${conv.id}?scope=library`, "GET"),
        idCtx(conv.id),
      );
      expect(res.status).toBe(200);
      const raw = await res.json();
      const parsed = ConversationResponseSchema.parse(raw);
      const event = parsed.messages[0]?.events[0];
      expect(event?.type).toBe("receipt");
      if (event?.type === "receipt") {
        expect(event.undoable).toBe(false);
      }
    });
  });

  describe("video-to-component and research route schemas", () => {
    it("validates startMs/endMs/sampleFrames/part on /api/agent/video-to-component", async () => {
      const v2cModule = await import("@/agent-server/video-to-component");
      const spy = vi.spyOn(v2cModule, "videoToComponent").mockResolvedValue({
        artifact: {
          id: "cmp_1",
          title: "Test",
          version: 1,
          runtime: "html",
          code: "<div/>",
          css: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        interactionModel: {},
        keyframes: 4,
        observed: true,
        coverage: "window",
        warnings: [],
      });
      const v2cRoute = await import("@/app/api/agent/video-to-component/route");

      // Invalid endMs <= startMs
      const badRes = await v2cRoute.POST(
        jsonReq("/api/agent/video-to-component", "POST", {
          itemId: "item_1",
          startMs: 2000,
          endMs: 1000,
        }),
      );
      expect(badRes.status).toBe(400);

      // Valid extended params forwarded
      const okRes = await v2cRoute.POST(
        jsonReq("/api/agent/video-to-component", "POST", {
          itemId: "item_1",
          part: "clip-1",
          startMs: 500,
          endMs: 2500,
          sampleFrames: 6,
          title: "Demo",
        }),
      );
      expect(okRes.status).toBe(201);
      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          itemId: "item_1",
          part: "clip-1",
          startMs: 500,
          endMs: 2500,
          sampleFrames: 6,
          title: "Demo",
        }),
      );
      spy.mockRestore();
    });

    it("accepts optional query with url and forwards mode on /api/agent/research", async () => {
      const researchMod = await import("@/agent-server/research");
      const spy = vi.spyOn(researchMod, "researchWeb").mockResolvedValue({ results: [], warnings: [] });
      const researchRoute = await import("@/app/api/agent/research/route");

      const okRes = await researchRoute.POST(
        jsonReq("/api/agent/research", "POST", {
          url: "https://example.com/design",
          mode: "fetch",
          limit: 5,
        }),
      );
      expect(okRes.status).toBe(200);
      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          url: "https://example.com/design",
          mode: "fetch",
          limit: 5,
        }),
      );

      const badRes = await researchRoute.POST(
        jsonReq("/api/agent/research", "POST", { mode: "search" }),
      );
      expect(badRes.status).toBe(400);
      spy.mockRestore();
    });
  });
});
