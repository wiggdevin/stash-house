import { z } from "zod";
import { HexSchema, Hex6Schema } from "../primitives";
import { MakeIdSchema } from "./makes";
import { PickSchema } from "./picks";
import { SitePagePathSchema } from "./nodes";
import { itemId, nnInt, nodeId, posInt, str, trimStr } from "./shared";
import { SiteRowsSchema } from "./site-rows";

export const SITE_SECTION_HTML_MAX = 40_000;
export const SITE_SECTIONS_MAX = 24;
export const SITE_PAGES_MAX = 6;
/** Looks kept back for checking what this run built, after the ordinary views are spent. References cannot use them. */
export const SITE_REVIEW_VIEWS = 6;
export const SITE_BUILD_MAX_BYTES = 80 * 1024 * 1024;
export const STASH_ID_PATTERN = /^s[0-9a-z]{1,15}$/;
export const SITE_ALLOWED_TAGS = [
  "section", "header", "footer", "nav", "main", "article", "aside", "div", "span", "p", "a", "h1", "h2", "h3", "h4",
  "h5", "h6", "ul", "ol", "li", "img", "video", "source", "figure", "figcaption", "blockquote", "strong", "em", "b",
  "i", "small", "br", "hr", "button", "picture",
] as const;
/** The longest class name a site keeps, such as one arbitrary value in brackets. */
export const SITE_CLASS_TOKEN_MAX = 160;
export const SITE_ALLOWED_ATTRS = [
  "class", "href", "src", "alt", "title", "width", "height", "loop", "muted", "autoplay", "playsinline", "controls", "poster",
  "aria-label", "role", "id", "popover", "popovertarget",
] as const;
export const SITE_ANCHOR_ID = /^anchor-[a-z0-9][a-z0-9-]{0,31}$/;
export const SiteModeSchema = z.enum(["static", "scroll"]);
export type SiteMode = z.infer<typeof SiteModeSchema>;
export const SiteScrollRoleSchema = z.enum(["scrub", "pin", "flow"]);
export type SiteScrollRole = z.infer<typeof SiteScrollRoleSchema>;

export type ScrollAttrRule =
  | { kind: "flag" }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "number"; min: number; max: number }
  | { kind: "numbers"; minCount: number; maxCount: number; min: number; max: number; commas?: true }
  | { kind: "hex" };

export const SCROLL_ALLOWED_ATTRS = {
  "data-sc-act": { kind: "enum", values: ["scrub", "pin", "pan", "flow"] },
  "data-sc-span": { kind: "number", min: 0.5, max: 10 },
  "data-sc-clip-map": { kind: "enum", values: ["travel"] },
  "data-sc-dwell": { kind: "number", min: 0, max: 1 },
  "data-sc-stage": { kind: "flag" },
  "data-sc-scrub": { kind: "flag" },
  "data-sc-pan": { kind: "number", min: 0, max: 10 },
  "data-sc-parallax": { kind: "number", min: -2, max: 2 },
  "data-sc-cue": { kind: "numbers", minCount: 1, maxCount: 4, min: 0, max: 1 },
  "data-sc-rise": { kind: "number", min: 0, max: 4 },
  "data-sc-kinetic": { kind: "enum", values: ["lines", "words", "chars"] },
  "data-sc-reveal": { kind: "enum", values: ["up", "down", "left", "right", "iris"] },
  "data-sc-reveal-at": { kind: "numbers", minCount: 2, maxCount: 2, min: 0, max: 1 },
  "data-sc-count": { kind: "numbers", minCount: 2, maxCount: 2, min: -1e12, max: 1e12, commas: true },
  "data-sc-count-at": { kind: "numbers", minCount: 2, maxCount: 2, min: 0, max: 1 },
  "data-sc-count-linear": { kind: "flag" },
  "data-sc-count-ms": { kind: "number", min: 0, max: 10_000 },
  "data-sc-in": { kind: "flag" },
  "data-sc-stagger": { kind: "number", min: 0, max: 2000 },
  "data-sc-drift": { kind: "hex" },
  "data-sc-tilt": { kind: "number", min: -45, max: 45 },
  "data-sc-magnet": { kind: "number", min: -1, max: 1 },
  "data-sc-spotlight": { kind: "flag" },
} as const satisfies Record<`data-sc-${string}`, ScrollAttrRule>;
export type ScrollAttrName = keyof typeof SCROLL_ALLOWED_ATTRS;

