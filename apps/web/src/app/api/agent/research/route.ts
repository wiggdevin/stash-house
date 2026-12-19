import { HttpUrlSchema, ResearchResultIdSchema, ResearchSaveProvenanceSchema, ResearchSourceSelectionSchema } from "@stash/schema";
import { z } from "zod";
import { AgentHttpError, errorResponse } from "@/agent-server/errors";
import { researchWeb, saveWebAsset } from "@/agent-server/research";
import { apiRoute, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readJson } from "@/library/server/http";
import { agentChangeRefusal, agentRunIdOf, commitAgentChange, isAgentChangeRefused, type AgentChangeRefusedError } from "../../_agent-receipt";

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
/** An agent run that cannot record the save for undo (full 409, journal unavailable 503, another actor's run 403): nothing was saved. */
const refusedRun = (e: AgentChangeRefusedError) =>
  Response.json({ error: e.message, code: null, reason: e.reason, changed: false, retryable: false }, { status: e.status, headers: { "cache-control": "no-store" } });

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
      // An agent run's save commits only together with its change on the run's receipt and journal: refused here,
      // before anything is fetched, when the run cannot take a change, and again inside the commit.
      const agentRun = agentRunIdOf(req) !== null;
      if (agentRun) {
        const refused = agentChangeRefusal(req);
        if (refused) return refusedRun(refused);
      }
      const out = await saveWebAsset(scope, {
        url,
        ...(title !== undefined ? { title } : {}),
        ...(boardId ? { boardId } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(notes !== undefined ? { notes } : summary ? { notes: summary } : {}),
        ...(resultId !== undefined ? { resultId } : {}),
        ...(provenance !== undefined ? { provenance } : {}),
      }, agentRun ? { commit: (store, write, describe) => commitAgentChange(req, store, write, describe) } : {});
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
    if (isAgentChangeRefused(e)) return refusedRun(e);
    // Every research failure says whether the same request may work later: true only for a busy, slow or unreachable
    // remote host; refusals, bad input and internal errors are permanent for that request.
    if (e instanceof AgentHttpError) return Response.json({ error: e.message, code: e.code, retryable: false, ...e.extra }, { status: e.status });
    const res = errorResponse(e), body = (await res.json()) as Record<string, unknown>;
    return Response.json({ ...body, retryable: false }, { status: res.status });
  }
});

export const OPTIONS = scopedOptions(path);
