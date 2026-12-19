import { HttpUrlSchema } from "@stash/schema";
import { z } from "zod";
import { errorResponse } from "@/agent-server/errors";
import { researchWeb, saveWebAsset } from "@/agent-server/research";
import { apiRoute, badInput, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/agent/research";

const SearchBodySchema = z.object({
  action: z.literal("search").optional(),
  query: z.string().trim().min(1).max(500).optional(),
  url: HttpUrlSchema.optional(),
  sources: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).refine((v) => Boolean(v.query || v.url), { message: "give query or url" });

const SaveBodySchema = z.object({
  action: z.literal("save"),
  url: HttpUrlSchema,
  title: z.string().trim().min(1).max(200).optional(),
  boardId: z.string().min(1).max(200).nullable().optional(),
  kind: z.string().trim().min(1).max(60).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  notes: z.string().trim().max(4000).optional(),
  summary: z.string().trim().max(2000).nullable().optional(),
});

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    const raw = await readJson(req, 64 * 1024);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return badInput("expected JSON object");
    const action = (raw as Record<string, unknown>).action;
    if (action === "save") {
      const parsed = SaveBodySchema.safeParse(raw);
      if (!parsed.success) return badInput(parsed.error.issues);
      const { url, title, boardId, kind, tags, notes, summary } = parsed.data;
      const out = await saveWebAsset(scope, {
        url,
        ...(title !== undefined ? { title } : {}),
        ...(boardId ? { boardId } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(notes !== undefined ? { notes } : summary ? { notes: summary } : {}),
      });
      return Response.json(out, { status: out.deduplicated ? 200 : 201, headers: { "cache-control": "no-store" } });
    }
    const parsed = SearchBodySchema.safeParse(raw);
    if (!parsed.success) return badInput(parsed.error.issues);
    const { query, url, sources, limit } = parsed.data;
    const out = await researchWeb(scope, {
      ...(query !== undefined ? { query } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(sources !== undefined ? { sources } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return Response.json(out, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
});

export const OPTIONS = scopedOptions(path);