/**
 * Movement that follows the pointer, or the way a phone is turned. Pages were first stored without it, whatever their
 * description said, so a stored element keeps exactly what its page has until an edit sets it.
 */
export const SCROLL_POINTER_ATTRS = ["data-sc-tilt", "data-sc-magnet", "data-sc-spotlight"] as const satisfies readonly ScrollAttrName[];

export function scrollAttrOk(name: string, value: string): boolean {
  const rules: Readonly<Record<string, ScrollAttrRule>> = SCROLL_ALLOWED_ATTRS;
  if (!Object.hasOwn(rules, name)) return false;
  const rule = rules[name]!;
  const v = value.trim();
  // The runtime writes a count with as many decimals as it was given, and a number has 100 at most.
  const num = (t: string, min: number, max: number) => /^-?\d+(\.\d{1,100})?$/.test(t) && Number(t) >= min && Number(t) <= max;
  if (rule.kind === "flag") return v === "";
  if (rule.kind === "enum") return rule.values.includes(v);
  if (rule.kind === "number") return num(v, rule.min, rule.max);
  if (rule.kind === "hex") return /^#[0-9a-fA-F]{6}$/.test(v);
  const parts = v.split(/\s+/);
  const plain = (t: string) => (rule.commas && /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, "") : t);
  return parts.length >= rule.minCount && parts.length <= rule.maxCount && parts.every((t) => num(plain(t), rule.min, rule.max));
}

export const STASH_MEDIA_REF = /^stash:([A-Za-z0-9_:.-]{1,200})(#[A-Za-z][A-Za-z0-9-]*(\[\d+\])?)?$/;
export const SiteSectionKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
export const SITE_SECTION_ATTR = "data-stash-section";

const stashId = z.string().regex(STASH_ID_PATTERN);
const CLASS_LIMIT = `a class name has at most ${SITE_CLASS_TOKEN_MAX} characters; split a longer value over [--part:...] and var(--part)`;
/** What the sanitizer strips, said where the HTML is written: a tool's own text has no room left for it. */
const SITE_HTML_RULES = `tags kept: ${SITE_ALLOWED_TAGS.join(" ")}. svg is removed: draw with CSS or use a stash image. dl, table and details lose the tag and keep their words. ${CLASS_LIMIT}`;
const secHtml = z.string().min(1).max(SITE_SECTION_HTML_MAX).describe(`same HTML rules as a build_site section; ${CLASS_LIMIT}`);
const SEC_NAME_MAX = 80;
/** A name is only a label, so a long one is cut at a word: refusing it would throw away the HTML sent with it. */
const cutName = (name: string): string => {
  if (name.length <= SEC_NAME_MAX) return name;
  const cut = name.slice(0, SEC_NAME_MAX), space = /\s/.test(name[SEC_NAME_MAX]!) ? SEC_NAME_MAX : cut.search(/\s\S*$/);
  const kept = (space > SEC_NAME_MAX / 2 ? cut.slice(0, space) : cut.replace(/[\uD800-\uDBFF]$/, "")).trimEnd();
  return kept.replace(/[\s,;:–—-]+$/, "") || kept;
};
const secName = z.string().trim().overwrite(cutName).min(1).max(SEC_NAME_MAX);
const pageStr = str(40);
const tagStr = z.string().regex(/^[a-z][a-z0-9]{0,11}$/);
const str2048 = str(2048);

export const SiteSectionInputSchema = z.strictObject({ name: secName, html: secHtml.describe(SITE_HTML_RULES), key: SiteSectionKeySchema.optional() });
export const SiteSharedFragmentSchema = z.strictObject({ html: secHtml });
export const SitePageInputSchema = z.strictObject({
  path: SitePagePathSchema, title: trimStr(120), sections: z.array(SiteSectionInputSchema).min(1).max(SITE_SECTIONS_MAX),
});
const SiteStoredSectionSchema = SiteSectionInputSchema.extend({ anchor: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/).optional() });
const SiteStoredPageSchema = SitePageInputSchema.extend({ sections: z.array(SiteStoredSectionSchema).min(1).max(SITE_SECTIONS_MAX) });

