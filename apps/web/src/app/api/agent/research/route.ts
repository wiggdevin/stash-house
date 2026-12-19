import { HttpUrlSchema, ResearchResultIdSchema, ResearchSaveProvenanceSchema, ResearchSourceSelectionSchema } from "@stash/schema";
import { z } from "zod";
import { AgentHttpError, errorResponse } from "@/agent-server/errors";
import { researchWeb, saveWebAsset } from "@/agent-server/research";
import { apiRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";
import { recordAgentChange } from "../../_agent-receipt";

export const dynamic = "force-dynamic";
const path = "/api/agent/research";

const OptionalQuerySchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().trim().min(1).max(500).optional(),
);

const SearchBodySchema = z.object({
  action: z.literal("search").optional(),
  query: OptionalQuerySchema,
  url: HttpUrlSchema.optional(),
  mode: z.enum(["search", "fetch", "images"]).optional(),
  sources: ResearchSourceSelectionSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).refine((v) => Boolean(v.query || v.url), { message: "give query or url" });

const SaveBodySchema = z.object({
  action: z.literal("save"),
  url: HttpUrlSchema,
  title: z.string().trim().min(1).max(200).optional(),
  boardId: z.string().min(1).max(200).nullable().optional(),
  kind: z.enum(["image", "video", "link"]).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  notes: z.string().trim().max(4000).optional(),
  summary: z.string().trim().max(2000).nullable().optional(),
  resultId: ResearchResultIdSchema.optional(),
  provenance: ResearchSaveProvenanceSchema.optional(),
});

/** The shared bad-input body, marked permanent like every other research failure: the same request fails again. */
const badInput = (detail: unknown) => Response.json({ error: "bad input", detail, retryable: false }, { status: 400 });

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    const raw = await readJson(req, 64 * 1024);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return badInput("expected JSON object");
    const action = (raw as Record<string, unknown>).action;
    if (action === "save") {
      const parsed = SaveBodySchema.safeParse(raw);
      if (!parsed.success) return badInput(parsed.error.issues);
      const { url, title, boardId, kind, tags, notes, summary, resultId, provenance } = parsed.data;
      const out = await saveWebAsset(scope, {
        url,
        ...(title !== undefined ? { title } : {}),
        ...(boardId ? { boardId } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(notes !== undefined ? { notes } : summary ? { notes: summary } : {}),
        ...(resultId !== undefined ? { resultId } : {}),
        ...(provenance !== undefined ? { provenance } : {}),
      });
      const savedItem = out.item && typeof out.item === "object" ? (out.item as { id?: unknown; title?: unknown }) : null;
      const savedTitle = typeof savedItem?.title === "string" ? savedItem.title : url;
      if (!out.deduplicated && typeof savedItem?.id === "string") {
        recordAgentChange(req, { action: "create_item", itemId: savedItem.id }, `Saved web asset "${savedTitle}"`);
      }
      // A board save is its own change: undo must remove it even when the item already existed.
      if (out.boardId && out.saveIds?.length) {
        recordAgentChange(req, { action: "add_saves", boardId: out.boardId, saveIds: out.saveIds }, `Saved "${savedTitle}" to a board`);
      }
      return Response.json(out, { status: out.deduplicated ? 200 : 201, headers: { "cache-control": "no-store" } });
    }
    const parsed = SearchBodySchema.safeParse(raw);
    if (!parsed.success) return badInput(parsed.error.issues);
    const { query, url, mode, sources, limit } = parsed.data;
    const out = await researchWeb(scope, {
      ...(query !== undefined ? { query } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(mode !== undefined ? { mode } : {}),
      // An empty list has always meant every source.
      ...(sources?.length ? { sources } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return Response.json(out, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    // Every research failure says whether the same request may work later: true only for a busy, slow or unreachable
    // remote host; refusals, bad input and internal errors are permanent for that request.
    if (e instanceof AgentHttpError) return Response.json({ error: e.message, code: e.code, retryable: false, ...e.extra }, { status: e.status });
    const res = errorResponse(e), body = (await res.json()) as Record<string, unknown>;
    return Response.json({ ...body, retryable: false }, { status: res.status });
  }
});

export const OPTIONS = scopedOptions(path);
