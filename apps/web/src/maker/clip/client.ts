import { appPath } from "@stash/schema";
/**
 * Browser client for the clip routes (Maker-E). Every response is parsed with its @stash/schema schema; every error is a
 * ClipHttpError with the server's text (never a stack), its status, and the current rev on a 409.
 */
import {
  ApplyRecipeResponseSchema,
  ClipStateResponseSchema,
  MakeResponseSchema,
  RenderStateResponseSchema,
  type ApplyRecipeResponse,
  type ClipStateResponse,
  type ClipTimeline,
  type Make,
  type RenderStateResponse,
} from "@stash/schema";
import type { z } from "zod";

export class ClipHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The make's current rev, sent with a 409. */
    readonly rev: number | null = null,
  ) {
    super(message);
    this.name = "ClipHttpError";
  }
  /** Route not built in this build (scaffold 501) or not reachable. */
  get unavailable(): boolean {
    return this.status === 501 || this.status === 0;
  }
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

async function request<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store", ...init });
  } catch {
    throw new ClipHttpError(0, "Stash House is not reachable. Check that the app is running.");
  }
  const body: unknown = await res.json().catch(() => null);
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (!res.ok) {
    const fallback = res.status === 501 ? "This part of Stash House is not available yet." : `Request failed (HTTP ${res.status}).`;
    throw new ClipHttpError(res.status, typeof o.error === "string" && o.error ? o.error : fallback, typeof o.rev === "number" ? o.rev : null);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ClipHttpError(res.status, "The server answered in an unexpected shape.");
  return parsed.data;
}

const base = (makeId: string) => appPath(`/api/makes/${encodeURIComponent(makeId)}`);

export interface ClipApi {
  get(makeId: string): Promise<ClipStateResponse>;
  save(makeId: string, rev: number, timeline: ClipTimeline): Promise<ClipStateResponse>;
  startRender(makeId: string, expectRev?: number): Promise<RenderStateResponse>;
  renderState(makeId: string): Promise<RenderStateResponse>;
  cancelRender(makeId: string): Promise<RenderStateResponse>;
  applyRecipe(makeId: string, input: { itemId: string; rev: number; dryRun: boolean }): Promise<ApplyRecipeResponse>;
  createMake(input: { canvasId: string; frameId: string; title: string }): Promise<Make>;
}

export const clipApi: ClipApi = {
  get: (makeId) => request(`${base(makeId)}/clip`, ClipStateResponseSchema),
  save: (makeId, rev, timeline) => request(`${base(makeId)}/clip`, ClipStateResponseSchema, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ rev, timeline }) }),
  startRender: (makeId, expectRev) => request(`${base(makeId)}/clip/render`, RenderStateResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(expectRev === undefined ? {} : { expectRev }) }),
  renderState: (makeId) => request(`${base(makeId)}/clip/render`, RenderStateResponseSchema),
  cancelRender: (makeId) => request(`${base(makeId)}/clip/render`, RenderStateResponseSchema, { method: "DELETE" }),
  applyRecipe: (makeId, input) => request(`${base(makeId)}/recipe`, ApplyRecipeResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(input) }),
  createMake: async (input) =>
    (await request(appPath("/api/makes"), MakeResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ ...input, makeType: "clip" }) })).make,
};
