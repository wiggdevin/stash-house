import { appPath } from "@stash/schema";
/**
 * Browser client for the site maker routes (Maker-D). Every answer is parsed with its schema; every refusal becomes a
 * SiteApiError with the server's own text (never a stack). 409 carries the current rev; 501/404 mean "not available".
 */
import {
  MakeResponseSchema,
  SiteExportResponseSchema,
  SitePlanResponseSchema,
  SiteReadSchema,
  SiteStateSchema,
  SiteWriteResponseSchema,
  type Make,
  type SiteBuildRequest,
  type SiteEdit,
  type SiteExportResponse,
  type SitePlan,
  type SiteRead,
  type SiteState,
  type SiteWriteOp,
  type SiteWriteResponse,
} from "@stash/schema";
import type { z } from "zod";

export class SiteApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly rev: number | null = null,
    /** The route's refusal code (`needs_rebuild`, `media_missing`, …); null for a plain error. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "SiteApiError";
  }
  /** A stale rev: a 409 without a code. A coded 409 is a refusal that a refresh does not fix (S3b-1). */
  get conflict(): boolean {
    return this.status === 409 && this.code === null;
  }
  get unavailable(): boolean {
    return this.status === 501 || this.status === 0;
  }
}

async function request<T>(url: string, schema: z.ZodType<T>, init?: { method: string; body?: unknown; headers?: Record<string, string> }, onResponse?: (res: Response) => void): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init ? { method: init.method, headers: { "content-type": "application/json", ...init.headers }, body: JSON.stringify(init.body ?? {}) } : undefined);
  } catch {
    throw new SiteApiError(0, "The app server did not answer.");
  }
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
  const { plan } = await request(`${base(makeId)}/plan`, SitePlanResponseSchema, init, (res) => {
    revision = res.headers.get("etag") ?? undefined;
  });
  return { ...plan, revision };
}

export const siteApi = {
  state: (makeId: string): Promise<SiteState> => request(base(makeId), SiteStateSchema),
  build: (makeId: string, body: SiteBuildRequest): Promise<SiteWriteResponse> => request(`${base(makeId)}/build`, SiteWriteResponseSchema, { method: "POST", body }),
  edit: (makeId: string, body: { rev: number; edits: SiteEdit[] }): Promise<SiteWriteResponse> => request(`${base(makeId)}/edit`, SiteWriteResponseSchema, { method: "POST", body }),
  /** The read projection of the current rev, filtered to one page and one fragment (S3b-2b decision 7 route). */
  read: (makeId: string, filter: { page: string; section: string }): Promise<SiteRead> =>
    request(`${base(makeId)}?${new URLSearchParams({ view: "read", page: filter.page, section: filter.section })}`, SiteReadSchema),
  /** One ordered batch at the rev the person acted on (S3b-2a route; S3b-2b frame-bar actions). */
  change: (makeId: string, body: { expectRev: number; ops: SiteWriteOp[] }): Promise<SiteWriteResponse> => request(`${base(makeId)}/change`, SiteWriteResponseSchema, { method: "POST", body }),
  restore: (makeId: string, body: { rev: number; restoreRev: number }): Promise<SiteWriteResponse> =>
    request(`${base(makeId)}/versions`, SiteWriteResponseSchema, { method: "POST", body }),
  export: (makeId: string, rev?: number): Promise<SiteExportResponse> => request(`${base(makeId)}/export`, SiteExportResponseSchema, { method: "POST", body: rev ? { rev } : {} }),
  plan: (makeId: string) => requestPlan(makeId),
  savePlan: (makeId: string, plan: SitePlan, revision?: string) => requestPlan(makeId, { plan, revision }),
  /** The make of a site frame, created on first use (POST /api/makes, Maker-B). */
  ensureMake: (input: { canvasId: string; frameId: string; title: string }): Promise<Make> =>
    request(appPath("/api/makes"), MakeResponseSchema, { method: "POST", body: { ...input, makeType: "site" } }).then((r) => r.make),
};

/** Preview URL of one page of one rev (sandboxed iframe src). */
export const previewUrl = (makeId: string, rev: number, file = "index.html") => appPath(`/makes/site/${encodeURIComponent(makeId)}/${rev}/${file}`);