export const SiteSpecSchema = z.strictObject({
  title: trimStr(120), lang: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en"),
  palette: z.array(HexSchema).max(12), fontItemIds: z.array(itemId).max(3),
  pages: z.array(SitePageInputSchema).min(1).max(SITE_PAGES_MAX), mode: SiteModeSchema.default("static"),
  header: SiteSharedFragmentSchema.optional(), footer: SiteSharedFragmentSchema.optional(),
});
export const SiteStoredSpecSchema = SiteSpecSchema.extend({ pages: z.array(SiteStoredPageSchema).min(1).max(SITE_PAGES_MAX) });
export type SiteSpec = z.infer<typeof SiteStoredSpecSchema>;

export function publicSiteSpec(spec: SiteSpec): SiteSpec {
  return { ...spec, pages: spec.pages.map((p) => ({ ...p, sections: p.sections.map(({ anchor: _a, ...sec }) => sec) })) };
}

export function siteBuildInputProblems(spec: Pick<SiteSpec, "pages" | "header" | "footer">): string[] {
  const out: string[] = [];
  const paths = new Set<string>();
  const keys = new Map<string, string>();
  const shared = (spec.header ? 1 : 0) + (spec.footer ? 1 : 0);
  for (const p of spec.pages) {
    if (paths.has(p.path)) out.push(`path "${p.path}" is used by two pages; give every page its own path`);
    paths.add(p.path);
  }
  for (const p of spec.pages) {
    for (const s of p.sections) {
      if (!s.key) continue;
      const first = keys.get(s.key);
      if (first === undefined) keys.set(s.key, p.path);
      else if (first === p.path) out.push(`key "${s.key}" is used twice on page "${p.path}"; every section key must be unique in the site`);
      else out.push(`key "${s.key}" is used on page "${first}" and page "${p.path}"; every section key must be unique in the site`);
    }
  }
  for (const p of spec.pages) {
    if (p.sections.length + shared > SITE_SECTIONS_MAX)
      out.push(`page "${p.path}" has ${p.sections.length + shared} sections with the shared header and footer; at most ${SITE_SECTIONS_MAX}`);
  }
  return out;
}

/** Pictures on a whole-page sheet, and how many of them one closer look may show. */
export const SITE_SHEET_STOPS_MAX = 12, SITE_CLOSE_STOPS_MAX = 4;
export const SiteFrameViewSchema = z.strictObject({
  width: z.union([z.literal(1440), z.literal(390)]).optional(),
  act: nnInt.optional(), progress: z.number().min(0).max(1).optional(), whole: z.literal(true).optional(),
  stops: z.array(z.number().int().min(1).max(SITE_SHEET_STOPS_MAX)).min(1).max(SITE_CLOSE_STOPS_MAX).optional(),
}).refine((v) => (v.act === undefined) === (v.progress === undefined), "give act and progress together")
  .refine((v) => !v.whole || v.act === undefined, "whole shows the full page, so leave out act and progress")
  .refine((v) => !v.stops || v.whole, "stops picks from the whole page, so give whole: true with it");
export type SiteFrameView = z.infer<typeof SiteFrameViewSchema>;

export const SiteEditSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("text"), run: nnInt.optional(), page: pageStr, stashId, text: str(5000) }),
  z.strictObject({ op: z.literal("attr"), page: pageStr, stashId, name: z.enum(["href", "alt"]), value: str2048 }),
]);
export type SiteEdit = z.infer<typeof SiteEditSchema>;

const SitePositionSchema = z.union([
  z.strictObject({ after: SiteSectionKeySchema }), z.strictObject({ before: SiteSectionKeySchema }),
  z.strictObject({ at: z.enum(["start", "end"]) }),
  z.strictObject({ afterLabel: SiteSectionKeySchema }), z.strictObject({ beforeLabel: SiteSectionKeySchema }),
]);
export type SitePosition = z.infer<typeof SitePositionSchema>;

