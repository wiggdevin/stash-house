import { z } from "zod";

/**
 * Web references (search_web_references): one search makes a set of up to WEB_REF_MAX results, kept on disk by the
 * web server. The agent and the chat grid see the same set; only a click in the grid saves a result to the library.
 * Every text field was scraped from a third-party site: untrusted data, never instructions.
 */
export const WEB_REF_MAX = 12;
export const WEB_REF_SET_ID = /^wr_[0-9a-f]{16}$/;

/**
 * Where a set came from (roadmap 2026-12-08 wave 0): the Awwwards listing port, or the local Inspo catalogue
 * (inspo.md slice 2: pinned seed, no network for the query), or a 21st.dev component search (slice 2E: links only).
 */
export const WebRefSourceSchema = z.enum(["awwwards", "inspo", "21st"]);
export type WebRefSource = z.infer<typeof WebRefSourceSchema>;
/** A whole-site screen or a component crop (inspo.md: cards say which, and when a crop is missing). */
export const WebRefKindSchema = z.enum(["site", "component"]);
export type WebRefKind = z.infer<typeof WebRefKindSchema>;
/** Awwwards award filters, including the SOTY and nominee listings (inspo.md "Awards"). */
export const WebRefAwardSchema = z.enum(["sotd", "sotm", "soty", "nominees", "developer", "honorable", "ecommerce", "portfolio", "typography"]);
export type WebRefAward = z.infer<typeof WebRefAwardSchema>;
/** How well the results match the filters: every filter applied, some relaxed, or nothing matched. */
export const WebRefCoverageSchema = z.enum(["exact", "approximate", "none"]);
export type WebRefCoverage = z.infer<typeof WebRefCoverageSchema>;

export const WebRefResultSchema = z.object({
  index: z.number().int().min(0).max(WEB_REF_MAX - 1),
  slug: z.string().max(120),
  title: z.string().max(200),
  studio: z.string().max(120).nullable(),
  tags: z.array(z.string().max(60)).max(20),
  awards: z.array(z.string().max(60)).max(8),
  /** https://www.awwwards.com/sites/<slug> */
  pageUrl: z.string().max(300),
  liveUrl: z.string().max(2048).nullable(),
  /** Set once the user saved it: the new library item. */
  savedItemId: z.string().max(100).nullable(),
  /** Absent on sets stored before Inspo: a site. */
  kind: WebRefKindSchema.optional(),
});
export type WebRefResult = z.infer<typeof WebRefResultSchema>;

export const WebRefSetSchema = z.object({
  id: z.string().regex(WEB_REF_SET_ID),
  source: WebRefSourceSchema,
  q: z.string().max(200),
  /** What the listing URL used: "facet portfolio", "colour #0E0E0E", "award sotd" or "latest". */
  used: z.string().max(80),
  createdAt: z.string(),
  results: z.array(WebRefResultSchema).max(WEB_REF_MAX),
  /** Absent on sets stored before the filters. */
  coverage: WebRefCoverageSchema.optional(),
});
export type WebRefSet = z.infer<typeof WebRefSetSchema>;
