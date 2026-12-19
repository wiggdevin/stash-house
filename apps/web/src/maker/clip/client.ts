import { appPath, ApplyRecipeResponseSchema, ClipStateResponseSchema, MakeResponseSchema, RenderStateResponseSchema, type ApplyRecipeResponse, type ClipStateResponse, type ClipTimeline, type Make, type RenderStateResponse } from "@stash/schema";
import type { z } from "zod";
import { fetchJsonSchema, JSON_HEADERS } from "./ui";

export class ClipHttpError extends Error {
  constructor(readonly status: number, message: string, readonly rev: number | null = null) { super(message); this.name = "ClipHttpError"; }
  get unavailable(): boolean { return this.status === 501 || this.status === 0; }
}

const req = <T>(url: string, schema: z.ZodType<T>, init?: RequestInit) =>
  fetchJsonSchema(url, schema, (s, m, o) => new ClipHttpError(s, m, typeof o.rev === "number" ? o.rev : null), "This part of Stash House is not available yet.", init);
const post = <T>(url: string, schema: z.ZodType<T>, body: unknown, method = "POST") => req(url, schema, { method, headers: JSON_HEADERS, body: JSON.stringify(body) });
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
  save: (id, rev, timeline) => post(`${base(id)}/clip`, ClipStateResponseSchema, { rev, timeline }, "PUT"),
  startRender: (id, expectRev) => post(`${base(id)}/clip/render`, RenderStateResponseSchema, expectRev === undefined ? {} : { expectRev }),
  renderState: (id) => req(`${base(id)}/clip/render`, RenderStateResponseSchema),
  cancelRender: (id) => req(`${base(id)}/clip/render`, RenderStateResponseSchema, { method: "DELETE" }),
  applyRecipe: (id, input) => post(`${base(id)}/recipe`, ApplyRecipeResponseSchema, input),
  createMake: async (input) => (await post(appPath("/api/makes"), MakeResponseSchema, { ...input, makeType: "clip" })).make,
};
