import {
  appPath, MakeResponseSchema, SiteExportResponseSchema, SitePlanResponseSchema, SiteReadSchema, SiteStateSchema, SiteWriteResponseSchema,
  type Make, type SiteBuildRequest, type SiteEdit, type SiteExportResponse, type SitePlan, type SiteRead, type SiteState, type SiteWriteOp, type SiteWriteResponse,
} from "@stash/schema";
import type { z } from "zod";

export class SiteApiError extends Error {
  constructor(readonly status: number, message: string, readonly rev: number | null = null, readonly code: string | null = null) {
    super(message);
    this.name = "SiteApiError";
  }
  get conflict(): boolean { return this.status === 409 && this.code === null; }
  get unavailable(): boolean { return this.status === 501 || this.status === 0; }
}

async function request<T>(url: string, schema: z.ZodType<T>, init?: { method: string; body?: unknown; headers?: Record<string, string> }, onResponse?: (res: Response) => void): Promise<T> {
  let res: Response;
  try { res = await fetch(url, init ? { method: init.method, headers: { "content-type": "application/json", ...init.headers }, body: JSON.stringify(init.body ?? {}) } : undefined); }
  catch { throw new SiteApiError(0, "The app server did not answer."); }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const fallback = res.status === 501 ? "This is not available yet." : `Request failed (HTTP ${res.status}).`;
    throw new SiteApiError(res.status, typeof o.error === "string" && o.error ? o.error : fallback, typeof o.rev === "number" ? o.rev : null, typeof o.code === "string" ? o.code : null);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new SiteApiError(500, "The server sent an answer this page cannot read.");
  onResponse?.(res);
  return parsed.data;
}

const base = (makeId: string) => appPath(`/api/makes/${encodeURIComponent(makeId)}/site`);
export type VersionedPlan = SitePlan & { revision?: string };

async function requestPlan(makeId: string, write?: { plan: SitePlan; revision?: string }): Promise<VersionedPlan> {
  let revision: string | undefined;
  const init = write ? { method: "PUT", body: write.plan, headers: write.revision ? { "if-match": write.revision } : undefined } : undefined;
  const { plan } = await request(`${base(makeId)}/plan`, SitePlanResponseSchema, init, (res) => { revision = res.headers.get("etag") ?? undefined; });
  return { ...plan, revision };
}

export const siteApi = {
  state: (makeId: string): Promise<SiteState> => request(base(makeId), SiteStateSchema),
  build: (makeId: string, body: SiteBuildRequest): Promise<SiteWriteResponse> => request(`${base(makeId)}/build`, SiteWriteResponseSchema, { method: "POST", body }),
  edit: (makeId: string, body: { rev: number; edits: SiteEdit[] }): Promise<SiteWriteResponse> => request(`${base(makeId)}/edit`, SiteWriteResponseSchema, { method: "POST", body }),
  read: (makeId: string, filter: { page: string; section: string }): Promise<SiteRead> => request(`${base(makeId)}?${new URLSearchParams({ view: "read", page: filter.page, section: filter.section })}`, SiteReadSchema),
  change: (makeId: string, body: { expectRev: number; ops: SiteWriteOp[] }): Promise<SiteWriteResponse> => request(`${base(makeId)}/change`, SiteWriteResponseSchema, { method: "POST", body }),
  restore: (makeId: string, body: { rev: number; restoreRev: number }): Promise<SiteWriteResponse> => request(`${base(makeId)}/versions`, SiteWriteResponseSchema, { method: "POST", body }),
  export: (makeId: string, rev?: number): Promise<SiteExportResponse> => request(`${base(makeId)}/export`, SiteExportResponseSchema, { method: "POST", body: rev ? { rev } : {} }),
  plan: (makeId: string) => requestPlan(makeId),
  savePlan: (makeId: string, plan: SitePlan, revision?: string) => requestPlan(makeId, { plan, revision }),
  ensureMake: (input: { canvasId: string; frameId: string; title: string }): Promise<Make> => request(appPath("/api/makes"), MakeResponseSchema, { method: "POST", body: { ...input, makeType: "site" } }).then((r) => r.make),
};

export const previewUrl = (makeId: string, rev: number, file = "index.html") => appPath(`/makes/site/${encodeURIComponent(makeId)}/${rev}/${file}`);
