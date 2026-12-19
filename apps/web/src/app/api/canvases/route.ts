import { CANVAS_ID_PATTERN } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentRunIdOf, agentWrite, isAgentChangeRefused } from "../_agent-receipt";

const path = "/api/canvases";
const id = z.string().regex(CANVAS_ID_PATTERN).optional(), title = z.string().trim().min(1).max(200);
const input = z.union([z.strictObject({ id, title }), z.strictObject({ id, name: title })]);

export const GET = apiRoute(path, "GET", (req) => Response.json({ canvases: storeOf(req).listCanvases() }));
export const POST = jsonRoute(path, "POST", input, (data, req) => {
  const canvasId = data.id ?? crypto.randomUUID(), store = storeOf(req), agent = agentRunIdOf(req) !== null;
  const live = () => store.listCanvasSummaries().find((c) => c.id === canvasId) ?? null;
  try {
    // An agent run's create commits only with its change (create_canvas, with the title it stored), and only when it
    // made the canvas: registering an id that is already taken changes nothing and records nothing.
    agentWrite(req, store, () => {
      const existed = agent ? live() !== null : true;
      store.registerCanvas(canvasId, "title" in data ? data.title : data.name);
      return existed ? null : live();
    }, (made) => (made ? { change: { action: "create_canvas", canvasId, title: made.title }, label: `Created canvas "${made.title}"` } : null));
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
  return Response.json({ id: canvasId }, { status: 201 });
});
export const OPTIONS = scopedOptions(path);
