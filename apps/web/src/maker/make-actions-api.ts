import { appPath, MULTI_FRAME_MAKE_TYPES, MakeOutputSchema, MakeResponseSchema, MakeSchema, StashItemSchema, type FrameNode } from "@stash/schema";
import { z } from "zod";

export class MakeActionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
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
type FrameView = Pick<FrameNode, "makeType" | "sitePage">;

async function getMake(makeId: string) {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}`), { cache: "no-store" });
  if (res.status === 404) return null;
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new MakeActionError(res.status, `Request failed (HTTP ${res.status}).`);
  return MakeResponseSchema.parse(json).make;
}

export function assertLiveFrame(live?: () => FrameView | null | undefined): void {
  if (!live) return;
  const now = live();
  if (!now) throw new MakeActionError(404, "This frame is gone from the canvas.");
  if (now.makeType === "site" && typeof now.sitePage === "string")
    throw new MakeActionError(409, "This frame is a page view of a site. Save and export the site from its own frame.");
}

export const makeActionsApi = {
  get: getMake,
  ensure: async (canvasId: string, frame: Pick<FrameNode, "id" | "makeType" | "name" | "makeId" | "sitePage">, live?: () => FrameView | null | undefined) => {
    assertLiveFrame(() => frame);
    const cur = frame.makeId ? await getMake(frame.makeId) : null;
    const linked = cur && cur.canvasId === canvasId && cur.makeType === frame.makeType && (MULTI_FRAME_MAKE_TYPES.includes(frame.makeType) || cur.frameId === frame.id) ? cur : null;
    assertLiveFrame(live);
    if (linked) return linked;
    const made = (await call(appPath("/api/makes"), MakeResponseSchema, { canvasId, frameId: frame.id, makeType: frame.makeType, title: frame.name || frame.makeType })).make;
    assertLiveFrame(live);
    return made;
  },
  exportPng: (makeId: string, scale: 1 | 2 = 1, frameId?: string, expectFrame?: string) =>
    call(appPath(`/api/makes/${encodeURIComponent(makeId)}/export`), ExportSchema, { format: "png", scale, frameId, expectFrame }),
  save: (makeId: string, expectRev?: number, expectFrame?: string) =>
    call(appPath(`/api/makes/${encodeURIComponent(makeId)}/save`), SaveSchema, { expectRev, expectFrame }),
};
