import { z } from "zod";
import { HttpUrlSchema } from "./user-items";

/**
 * Web research source selection and provenance.
 *
 * The canonical sources match what the research server searches today. Aliases that the server already accepted
 * stay accepted and normalize to their canonical id. An explicit selection is honored exactly; an omitted selection
 * (or an empty list at the route) means "all sources".
 */

export const RESEARCH_SOURCES = ["url", "web", "inspo", "awwwards", "21st"] as const;
export const ResearchSourceIdSchema = z.enum(RESEARCH_SOURCES);
export type ResearchSourceId = z.infer<typeof ResearchSourceIdSchema>;

export const RESEARCH_SOURCE_ALIASES: Readonly<Record<string, ResearchSourceId>> = Object.freeze(Object.assign(Object.create(null) as Record<string, ResearchSourceId>, {
  page: "url", fetch: "url",
  search: "web", images: "web",
  catalog: "inspo", local: "inspo",
  "21st.dev": "21st", twentyfirst: "21st",
}));

export const RESEARCH_SOURCE_LABELS: Readonly<Record<ResearchSourceId, string>> = {
  url: "Page", web: "Web", inspo: "Inspo catalog", awwwards: "Awwwards", "21st": "21st.dev",
};

/** Canonical id for a source name or alias, or null when it is not a known source. */
export function normalizeResearchSource(raw: string): ResearchSourceId | null {
  const key = raw.trim().toLowerCase();
  if ((RESEARCH_SOURCES as readonly string[]).includes(key)) return key as ResearchSourceId;
  return Object.hasOwn(RESEARCH_SOURCE_ALIASES, key) ? RESEARCH_SOURCE_ALIASES[key]! : null;
}

/** One source name: canonical ids and known aliases are accepted and normalized; anything else is refused. */
export const ResearchSourceSchema = z.string().trim().min(1).max(60).transform((raw, ctx) => {
  const id = normalizeResearchSource(raw);
  if (!id) {
    ctx.addIssue({ code: "custom", message: `unknown research source "${raw.slice(0, 60)}"; use one of ${RESEARCH_SOURCES.join(", ")}` });
    return z.NEVER;
  }
  return id;
});

/** Route form of a source choice: normalized, de-duplicated, in first-seen order. An empty list means all sources. */
export const ResearchSourceSelectionSchema = z.array(ResearchSourceSchema).max(20)
  .transform((ids) => [...new Set(ids)] as ResearchSourceId[]);
export type ResearchSourceSelection = ResearchSourceId[];

export const RESEARCH_SOURCE_SELECTION_MAX = RESEARCH_SOURCES.length;

/**
 * Tool and JSON input form of a selection: canonical ids only, 1 to 5, no duplicates. Plain (no transform), so it
 * serializes to JSON Schema for MCP tool inputs.
 */
export const ResearchSourceIdsInputSchema = z.array(ResearchSourceIdSchema).min(1).max(RESEARCH_SOURCE_SELECTION_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: "sources must be unique" });

export const RESEARCH_RESULT_ID_PATTERN = /^rr_[0-9a-f]{16}$/;
export const ResearchResultIdSchema = z.string().regex(RESEARCH_RESULT_ID_PATTERN);

/** Where a search result came from: attached to every result by the research server. */
export const ResearchProvenanceSchema = z.strictObject({
  source: ResearchSourceIdSchema,
  query: z.string().max(500).nullable(),
  pageUrl: HttpUrlSchema.nullable(),
  retrievedAt: z.iso.datetime(),
  /** other selected sources that returned the same URL (de-duplicated into this result) */
  alsoFoundIn: z.array(ResearchSourceIdSchema).max(RESEARCH_SOURCES.length).optional(),
});
export type ResearchProvenance = z.infer<typeof ResearchProvenanceSchema>;

