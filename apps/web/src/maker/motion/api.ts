import { appPath, RenderStateResponseSchema, type FrameNode, type Make, type MotionRenderRef } from "@stash/schema";
import { z } from "zod";
import { fetchJsonSchema, JSON_HEADERS } from "../clip/ui";
import { makeActionsApi } from "../make-actions-api";

const MotionRenderStateSchema = RenderStateResponseSchema.extend({ fingerprint: z.string().nullable() });
export type MotionRenderState = z.infer<typeof MotionRenderStateSchema>;
const PosterResponseSchema = z.object({ url: z.string() });

export class MotionHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "MotionHttpError";
  }
}

const req = <T>(url: string, schema: z.ZodType<T>, init?: RequestInit) =>
  fetchJsonSchema(url, schema, (s, m) => new MotionHttpError(s, m), "Rendering motion is not available in this build yet.", init);
const base = (makeId: string) => appPath(`/api/makes/${encodeURIComponent(makeId)}`);

export interface MotionApi {
  ensureMake(canvasId: string, frame: Pick<FrameNode, "id" | "makeType" | "name" | "makeId">): Promise<Make>;
  renderState(makeId: string): Promise<MotionRenderState>;
  startRender(makeId: string): Promise<MotionRenderState>;
  cancelRender(makeId: string): Promise<MotionRenderState>;
  poster(makeId: string, frameId: string, t: number): Promise<{ url: string }>;
}

export const motionApi: MotionApi = {
  ensureMake: (canvasId, frame) => makeActionsApi.ensure(canvasId, frame),
  renderState: (id) => req(`${base(id)}/motion/render`, MotionRenderStateSchema),
  startRender: (id) => req(`${base(id)}/motion/render`, MotionRenderStateSchema, { method: "POST", headers: JSON_HEADERS, body: "{}" }),
  cancelRender: (id) => req(`${base(id)}/motion/render`, MotionRenderStateSchema, { method: "DELETE" }),
  poster: (id, frameId, t) => req(`${base(id)}/export`, PosterResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ format: "png", scale: 1, frameId, t: Math.round(t * 1000) / 1000 }) }),
};

export async function readMotionRender(canvasId: string, { makeId, jobId }: MotionRenderRef) {
  const { output } = await req(`${base(makeId)}/motion/render?${new URLSearchParams({ canvasId, jobId })}`, MotionRenderStateSchema.pick({ output: true }));
  if (!output?.width || !output.height) throw new MotionHttpError(404, "MP4 unavailable");
  return output;
}