const SITE_BASE_OPS = [
  ...SiteEditSchema.options,
  z.strictObject({
    op: z.literal("class"), page: pageStr, stashId,
    add: z.array(z.string()).max(16).optional().describe(CLASS_LIMIT), remove: z.array(z.string()).max(16).optional(),
  }).refine((op) => (op.add?.length ?? 0) + (op.remove?.length ?? 0) > 0, "send at least one class token"),
  z.strictObject({
    op: z.literal("palette"), colors: z.array(Hex6Schema).min(1).max(12).optional(),
    recolor: z.array(z.strictObject({ from: Hex6Schema, to: Hex6Schema })).min(1).max(24).optional(),
  }).refine((op) => op.colors !== undefined || op.recolor !== undefined, "send colors or recolor"),
  z.strictObject({ op: z.literal("media"), page: pageStr, stashId, src: str2048 }),
  z.strictObject({ op: z.literal("fonts"), itemIds: z.array(itemId).min(1).max(3) }),
  z.strictObject({
    op: z.literal("scroll"), page: SitePagePathSchema, stashId,
    name: z.enum(Object.keys(SCROLL_ALLOWED_ATTRS) as ScrollAttrName[]), value: str(256).nullable(),
  }),
  z.strictObject({ op: z.literal("remove_section"), key: SiteSectionKeySchema }),
  z.strictObject({ op: z.literal("move"), key: SiteSectionKeySchema, position: SitePositionSchema }),
  z.strictObject({ op: z.literal("remove_element"), page: pageStr, stashId }),
] as const;

export const SiteWriteOpSchema = z.discriminatedUnion("op", [
  ...SITE_BASE_OPS,
  z.strictObject({ op: z.literal("section"), key: SiteSectionKeySchema, html: secHtml, name: secName.optional() }),
  z.strictObject({ op: z.literal("insert"), page: SitePagePathSchema, html: secHtml, name: secName.optional(), label: SiteSectionKeySchema.optional(), position: SitePositionSchema }),
]);
export type SiteWriteOp = z.infer<typeof SiteWriteOpSchema>;

const htmlOrRows = (o: { html?: string; rows?: unknown }) => (o.html === undefined) !== (o.rows === undefined);
const HTML_OR_ROWS = "send html or rows, exactly one";
const SiteAgentWriteOpSchema = z.discriminatedUnion("op", [
  ...SITE_BASE_OPS,
  z.strictObject({ op: z.literal("section"), key: SiteSectionKeySchema, html: secHtml.optional(), rows: SiteRowsSchema.optional(), name: secName.optional() }).refine(htmlOrRows, HTML_OR_ROWS),
  z.strictObject({ op: z.literal("insert"), page: SitePagePathSchema, html: secHtml.optional(), rows: SiteRowsSchema.optional(), name: secName.optional(), label: SiteSectionKeySchema.optional(), position: SitePositionSchema }).refine(htmlOrRows, HTML_OR_ROWS),
]);
export type SiteAgentWriteOp = z.infer<typeof SiteAgentWriteOpSchema>;

export const SiteChangeRequestSchema = z.strictObject({ expectRev: posInt, ops: z.array(SiteWriteOpSchema).min(1).max(50) });
export type SiteChangeRequest = z.infer<typeof SiteChangeRequestSchema>;

export function allocateSiteKey(name: string, used: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "") || "section";
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
  used.add(key);
  return key;
}

export const SiteEditInputSchema = z.strictObject({ rev: posInt, edits: z.array(SiteEditSchema).min(1).max(50) });

export const SitePreviewMessageSchema = z.strictObject({
  type: z.literal("stash-site-select"), stashId,
  rect: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  text: str(5000).nullable(), tag: tagStr, editable: z.boolean(),
  href: str2048.nullable(), alt: str2048.nullable(),
  section: SiteSectionKeySchema.nullable().optional(), shared: z.enum(["header", "footer"]).nullable().optional(),
}).refine((m) => !(m.section != null && m.shared != null), { message: "a pick is in a section or in a shared part, never both" });
export type SitePreviewMessage = z.infer<typeof SitePreviewMessageSchema>;

export const SiteRegionElementSchema = z.strictObject({
  stashId, tag: tagStr, text: str(120).nullable(),
  section: SiteSectionKeySchema.nullable().optional(), shared: z.enum(["header", "footer"]).nullable().optional(),
});
export type SiteRegionElement = z.infer<typeof SiteRegionElementSchema>;

