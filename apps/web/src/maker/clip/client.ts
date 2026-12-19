import { appPath, ApplyRecipeResponseSchema, ClipStateResponseSchema, MakeResponseSchema, RenderStateResponseSchema, type ApplyRecipeResponse, type ClipStateResponse, type ClipTimeline, type Make, type RenderStateResponse } from "@stash/schema";
import type { z } from "zod";
import { fetchJsonSchema, JSON_HEADERS } from "./ui";

export class ClipHttpError extends Error {
  constructor(readonly status: number, message: string, readonly rev: number | null = null) {
    super(message);
    this.name = "ClipHttpError";
  }
  get unavailable(): boolean { return this.status === 501 || this.status === 0; }
}

const req = <T>(url: string, schema: z.ZodType<T>, init?: RequestInit) =>
  fetchJsonSchema(url, schema, (s, m, o) => new ClipHttpError(s, m, typeof o.rev === "number" ? o.rev : null), "This part of Stash House is not available yet.", init);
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
  get: (id) => req(`${base(id)}/clip`, ClipStateResponseSchema),
  save: (id, rev, timeline) => req(`${base(id)}/clip`, ClipStateResponseSchema, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ rev, timeline }) }),
  startRender: (id, expectRev) => req(`${base(id)}/clip/render`, RenderStateResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(expectRev === undefined ? {} : { expectRev }) }),
  renderState: (id) => req(`${base(id)}/clip/render`, RenderStateResponseSchema),
  cancelRender: (id) => req(`${base(id)}/clip/render`, RenderStateResponseSchema, { method: "DELETE" }),
  applyRecipe: (id, input) => req(`${base(id)}/recipe`, ApplyRecipeResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(input) }),
  createMake: async (input) => (await req(appPath("/api/makes"), MakeResponseSchema, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ ...input, makeType: "clip" }) })).make,
};
