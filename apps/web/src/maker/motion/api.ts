import { appPath } from "@stash/schema";
/**
 * The motion routes' response shape and the browser client (M1 panel → M2 routes). Every response is parsed; every error
 * is a MotionHttpError with the server's text (never a stack) and its status. 501 means the route is not built.
 */
import { type MotionRenderRef, RenderStateResponseSchema, type FrameNode, type Make } from "@stash/schema";
import { z } from "zod";
import { makeActionsApi } from "../make-actions-api";

/** GET/POST/DELETE /api/makes/[makeId]/motion/render: the clip render state plus the frame fingerprint of the MP4. */
export const MotionRenderStateSchema = RenderStateResponseSchema.extend({
  /** `motionFingerprint` of the frame the newest MP4 was rendered from; null without an MP4. */
  fingerprint: z.string().nullable(),
});
export type MotionRenderState = z.infer<typeof MotionRenderStateSchema>;

const PosterResponseSchema = z.object({ url: z.string() });

export class MotionHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "MotionHttpError";
  }
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

async function request<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store", ...init });
  } catch {
    throw new MotionHttpError(0, "Stash House is not reachable. Check that the app is running.");
  }
  const body: unknown = await res.json().catch(() => null);
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (!res.ok) {
    const fallback = res.status === 501 ? "Rendering motion is not available in this build yet." : `Request failed (HTTP ${res.status}).`;
    throw new MotionHttpError(res.status, typeof o.error === "string" && o.error ? o.error : fallback);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new MotionHttpError(res.status, "The server answered in an unexpected shape.");
  return parsed.data;
}

const base = (makeId: string) => appPath(`/api/makes/${encodeURIComponent(makeId)}`);

export interface MotionApi {
  /** The frame's make: its linked make when that still exists here as a motion make, else a new one (`makeActionsApi.ensure`). */
  ensureMake(canvasId: string, frame: Pick<FrameNode, "id" | "makeType" | "name" | "makeId">): Promise<Make>;
  renderState(makeId: string): Promise<MotionRenderState>;
  startRender(makeId: string): Promise<MotionRenderState>;
  cancelRender(makeId: string): Promise<MotionRenderState>;
  /** A PNG of the frame at `t` seconds (the export route records it as an output). */
  poster(makeId: string, frameId: string, t: number): Promise<{ url: string }>;
}

export const motionApi: MotionApi = {
  ensureMake: (canvasId, frame) => makeActionsApi.ensure(canvasId, frame),
  renderState: (makeId) => request(`${base(makeId)}/motion/render`, MotionRenderStateSchema),
  startRender: (makeId) => request(`${base(makeId)}/motion/render`, MotionRenderStateSchema, { method: "POST", headers: JSON_HEADERS, body: "{}" }),
  cancelRender: (makeId) => request(`${base(makeId)}/motion/render`, MotionRenderStateSchema, { method: "DELETE" }),
  poster: (makeId, frameId, t) =>
    request(`${base(makeId)}/export`, PosterResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ format: "png", scale: 1, frameId, t: Math.round(t * 1000) / 1000 }) }),
};

/** The authenticated render route supplies the URL only after checking the job against this canvas. */
export async function readMotionRender(canvasId: string, { makeId, jobId }: MotionRenderRef) {
  const query = new URLSearchParams({ canvasId, jobId });
  const { output } = await request(`${base(makeId)}/motion/render?${query}`, MotionRenderStateSchema.pick({ output: true }));
  if (!output?.width || !output.height) throw new MotionHttpError(404, "MP4 unavailable");
  return output;
}