export const SitePreviewRegionMessageSchema = z.strictObject({
  type: z.literal("stash-site-region"),
  rect: z.strictObject({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }),
  viewport: z.strictObject({ width: z.number().positive(), height: z.number().positive(), scrollY: z.number().min(0) }),
  sections: z.array(SiteSectionKeySchema).max(20),
  shared: z.array(z.enum(["header", "footer"])).max(2).optional(),
  elements: z.array(SiteRegionElementSchema).max(16),
});
export type SitePreviewRegionMessage = z.infer<typeof SitePreviewRegionMessageSchema>;

export const SitePreviewKeyMessageSchema = z.strictObject({ type: z.literal("stash-site-key"), key: z.enum(["Escape", "undo", "zoom-exit"]) });
export type SitePreviewKeyMessage = z.infer<typeof SitePreviewKeyMessageSchema>;

export const SITE_READ_MAX_BYTES = 20_000;
export const SITE_READ_TEXT_MAX = 5000;
export const SITE_READ_CLASSES_MAX = 1024;
export const SITE_READ_THEME_MAX_BYTES = 2048;
const SiteReadSectionFilterSchema = z.union([SiteSectionKeySchema, z.enum(["@header", "@footer"])]);

const SiteReadElementSchema = z.strictObject({
  stashId, tag: tagStr,
  text: str(SITE_READ_TEXT_MAX).nullable().optional(), textRuns: z.array(str(SITE_READ_TEXT_MAX)).optional(),
  href: str2048.nullable(), alt: str2048.nullable().optional(),
  clipped: z.literal(true).optional(), removable: z.literal(false).optional(),
  classes: str(SITE_READ_CLASSES_MAX).optional(), classesClipped: z.literal(true).optional(),
  scroll: z.record(z.string().regex(/^data-sc-/), z.string()).optional(),
  resolved: z.strictObject({ kind: z.enum(["image", "video"]), src: z.string().regex(/^media\/m-[a-f0-9]+\.[a-z0-9]+$/) }).nullable().optional(),
  media: str2048.regex(/^stash:/).nullable().optional(),
}).refine((e) => (e.text !== undefined && e.alt !== undefined) ||
  (e.clipped && e.text === undefined && e.alt === undefined && !e.textRuns && e.classes === undefined));
export type SiteReadElement = z.infer<typeof SiteReadElementSchema>;

const SiteReadFragmentSchema = z.strictObject({
  page: SitePagePathSchema, part: z.enum(["header", "section", "footer"]),
  key: SiteSectionKeySchema.nullable(), name: str(80).nullable(),
  elements: z.array(SiteReadElementSchema), incomplete: z.literal(true).optional(),
});
export type SiteReadFragment = z.infer<typeof SiteReadFragmentSchema>;

