import { appPath } from "@stash/schema";
/**
 * Browser client for the make lifecycle the canvas inspector drives (integrator, phase 4): ensure the frame's make,
 * export it to PNG, save it back to the library. zod at the boundary; errors carry the server's own text.
 */
import { MULTI_FRAME_MAKE_TYPES, MakeOutputSchema, MakeResponseSchema, MakeSchema, StashItemSchema, type FrameNode } from "@stash/schema";
import { z } from "zod";

export class MakeActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(url: string, schema: z.ZodType<T>, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = json && typeof json === "object" && "error" in json && typeof json.error === "string" ? json.error : `Request failed (HTTP ${res.status}).`;
    throw new MakeActionError(res.status, msg.slice(0, 300));
  }
  return schema.parse(json);
}

const ExportSchema = z.object({ make: MakeSchema, output: MakeOutputSchema, url: z.string() });
const SaveSchema = z.object({ make: MakeSchema, item: StashItemSchema });

/**
 * The make a frame's node already names, or null when it is gone, on another canvas (a pasted frame), of another type,
 * or (a single-frame make) the make of another frame: a duplicated ad or motion frame gets its own make (verify R9).
 */
async function linkedMake(canvasId: string, frameId: string, makeId: string, makeType: FrameNode["makeType"]) {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}`));
  if (res.status === 404) return null;
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new MakeActionError(res.status, `Request failed (HTTP ${res.status}).`);
  const make = MakeResponseSchema.parse(json).make;
  const ownFrame = MULTI_FRAME_MAKE_TYPES.includes(makeType) || make.frameId === frameId;
  return make.canvasId === canvasId && make.makeType === makeType && ownFrame ? make : null;
}

export const makeActionsApi = {
  /**
   * The frame's make. A frame whose node names a make (shot 2 or screen 2 of a multi-frame make, or any frame after its
   * first export) gets that make; otherwise create one or get the one that exists (the route is idempotent on
   * canvas + frame).
   */
  ensure: async (canvasId: string, frame: Pick<FrameNode, "id" | "makeType" | "name" | "makeId">) => {
    const linked = frame.makeId ? await linkedMake(canvasId, frame.id, frame.makeId, frame.makeType) : null;
    if (linked) return linked;
    return call(appPath("/api/makes"), MakeResponseSchema, { canvasId, frameId: frame.id, makeType: frame.makeType, title: frame.name || frame.makeType }).then((r) => r.make);
  },
  /** `frameId`: which frame of the make to export (default the make's own frame). */
  exportPng: (makeId: string, scale: 1 | 2 = 1, frameId?: string) =>
    call(appPath(`/api/makes/${encodeURIComponent(makeId)}/export`), ExportSchema, { format: "png", scale, ...(frameId ? { frameId } : {}) }),
  save: (makeId: string) => call(appPath(`/api/makes/${encodeURIComponent(makeId)}/save`), SaveSchema, {}),
};
