import { BatchSavesInputSchema, type Save } from "@stash/schema";
import { BatchSavesError, ReceiptStore, copyOrMoveSaves, deleteSavedItems, deleteUploads, previewDeleteSaves, removeBoardSaves, uploadPathsOf } from "@stash/data";
import { jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/saves/batch";
export const POST = jsonRoute(path, "POST", BatchSavesInputSchema, (input, req) => {
  const store = storeOf(req);
  const runId = agentRunIdOf(req);
  try {
    if (input.action === "remove") {
      const beforeSaves = runId
        ? input.saveIds.map((id) => store.getSave(id)).filter((s): s is Save => s !== null && s.boardId === input.boardId)
        : [];
      const res = removeBoardSaves(store, input);
      if (runId && res.changed > 0 && beforeSaves.length > 0) {
        recordAgentChange(
          req,
          {
            action: "remove_saves",
            saves: beforeSaves.map((s) => ({ id: s.id, boardId: s.boardId, itemId: s.itemId, part: s.part })),
          },
          `Removed ${res.changed} save${res.changed === 1 ? "" : "s"}`,
        );
      }
      return Response.json(res);
    }
    if (input.action === "previewDelete") return Response.json(previewDeleteSaves(store, input));
    if (input.action !== "delete") {
      const destExisting = runId && store.getBoard(input.destinationId)
        ? new Set(store.listSaves(input.destinationId).map((s) => s.id))
        : null;
      const beforeMoved = runId && input.action === "move"
        ? input.saveIds.map((id) => store.getSave(id)).filter((s): s is Save => s !== null && s.boardId === input.boardId)
        : [];
      const res = copyOrMoveSaves(store, { ...input, move: input.action === "move" });
      if (runId && destExisting) {
        const addedIds = store.listSaves(input.destinationId).filter((s) => !destExisting.has(s.id)).map((s) => s.id);
        if (addedIds.length > 0) {
          recordAgentChange(
            req,
            { action: "add_saves", boardId: input.destinationId, saveIds: addedIds },
            `${input.action === "move" ? "Moved" : "Copied"} ${addedIds.length} save${addedIds.length === 1 ? "" : "s"}`,
          );
        }
        if (input.action === "move" && beforeMoved.length > 0) {
          recordAgentChange(
            req,
            {
              action: "remove_saves",
              saves: beforeMoved.map((s) => ({ id: s.id, boardId: s.boardId, itemId: s.itemId, part: s.part })),
            },
          );
        }
      }
      return Response.json(res);
    }
    const { deleted, removedSaves, items, trashed } = store.transaction(() => {
      const snapshots = new Map<
        string,
        { saves: { boardId: string; part: string | null }[]; memberships: ReturnType<typeof store.listMembershipsOfItem> }
      >();
      if (runId) {
        const candidateIds = new Set(
          input.saveIds
            .map((sid) => store.getSave(sid))
            .filter((s): s is Save => s !== null && s.boardId === input.boardId && s.part === null)
            .map((s) => s.itemId),
        );
        for (const iid of candidateIds) {
          const saves = store.boardsOfItem(iid).flatMap((boardId) =>
            store.listSaves(boardId).filter((s) => s.itemId === iid).map((s) => ({ boardId: s.boardId, part: s.part })),
          );
          snapshots.set(iid, { saves, memberships: store.listMembershipsOfItem(iid) });
        }
      }
      const res = deleteSavedItems(store, input);
      const trashedEntries: { trashId: string; itemId: string; title: string }[] = [];
      if (runId && res.items.length > 0) {
        const receipts = new ReceiptStore(store);
        for (const item of res.items) {
          const snap = snapshots.get(item.id);
          const trash = receipts.trashEntity("item", item.id, {
            item,
            saves: snap?.saves ?? [],
            memberships: snap?.memberships ?? [],
          });
          trashedEntries.push({ trashId: trash.id, itemId: item.id, title: item.title });
        }
      }
      return { ...res, trashed: trashedEntries };
    });
    if (runId && trashed.length > 0) {
      for (const t of trashed) {
        recordAgentChange(req, { action: "delete_item", trashId: t.trashId, itemId: t.itemId }, `Deleted item "${t.title}"`);
      }
    } else if (!runId) {
      const paths = [...new Set(items.flatMap(uploadPathsOf))];
      try { if (paths.length) deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); }
    }
    return Response.json({ deleted, removedSaves });
  } catch (e) { if (e instanceof BatchSavesError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
});
export const OPTIONS = scopedOptions(path);