export const SiteReadThemeSchema = z.strictObject({
  palette: z.array(HexSchema).max(12),
  fonts: z.array(z.strictObject({ itemId, role: z.enum(["display", "body", "extra"]) })).max(3),
  colors: z.array(z.strictObject({
    rgb: z.string().regex(/^#[0-9A-F]{6}$/), count: posInt,
    unverified: z.literal(true).optional(), translucent: z.literal(true).optional(),
  })).max(24),
  translucentPalette: z.array(z.number().int().min(0).max(11)).min(1).max(12).optional(),
  named: z.array(z.strictObject({
    token: z.string().min(1).max(160), count: posInt,
    places: z.array(z.strictObject({ page: SitePagePathSchema, section: SiteReadSectionFilterSchema.nullable() })).max(6),
  })).max(12),
  truncated: z.literal(true).optional(),
}).refine((t) => new TextEncoder().encode(JSON.stringify(t)).length <= SITE_READ_THEME_MAX_BYTES, `the theme record is over ${SITE_READ_THEME_MAX_BYTES} bytes`);
export type SiteReadTheme = z.infer<typeof SiteReadThemeSchema>;

const SiteReadPageSchema = z.strictObject({
  path: SitePagePathSchema, title: str(200),
  sections: z.array(z.strictObject({ key: SiteSectionKeySchema.nullable(), name: str(80) })).max(SITE_SECTIONS_MAX),
  sectionsOmitted: posInt.optional(),
});

export const SiteReadSchema = z.strictObject({
  makeId: MakeIdSchema, rev: posInt, title: str(200),
  pages: z.array(SiteReadPageSchema).max(SITE_PAGES_MAX), fragments: z.array(SiteReadFragmentSchema),
  truncated: z.literal(true).optional(), total: z.strictObject({ fragments: nnInt, elements: nnInt }).optional(),
  theme: SiteReadThemeSchema.optional(),
});
export type SiteRead = z.infer<typeof SiteReadSchema>;
export const SiteReadThemedSchema = SiteReadSchema.extend({ theme: SiteReadThemeSchema });
export type SiteReadThemed = z.infer<typeof SiteReadThemedSchema>;

export const SiteReadQuerySchema = z.strictObject({
  view: z.literal("read"), page: SitePagePathSchema.optional(),
  section: SiteReadSectionFilterSchema.optional(), stashId: stashId.optional(),
});
export type SiteReadQuery = z.infer<typeof SiteReadQuerySchema>;

export const SITE_DIRECTION_REFS_MAX = 500;
export const SITE_DIRECTION_SKIP_MAX = 80;
export const SITE_DIRECTION_TYPE_MAX = 60;
export const SITE_DIRECTION_PATTERN_MAX = 120;
export const SITE_DIRECTION_PATTERNS_MIN = 3;
export const SITE_DIRECTION_SEQUENCE_MAX = 200;
const dirCap = (field: string, cap: number, limit: number, desc: string, trim = true) =>
  (trim ? z.string().trim().min(1) : z.string())
    .max(cap, { error: (i) => `${field} is ${String(i.input ?? "").trim().length} characters; at most ${limit}` })
    .describe(desc);

const SiteDirectionTakeSchema = z.enum(["palette", "type", "layout", "imagery", "mood"]);
const SiteDirectionRefSchema = z.strictObject({
  itemId,
  sequence: z.array(itemId).min(2).max(SITE_DIRECTION_SEQUENCE_MAX).optional(),
  takes: z.array(SiteDirectionTakeSchema).max(SiteDirectionTakeSchema.options.length).optional(),
  skip: dirCap("skip", 200, SITE_DIRECTION_SKIP_MAX, `a reason of at most ${SITE_DIRECTION_SKIP_MAX} characters`, false).optional(),
}).superRefine((r, c) => {
  const takes = (r.takes?.length ?? 0) > 0;
  if (r.skip !== undefined) {
    const why = r.skip.trim();
    if (why.length < 1) c.addIssue({ code: "custom", path: ["skip"], message: `skip needs a reason of 1 to ${SITE_DIRECTION_SKIP_MAX} characters (got ${why.length})` });
    if (takes) c.addIssue({ code: "custom", path: ["skip"], message: "a ref has takes or skip, never both" });
  } else if (!takes) c.addIssue({ code: "custom", path: ["takes"], message: "a ref needs takes (at least one) or skip with a reason" });
});

const SiteDirectionSchema = z.strictObject({
  refs: z.array(SiteDirectionRefSchema)
    .max(2000, { error: (i) => `direction.refs has ${Array.isArray(i.input) ? i.input.length : 0} entries; at most ${SITE_DIRECTION_REFS_MAX}` })
    .describe(`at most ${SITE_DIRECTION_REFS_MAX} unique references, selected or, with nothing selected, on this canvas`),
  palette: z.strictObject({ source: z.enum(["derived", "exact", "given", "default"]), from: itemId.optional() }),
  typePair: z.strictObject({
    display: dirCap("display", 1000, SITE_DIRECTION_TYPE_MAX, `at most ${SITE_DIRECTION_TYPE_MAX} characters`),
    body: dirCap("body", 1000, SITE_DIRECTION_TYPE_MAX, `at most ${SITE_DIRECTION_TYPE_MAX} characters`),
  }),
  spacing: z.enum(["tight", "regular", "airy"]),
  sections: z.array(z.strictObject({
    key: SiteSectionKeySchema,
    pattern: dirCap("pattern", 1000, SITE_DIRECTION_PATTERN_MAX, `layout pattern, at most ${SITE_DIRECTION_PATTERN_MAX} characters`),
  })).min(1).max(SITE_PAGES_MAX * SITE_SECTIONS_MAX),
});

export const SITE_MAKER_TOOL_INPUTS = {
  build_site: z.strictObject({
    frameId: nodeId.optional(), app: z.boolean().optional().describe("a phone app: each page is one iPhone screen, all shown on the canvas"), title: trimStr(120), pages: z.array(SitePageInputSchema).min(1).max(SITE_PAGES_MAX),
    palette: z.array(HexSchema).max(12).optional(), fontItemIds: z.array(itemId).max(3).optional(),
    mode: SiteModeSchema.optional(), header: SiteSharedFragmentSchema.optional(),
    footer: SiteSharedFragmentSchema.optional(), direction: SiteDirectionSchema.optional(),
  }),
  edit_site: z.strictObject({ makeId: MakeIdSchema, rev: posInt, edits: z.array(SiteEditSchema).min(1).max(50) }),
  rebuild_site_section: z.strictObject({ makeId: MakeIdSchema, rev: posInt, key: SiteSectionKeySchema, html: secHtml, name: secName.optional() }),
  read_site: z.strictObject({ frameId: nodeId, page: SitePagePathSchema.optional(), section: SiteReadSectionFilterSchema.optional(), stashId: stashId.optional() }),
  change_site: z.strictObject({ frameId: nodeId, expectRev: posInt, ops: z.array(SiteAgentWriteOpSchema).min(1).max(50) }),
  duplicate_site: z.strictObject({ frameId: nodeId, title: trimStr(200).optional() }),
} as const;
export const SITE_MAKER_PENDING: readonly (keyof typeof SITE_MAKER_TOOL_INPUTS)[] = [];

export const SITE_MEDIA_MAX = 60;
export const SITE_FONT_FILES_MAX = 12;

export const SiteBuildRequestSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("spec"), spec: SiteSpecSchema, expectRev: nnInt.optional() }),
  z.strictObject({ source: z.literal("canvas"), title: trimStr(120).optional(), expectRev: nnInt.optional() }),
]);
export type SiteBuildRequest = z.infer<typeof SiteBuildRequestSchema>;

