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