/** Provenance a save request carries forward from the result it saves; the server keeps it on the saved item. */
export const ResearchSaveProvenanceSchema = z.strictObject({
  source: ResearchSourceIdSchema,
  query: z.string().trim().max(500).nullable().optional(),
  pageUrl: HttpUrlSchema.nullable().optional(),
  retrievedAt: z.iso.datetime().optional(),
  alsoFoundIn: z.array(ResearchSourceIdSchema).max(RESEARCH_SOURCES.length).optional(),
});
export type ResearchSaveProvenance = z.infer<typeof ResearchSaveProvenanceSchema>;

export const ResearchResultItemSchema = z.strictObject({
  id: ResearchResultIdSchema,
  title: z.string().max(500),
  url: HttpUrlSchema,
  source: ResearchSourceIdSchema,
  snippet: z.string().max(2000).optional(),
  imageUrl: HttpUrlSchema.optional(),
  tags: z.array(z.string().max(60)).max(30).optional(),
  /** true when save_web_asset can save this URL (a page, image or video it can fetch) */
  savable: z.boolean(),
  provenance: ResearchProvenanceSchema,
});
export type ResearchResultItem = z.infer<typeof ResearchResultItemSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Structured research on chat events
// ---------------------------------------------------------------------------------------------------------------

/** At most this many results ride on one research_web tool_result event; the reducer and the runner share the cap. */
export const RESEARCH_TOOL_RESULTS_MAX = 50;
export const RESEARCH_TOOL_WARNINGS_MAX = 20;
export const RESEARCH_TOOL_WARNING_CHARS = 300;

/**
 * Writer form of the typed payload on a successful research_web tool_result event: every row is a valid shared
 * result. The runner validates against this (or builds it with sanitizeResearchPayload) before it emits or stores.
 */
export const ResearchToolPayloadSchema = z.strictObject({
  results: z.array(ResearchResultItemSchema).max(RESEARCH_TOOL_RESULTS_MAX),
  warnings: z.array(z.string().max(RESEARCH_TOOL_WARNING_CHARS)).max(RESEARCH_TOOL_WARNINGS_MAX),
});
export type ResearchToolPayload = z.infer<typeof ResearchToolPayloadSchema>;

/**
 * Reader form, used on ChatEventSchema: tolerant, so a malformed payload becomes "no research" instead of an invalid
 * event, and rows stay unchecked here. Readers check each row with ResearchResultItemSchema and drop the bad ones.
 * Older summary-only events have no field and still parse.
 */
export const ResearchEventPayloadSchema = z.object({
  results: z.array(z.unknown()).max(RESEARCH_TOOL_RESULTS_MAX),
  warnings: z.array(z.string().max(RESEARCH_TOOL_WARNING_CHARS)).max(RESEARCH_TOOL_WARNINGS_MAX).optional(),
}).optional().catch(undefined);
export type ResearchEventPayload = z.infer<typeof ResearchEventPayloadSchema>;

/**
 * Builds a bounded payload from untrusted research output: keeps rows that match the shared result schema (dropping
 * the rest and any duplicate ids), caps results and warnings, and trims warning text. Returns null when the input is
 * not a `{ results, warnings? }` object or no row survives and there are no warnings.
 */
export function sanitizeResearchPayload(raw: unknown): ResearchToolPayload | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { results, warnings } = raw as { results?: unknown; warnings?: unknown };
  if (!Array.isArray(results)) return null;
  const seen = new Set<string>(), rows: ResearchResultItem[] = [];
  for (const r of results) {
    if (rows.length >= RESEARCH_TOOL_RESULTS_MAX) break;
    const parsed = ResearchResultItemSchema.safeParse(r);
    if (parsed.success && !seen.has(parsed.data.id)) { seen.add(parsed.data.id); rows.push(parsed.data); }
  }
  const notes = (Array.isArray(warnings) ? warnings : [])
    .filter((w): w is string => typeof w === "string" && w.trim().length > 0)
    .slice(0, RESEARCH_TOOL_WARNINGS_MAX)
    .map((w) => w.trim().slice(0, RESEARCH_TOOL_WARNING_CHARS));
  return rows.length || notes.length ? { results: rows, warnings: notes } : null;
}