export const SitePageInfoSchema = z.object({ path: z.string(), title: z.string(), file: z.string() });
export type SitePageInfo = z.infer<typeof SitePageInfoSchema>;
export const SiteVersionKindSchema = z.enum(["build", "edit", "restore", "section"]);
export const SiteVersionSchema = z.object({
  rev: posInt, kind: SiteVersionKindSchema,
  copiedFrom: z.strictObject({ makeId: MakeIdSchema, rev: posInt }).optional(),
  createdAt: z.string(), note: str(200), pages: z.array(SitePageInfoSchema),
  bytes: nnInt, fromRev: posInt.nullable(), warnings: z.array(str(300)).max(50),
  source: z.enum(["spec", "canvas"]).nullable().default(null), specSync: z.boolean().optional(),
});
export type SiteVersion = z.infer<typeof SiteVersionSchema>;

export const SITE_NEEDS_REBUILD = {
  message: "This version cannot be edited in place",
  action: "Rebuild from the stored description",
  detail: "Rebuilding draws the whole site again from its stored description and replaces the hand edits of this version.",
} as const;

type CountVersion = Pick<SiteVersion, "rev" | "kind" | "fromRev">;
export function walkTargetedChanges(rev: number, lookup: (rev: number) => CountVersion | undefined): number | null {
  if (rev === 0) return 0;
  let count = 0;
  let r = rev;
  for (let i = 0; i < 500 && r > 0; i++) {
    const v = lookup(r);
    if (!v || v.rev !== r) return null;
    if (v.kind === "build") return count;
    if (v.kind === "restore") {
      if (!Number.isInteger(v.fromRev) || v.fromRev! < 1 || v.fromRev! >= r) return null;
      r = v.fromRev!;
    } else if (v.kind === "edit" || v.kind === "section") {
      count++;
      r--;
    } else return null;
  }
  return null;
}
export function targetedChangesSinceBuild(versions: readonly CountVersion[], rev: number): number | null {
  const byRev = new Map(versions.map((v) => [v.rev, v]));
  return walkTargetedChanges(rev, (r) => byRev.get(r));
}

