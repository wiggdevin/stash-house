import { MoveSaveInputSchema } from "@stash/schema";
import { isStoreChangeEmpty, MoveSaveError, moveSaveWithChange } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, recordAgentChange } from "../../_agent-receipt";

const path = "/api/saves/[id]";
type Ctx = { params: Promise<{ id: string }> };

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const save = storeOf(req).getSave(safeDecode((await ctx.params).id));
  return save ? Response.json({ save }) : notFound("unknown save");
});
export const PATCH = jsonRoute(path, "PATCH", MoveSaveInputSchema, async (data, req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  if (!store.getSave(id)) return notFound("unknown save");
  if (readAuthConfig().mode === "google" && [data.before, data.after].some((x) => x && !store.getSave(x))) return notFound();
  try {
    if (agentRunIdOf(req)) {
      // Every order key the move rewrote (a rebalance can touch the whole board), so undo restores them exactly.
      const { change } = moveSaveWithChange(store, id, data.before, data.after);
      if (!isStoreChangeEmpty(change)) recordAgentChange(req, change, "Reordered a save");
    } else store.moveSave(id, data.before, data.after);
  }
  catch (e) { if (e instanceof MoveSaveError) return badInput(e.message); throw e; }
  return Response.json({ save: store.getSave(id) });
});
export const OPTIONS = scopedOptions(path);