export const SITE_SPEC_KEPT_WARNINGS = [
  "This version predates stored provenance; the current spec and sources were kept.",
  "This version has no stored spec; the current spec was kept.",
] as const;

export const SiteStateSchema = z.object({
  makeId: MakeIdSchema, title: z.string(), canvasId: z.string(), frameId: z.string(), rev: nnInt,
  pages: z.array(SitePageInfoSchema), versions: z.array(SiteVersionSchema), spec: SiteSpecSchema.nullable(),
  lastExport: z.object({ rev: posInt, folder: z.string(), files: z.number().int(), bytes: z.number().int() }).nullable(),
});
export type SiteState = z.infer<typeof SiteStateSchema>;

export const SiteSectionRebuildInputSchema = z.strictObject({ rev: posInt, key: SiteSectionKeySchema, html: secHtml, name: secName.optional() });
export type SiteSectionRebuildInput = z.infer<typeof SiteSectionRebuildInputSchema>;

export const SITE_SECTION_TYPES: readonly { id: "hero" | "features" | "gallery" | "text" | "quote" | "cta" | "footer"; label: string }[] = [
  { id: "hero", label: "Hero" }, { id: "features", label: "Features" }, { id: "gallery", label: "Gallery / work" },
  { id: "text", label: "Text" }, { id: "quote", label: "Testimonial / quote" }, { id: "cta", label: "Call to action" },
  { id: "footer", label: "Footer" },
];
export const SiteSectionTypeSchema = z.enum(["hero", "features", "gallery", "text", "quote", "cta", "footer"]);
export type SiteSectionType = z.infer<typeof SiteSectionTypeSchema>;
export const SITE_PLAN_REFS_MAX = 8;
export const SITE_PLAN_BRIEF_MAX = 280;

export const SitePlanSectionSchema = z.strictObject({
  key: SiteSectionKeySchema, type: SiteSectionTypeSchema, name: trimStr(SEC_NAME_MAX),
  brief: str(SITE_PLAN_BRIEF_MAX).default(""), refs: z.array(PickSchema).max(SITE_PLAN_REFS_MAX).default([]),
  scrollRole: SiteScrollRoleSchema.optional(),
});
export type SitePlanSection = z.infer<typeof SitePlanSectionSchema>;

export const SitePlanSchema = z.strictObject({
  sections: z.array(SitePlanSectionSchema).max(SITE_SECTIONS_MAX).default([]),
  palette: z.strictObject({ itemId: itemId.nullable(), title: str(120), hexes: z.array(HexSchema).max(12) }).nullable().default(null),
  fontItemIds: z.array(itemId).max(3).default([]),
  mode: SiteModeSchema.default("static"),
});
export type SitePlan = z.infer<typeof SitePlanSchema>;
export const SitePlanResponseSchema = z.object({ plan: SitePlanSchema });

export const SiteWriteResponseSchema = z.object({ state: SiteStateSchema, version: SiteVersionSchema, unchanged: z.boolean().optional() });
export type SiteWriteResponse = z.infer<typeof SiteWriteResponseSchema>;

export const SiteDuplicateRequestSchema = z.strictObject({});
export type SiteDuplicateRequest = z.infer<typeof SiteDuplicateRequestSchema>;
export const SiteDuplicateResponseSchema = SiteWriteResponseSchema.extend({ sourceRev: posInt });
export type SiteDuplicateResponse = z.infer<typeof SiteDuplicateResponseSchema>;

export const SiteRestoreInputSchema = z.strictObject({ rev: posInt, restoreRev: posInt });
export const SiteExportInputSchema = z.strictObject({ rev: posInt.optional() });
export const SiteExportResponseSchema = z.object({ rev: posInt, folder: z.string(), files: z.array(z.string()), bytes: nnInt });
export type SiteExportResponse = z.infer<typeof SiteExportResponseSchema>;

export const SiteHostMessageSchema = z.strictObject({ type: z.literal("stash-site-highlight"), stashId: stashId.nullable() });
