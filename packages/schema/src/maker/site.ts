import { z } from "zod";
import { HexSchema, Hex6Schema } from "../primitives";
import { MakeIdSchema } from "./makes";
import { PickSchema } from "./picks";
import { SitePagePathSchema } from "./nodes";
import { itemId, nodeId } from "./shared";
import { SiteRowsSchema } from "./site-rows";

/**
 * Maker-D: website maker. A site is static HTML + Tailwind CSS compiled at build time. No client scripts in a static-mode
 * site; a scroll-mode site gets only the vendored scrollcraft runtime (SiteModeSchema below).
 * Every element carries data-stash-id. Text edits go through parse5; each edit is one new version with a rev check.
 */

/** Largest HTML fragment per section and sections per page. */
export const SITE_SECTION_HTML_MAX = 40_000;
export const SITE_SECTIONS_MAX = 24;
export const SITE_PAGES_MAX = 6;
/** One review and one verification after the ordinary image budget is spent. */
export const SITE_REVIEW_VIEWS = 2;
/** Largest built site folder (HTML, CSS, copied media). */
export const SITE_BUILD_MAX_BYTES = 80 * 1024 * 1024;
export const STASH_ID_PATTERN = /^s[0-9a-z]{1,15}$/;

/** Elements and attributes a section fragment may use; everything else is dropped by the sanitizer. */
export const SITE_ALLOWED_TAGS = [
  "section", "header", "footer", "nav", "main", "article", "aside", "div", "span", "p", "a", "h1", "h2", "h3", "h4",
  "h5", "h6", "ul", "ol", "li", "img", "video", "source", "figure", "figcaption", "blockquote", "strong", "em", "b",
  "i", "small", "br", "hr", "button", "picture",
] as const;
/** W5-E5: `popover` (div, value auto) and `popovertarget` (button, one anchor id on the page): open and close with no script. */
export const SITE_ALLOWED_ATTRS = ["class", "href", "src", "alt", "title", "width", "height", "loop", "muted", "autoplay", "playsinline", "poster", "aria-label", "role", "id", "popover", "popovertarget"] as const;
/**
 * An author `id` is kept only in this namespace (S3a-1 decision 5): in-page link targets. Builder ids (section
 * wrappers: a slug of the section name or `section-N`) never start with `anchor-`, so the two never meet.
 */
export const SITE_ANCHOR_ID = /^anchor-[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * Site mode (roadmap 2026-12-08 "Settled design" 8). "static": no client scripts in the output (unchanged).
 * "scroll": the builder adds the vendored, hash-pinned scrollcraft runtime (packages/maker/src/site/runtime) and the
 * sanitizer also keeps the SCROLL_ALLOWED_ATTRS below. The agent never writes JavaScript.
 */
export const SiteModeSchema = z.enum(["static", "scroll"]);
export type SiteMode = z.infer<typeof SiteModeSchema>;
/** The act a scroll-site section plays (apps/web/src/maker/site/from-canvas.ts `scrollRole`). */
export const SiteScrollRoleSchema = z.enum(["scrub", "pin", "flow"]);
export type SiteScrollRole = z.infer<typeof SiteScrollRoleSchema>;

/** How one scroll attribute's value is checked. */
export type ScrollAttrRule =
  | { kind: "flag" }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "number"; min: number; max: number }
  | { kind: "numbers"; minCount: number; maxCount: number; min: number; max: number; commas?: true }
  | { kind: "hex" };

/**
 * `data-sc-*` attributes a scroll-mode fragment may carry (scrollcraft v0.3.1 header), each with its value rule.
 * Left out on purpose: every attribute that names a URL (`data-sc-sequence`, `data-sc-src`, `data-sc-src-mobile`) and
 * the worldflight page mode, which needs them. Media still comes only through `stash:` refs on src.
 */
export const SCROLL_ALLOWED_ATTRS = {
  "data-sc-act": { kind: "enum", values: ["scrub", "pin", "pan", "flow"] },
  "data-sc-span": { kind: "number", min: 0.5, max: 10 },
  "data-sc-clip-map": { kind: "enum", values: ["travel"] },
  "data-sc-dwell": { kind: "number", min: 0, max: 1 },
  "data-sc-stage": { kind: "flag" },
  "data-sc-scrub": { kind: "flag" },
  "data-sc-pan": { kind: "number", min: 0, max: 10 },
  "data-sc-parallax": { kind: "number", min: -2, max: 2 },
  // from [to [rampIn [rampOut]]] (scrollcraft.js cues).
  "data-sc-cue": { kind: "numbers", minCount: 1, maxCount: 4, min: 0, max: 1 },
  "data-sc-rise": { kind: "number", min: 0, max: 4 },
  "data-sc-kinetic": { kind: "enum", values: ["lines", "words", "chars"] },
  "data-sc-reveal": { kind: "enum", values: ["up", "down", "left", "right", "iris"] },
  "data-sc-reveal-at": { kind: "numbers", minCount: 2, maxCount: 2, min: 0, max: 1 },
  // The runtime strips thousands separators and renders the target as written ("0 3,500").
  "data-sc-count": { kind: "numbers", minCount: 2, maxCount: 2, min: -1e12, max: 1e12, commas: true },
  "data-sc-count-at": { kind: "numbers", minCount: 2, maxCount: 2, min: 0, max: 1 },
  "data-sc-count-linear": { kind: "flag" },
  "data-sc-count-ms": { kind: "number", min: 0, max: 10_000 },
  "data-sc-in": { kind: "flag" },
  "data-sc-stagger": { kind: "number", min: 0, max: 2000 },
  "data-sc-drift": { kind: "hex" },
} as const satisfies Record<`data-sc-${string}`, ScrollAttrRule>;
export type ScrollAttrName = keyof typeof SCROLL_ALLOWED_ATTRS;

/** True when `name` is an allowed scroll attribute and `value` passes its rule. */
export function scrollAttrOk(name: string, value: string): boolean {
  if (!Object.hasOwn(SCROLL_ALLOWED_ATTRS, name)) return false;
  const rule: ScrollAttrRule = SCROLL_ALLOWED_ATTRS[name as ScrollAttrName];
  const v = value.trim();
  const num = (t: string, min: number, max: number) => /^-?\d+(\.\d+)?$/.test(t) && Number(t) >= min && Number(t) <= max;
  switch (rule.kind) {
    case "flag":
      return v === "";
    case "enum":
      return rule.values.includes(v);
    case "number":
      return num(v, rule.min, rule.max);
    case "numbers": {
      const parts = v.split(/\s+/);
      const plain = (t: string) => (rule.commas && /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, "") : t);
      return parts.length >= rule.minCount && parts.length <= rule.maxCount && parts.every((t) => num(plain(t), rule.min, rule.max));
    }
    case "hex":
      return /^#[0-9a-fA-F]{6}$/.test(v);
  }
}

/** Media in a fragment: `stash:<itemId>` or `stash:<itemId>#<part>`; the builder copies the local file into the site. */
export const STASH_MEDIA_REF = /^stash:([A-Za-z0-9_:.-]{1,200})(#[A-Za-z][A-Za-z0-9-]*(\[\d+\])?)?$/;

/** A section's key in a site plan: the builder marks the section root with it, so one section can be rebuilt alone. */
export const SiteSectionKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
/** Attribute the builder puts on each keyed section root (never accepted from fragment HTML: not in the allowlist). */
export const SITE_SECTION_ATTR = "data-stash-section";

export const SiteSectionInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  /** Tailwind-classed HTML fragment. Data only: sanitized with the allowlists above. */
  html: z.string().min(1).max(SITE_SECTION_HTML_MAX),
  /** The plan section this one builds (rebuild_site_section finds it by this key). */
  key: SiteSectionKeySchema.optional(),
});

/** The shared header or footer of a multi-page site: one fragment, sanitized like a section, on every page. */
export const SiteSharedFragmentSchema = z.strictObject({ html: z.string().min(1).max(SITE_SECTION_HTML_MAX) });

export const SitePageInputSchema = z.strictObject({
  /** "index" or a slug. */
  path: SitePagePathSchema,
  title: z.string().trim().min(1).max(120),
  sections: z.array(SiteSectionInputSchema).min(1).max(SITE_SECTIONS_MAX),
});

/**
 * A stored section (S3b-1 decision 3): the input fields plus the builder's `anchor`, the wrapper id the section keeps
 * when its name or html changes. Builder-only: kept in make.spec and provenance (SiteStoredSpecSchema), never in a
 * request or a response (SiteSpecSchema stays strict, fix batch WARN 8).
 */
export const SiteStoredSectionSchema = SiteSectionInputSchema.extend({ anchor: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/).optional() });
export const SiteStoredPageSchema = SitePageInputSchema.extend({ sections: z.array(SiteStoredSectionSchema).min(1).max(SITE_SECTIONS_MAX) });

/** A site's description as requests and responses carry it (build input, state): no builder fields. */
export const SiteSpecSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  lang: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en"),
  palette: z.array(HexSchema).max(12),
  fontItemIds: z.array(itemId).max(3),
  pages: z.array(SitePageInputSchema).min(1).max(SITE_PAGES_MAX),
  /** Absent on specs stored before scroll sites: static. */
  mode: SiteModeSchema.default("static"),
  /** Shared header and footer, written on every page (absent on single-fragment and older specs). */
  header: SiteSharedFragmentSchema.optional(),
  footer: SiteSharedFragmentSchema.optional(),
});
/** Stored in make.spec and in each rev's provenance: the public spec plus the builder's section anchors. */
export const SiteStoredSpecSchema = SiteSpecSchema.extend({ pages: z.array(SiteStoredPageSchema).min(1).max(SITE_PAGES_MAX) });
/** The stored form; a public spec is one without anchors. */
export type SiteSpec = z.infer<typeof SiteStoredSpecSchema>;

/** The spec as a response carries it: every builder anchor removed (fix batch, WARN 8). */
export function publicSiteSpec(spec: SiteSpec): SiteSpec {
  return { ...spec, pages: spec.pages.map((p) => ({ ...p, sections: p.sections.map(({ anchor: _anchor, ...sec }) => sec) })) };
}

/**
 * Checks for NEW build input only (S3a-1 decision 4): unique paths, site-unique section keys, and at most
 * SITE_SECTIONS_MAX sections per page counting the shared header and footer. Never a refinement of SiteSpecSchema:
 * stored specs, restores and exports keep parsing as they did (decision 1). Returns plain refusal lines, or [].
 */
export function siteBuildInputProblems(spec: Pick<SiteSpec, "pages" | "header" | "footer">): string[] {
  const out: string[] = [];
  const paths = new Set<string>();
  for (const p of spec.pages) {
    if (paths.has(p.path)) out.push(`path "${p.path}" is used by two pages; give every page its own path`);
    paths.add(p.path);
  }
  const keys = new Map<string, string>();
  for (const p of spec.pages)
    for (const s of p.sections) {
      if (!s.key) continue;
      const first = keys.get(s.key);
      if (first === undefined) keys.set(s.key, p.path);
      else if (first === p.path) out.push(`key "${s.key}" is used twice on page "${p.path}"; every section key must be unique in the site`);
      else out.push(`key "${s.key}" is used on page "${first}" and page "${p.path}"; every section key must be unique in the site`);
    }
  const shared = (spec.header ? 1 : 0) + (spec.footer ? 1 : 0);
  for (const p of spec.pages)
    if (p.sections.length + shared > SITE_SECTIONS_MAX)
      out.push(`page "${p.path}" has ${p.sections.length + shared} sections with the shared header and footer; at most ${SITE_SECTIONS_MAX}`);
  return out;
}

/** Optional raw scroll position for a single verified index-page render. */
export const SiteFrameViewSchema = z.strictObject({
  width: z.union([z.literal(1440), z.literal(390)]).optional(),
  act: z.number().int().nonnegative().optional(),
  progress: z.number().min(0).max(1).optional(),
}).refine(v => (v.act === undefined) === (v.progress === undefined), "give act and progress together");
export type SiteFrameView = z.infer<typeof SiteFrameViewSchema>;

export const SiteEditSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("text"), run: z.number().int().nonnegative().optional(), page: z.string().max(40), stashId: z.string().regex(STASH_ID_PATTERN), text: z.string().max(5000) }),
  z.strictObject({
    op: z.literal("attr"),
    page: z.string().max(40),
    stashId: z.string().regex(STASH_ID_PATTERN),
    name: z.enum(["href", "alt"]),
    value: z.string().max(2048),
  }),
]);
export type SiteEdit = z.infer<typeof SiteEditSchema>;

/** Structural positions refer to the verified base, or an earlier insertion's batch-local label. */
export const SitePositionSchema = z.union([
  z.strictObject({ after: SiteSectionKeySchema }),
  z.strictObject({ before: SiteSectionKeySchema }),
  z.strictObject({ at: z.enum(["start", "end"]) }),
  z.strictObject({ afterLabel: SiteSectionKeySchema }),
  z.strictObject({ beforeLabel: SiteSectionKeySchema }),
]);
export const SiteClassOpSchema = z.strictObject({
  op: z.literal("class"), page: z.string().max(40), stashId: z.string().regex(STASH_ID_PATTERN),
  add: z.array(z.string()).max(16).optional(), remove: z.array(z.string()).max(16).optional(),
}).refine(op => (op.add?.length ?? 0) + (op.remove?.length ?? 0) > 0, "send at least one class token");
export const SitePaletteOpSchema = z.strictObject({
  op: z.literal("palette"), colors: z.array(Hex6Schema).min(1).max(12).optional(),
  recolor: z.array(z.strictObject({from: Hex6Schema, to: Hex6Schema})).min(1).max(24).optional(),
}).refine(op => op.colors !== undefined || op.recolor !== undefined, "send colors or recolor");
export const SiteMediaOpSchema = z.strictObject({
  op: z.literal("media"), page: z.string().max(40), stashId: z.string().regex(STASH_ID_PATTERN), src: z.string().max(2048),
});
export const SiteFontsOpSchema = z.strictObject({
  op: z.literal("fonts"), itemIds: z.array(itemId).min(1).max(3),
});
const SITE_OTHER_OPS = [
  z.strictObject({
    op: z.literal("scroll"), page: SitePagePathSchema, stashId: z.string().regex(STASH_ID_PATTERN),
    name: z.enum(Object.keys(SCROLL_ALLOWED_ATTRS) as ScrollAttrName[]), value: z.string().max(256).nullable(),
  }),
  z.strictObject({ op: z.literal("remove_section"), key: SiteSectionKeySchema }),
  z.strictObject({ op: z.literal("move"), key: SiteSectionKeySchema, position: SitePositionSchema }),
  z.strictObject({ op: z.literal("remove_element"), page: z.string().max(40), stashId: z.string().regex(STASH_ID_PATTERN) }),
] as const;
export const SiteWriteOpSchema = z.discriminatedUnion("op", [
  ...SiteEditSchema.options,
  SiteClassOpSchema, SitePaletteOpSchema, SiteMediaOpSchema, SiteFontsOpSchema,
  z.strictObject({ op: z.literal("section"), key: SiteSectionKeySchema, html: z.string().min(1).max(SITE_SECTION_HTML_MAX), name: z.string().trim().min(1).max(80).optional() }),
  z.strictObject({ op: z.literal("insert"), page: SitePagePathSchema, html: z.string().min(1).max(SITE_SECTION_HTML_MAX), name: z.string().trim().min(1).max(80).optional(), label: SiteSectionKeySchema.optional(), position: SitePositionSchema }),
  ...SITE_OTHER_OPS,
]);
export type SiteWriteOp = z.infer<typeof SiteWriteOpSchema>;
/**
 * W5-E5: change_site's agent input. Section and insert ops take `html` or `rows` (the row form, expanded to html by the
 * agent handler before any check or POST); every other op is SiteWriteOpSchema's. Never a route or stored shape.
 */
const htmlOrRows = (o: { html?: string; rows?: unknown }) => (o.html === undefined) !== (o.rows === undefined);
const HTML_OR_ROWS = "send html or rows, exactly one";
export const SiteAgentWriteOpSchema = z.discriminatedUnion("op", [
  ...SiteEditSchema.options,
  SiteClassOpSchema, SitePaletteOpSchema, SiteMediaOpSchema, SiteFontsOpSchema,
  ...SITE_OTHER_OPS,
  z.strictObject({ op: z.literal("section"), key: SiteSectionKeySchema, html: z.string().min(1).max(SITE_SECTION_HTML_MAX).optional(), rows: SiteRowsSchema.optional(), name: z.string().trim().min(1).max(80).optional() }).refine(htmlOrRows, HTML_OR_ROWS),
  z.strictObject({ op: z.literal("insert"), page: SitePagePathSchema, html: z.string().min(1).max(SITE_SECTION_HTML_MAX).optional(), rows: SiteRowsSchema.optional(), name: z.string().trim().min(1).max(80).optional(), label: SiteSectionKeySchema.optional(), position: SitePositionSchema }).refine(htmlOrRows, HTML_OR_ROWS),
]);
export type SiteAgentWriteOp = z.infer<typeof SiteAgentWriteOpSchema>;
export type SitePosition = z.infer<typeof SitePositionSchema>;
export const SiteChangeRequestSchema = z.strictObject({ expectRev: z.number().int().min(1), ops: z.array(SiteWriteOpSchema).min(1).max(50) });
export type SiteChangeRequest = z.infer<typeof SiteChangeRequestSchema>;

/** The same bounded, deterministic key allocator used by builds and insertions. */
export function allocateSiteKey(name: string, used: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "") || "section";
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
  used.add(key);
  return key;
}

/** POST /api/makes/:makeId/site/edit. 409 when `rev` is not the make's current rev. */
export const SiteEditInputSchema = z.strictObject({ rev: z.number().int().min(1), edits: z.array(SiteEditSchema).min(1).max(50) });

/** postMessage from the preview's selection script to the editor (validated by the parent; origin is opaque). */
export const SitePreviewMessageSchema = z.strictObject({
  type: z.literal("stash-site-select"),
  stashId: z.string().regex(STASH_ID_PATTERN),
  rect: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  text: z.string().max(5000).nullable(),
  /** Lower-case tag name of the element (data only; decides which edits the inspector offers). */
  tag: z.string().regex(/^[a-z][a-z0-9]{0,11}$/),
  /** True when the element holds text only (a `text` edit can replace it). */
  editable: z.boolean(),
  href: z.string().max(2048).nullable(),
  alt: z.string().max(2048).nullable(),
  /** S3b-2b decision 10: the key of the nearest builder-marked section around the pick (null: shared or unkeyed). */
  section: SiteSectionKeySchema.nullable().optional(),
  /** S3b-2b decision 10: the pick is inside the shared header or footer (null: inside a page's own sections). */
  shared: z.enum(["header", "footer"]).nullable().optional(),
}).refine((m) => !(m.section != null && m.shared != null), { message: "a pick is in a section or in a shared part, never both" });
export type SitePreviewMessage = z.infer<typeof SitePreviewMessageSchema>;
/**
 * postMessage from the preview when a key the editor handles is pressed while focus is inside the iframe, or
 * "zoom-exit" for a Cmd/Ctrl wheel or a pinch over it (S2b: canvas zoom, never page zoom; the canvas leaves Interact).
 */
export const SitePreviewKeyMessageSchema = z.strictObject({ type: z.literal("stash-site-key"), key: z.enum(["Escape", "undo", "zoom-exit"]) });
export type SitePreviewKeyMessage = z.infer<typeof SitePreviewKeyMessageSchema>;

/** read_site (S3b-2b decision 7): the whole serialized untrusted tool result stays within this many UTF-8 bytes. */
export const SITE_READ_MAX_BYTES = 20_000;
/** read_site's leaf text limit: the edit limit of a `text` op. */
export const SITE_READ_TEXT_MAX = 5000;
/** A detail read's class list is cut at a token boundary at this many characters (S3b-3b decision 9). */
export const SITE_READ_CLASSES_MAX = 1024;
/** The theme record of every read stays within this many UTF-8 bytes of JSON (S3b-3b decision 9). */
export const SITE_READ_THEME_MAX_BYTES = 2048;
/** A read filter inside one page: a body section's key, or the page's copy of the shared header or footer. */
export const SiteReadSectionFilterSchema = z.union([SiteSectionKeySchema, z.enum(["@header", "@footer"])]);
/**
 * One emitted element an operation can address (page + stashId). `text` is the emitted plain text of a text-only
 * leaf (a `text` op can replace it), else null; `href` and `alt` are the emitted attributes where an `attr` op applies.
 * `clipped` marks a value cut at the edit limit. `removable: false` marks an authored fragment root, which
 * remove_element refuses (it is listed only for its text or attribute); a root with neither is not listed.
 */
export const SiteReadElementSchema = z.strictObject({
  stashId: z.string().regex(STASH_ID_PATTERN),
  tag: z.string().regex(/^[a-z][a-z0-9]{0,11}$/),
  // A clipped mixed element can omit the two inapplicable nulls to pay for its clipped flag.
  text: z.string().max(SITE_READ_TEXT_MAX).nullable().optional(),
  textRuns: z.array(z.string().max(SITE_READ_TEXT_MAX)).optional(),
  href: z.string().max(2048).nullable(),
  alt: z.string().max(2048).nullable().optional(),
  clipped: z.literal(true).optional(),
  removable: z.literal(false).optional(),
  /**
   * S3b-3b decision 9, detail reads only (a section or stashId filter): the element's sanitizer-kept class tokens in
   * order, space-separated ("" when it has none), cut at a token boundary at SITE_READ_CLASSES_MAX characters.
   */
  classes: z.string().max(SITE_READ_CLASSES_MAX).optional(),
  /** Set (with `clipped`) when `classes` was cut: it is not the complete class list. */
  classesClipped: z.literal(true).optional(),
  scroll: z.record(z.string().regex(/^data-sc-/), z.string()).optional(),
  resolved: z.strictObject({
    kind: z.enum(["image", "video"]), src: z.string().regex(/^media\/m-[a-f0-9]+\.[a-z0-9]+$/),
  }).nullable().optional(),
  /** Detail reads of video, source and img: the image's canonical source ref (stash:<itemId> or stash:<itemId>#<part>), or null. */
  media: z.string().max(2048).regex(/^stash:/).nullable().optional(),
}).refine(e => (e.text !== undefined && e.alt !== undefined) ||
  (e.clipped && e.text === undefined && e.alt === undefined && !e.textRuns && e.classes === undefined));
export type SiteReadElement = z.infer<typeof SiteReadElementSchema>;
/** One fragment of one page in document order: the page's header copy, a section, or its footer copy. */
export const SiteReadFragmentSchema = z.strictObject({
  page: SitePagePathSchema,
  part: z.enum(["header", "section", "footer"]),
  /** A section's key (null for a legacy unkeyed section and for the shared fragments). */
  key: SiteSectionKeySchema.nullable(),
  name: z.string().max(80).nullable(),
  elements: z.array(SiteReadElementSchema),
  /** Set when the size cap cut this fragment's elements: it is incomplete. */
  incomplete: z.literal(true).optional(),
});
export type SiteReadFragment = z.infer<typeof SiteReadFragmentSchema>;
/**
 * S3b-3b decision 9: the whole site's theme, on every read (filtered or not). `palette` is the stored list; `fonts` the
 * stored font item ids in order with their roles; `colors` the distinct #RRGGBB values of emitted colour utilities
 * (shared header and footer counted once), most used first; `named` the named colour tokens (bg-white, hover:text-black)
 * with use counts and up to 6 places (page + section key, "@header" / "@footer", or null for a legacy unkeyed section).
 * `truncated` is set when any colour, named token, place or record was left out by a limit.
 */
export const SiteReadThemeSchema = z.strictObject({
  palette: z.array(HexSchema).max(12),
  fonts: z.array(z.strictObject({ itemId, role: z.enum(["display", "body", "extra"]) })).max(3),
  /**
   * `unverified`: some use of the colour sits where a recolor refuses it (a shadow fallback, a color-mix): never map it.
   * `translucent` (S4a-2): every use carries alpha below ff or an opacity modifier other than /100; a recolor still maps it.
   */
  colors: z.array(z.strictObject({ rgb: z.string().regex(/^#[0-9A-F]{6}$/), count: z.number().int().min(1), unverified: z.literal(true).optional(), translucent: z.literal(true).optional() })).max(24),
  /**
   * S4a-2, for the palette copy check only: the 0-based `palette` indexes whose every compiled colour-token use
   * (`bg-p1/50`) is translucent. Absent when there is none. An entry that is declared but never used is not listed.
   */
  translucentPalette: z.array(z.number().int().min(0).max(11)).min(1).max(12).optional(),
  named: z
    .array(
      z.strictObject({
        token: z.string().min(1).max(160),
        count: z.number().int().min(1),
        places: z.array(z.strictObject({ page: SitePagePathSchema, section: z.union([SiteSectionKeySchema, z.enum(["@header", "@footer"])]).nullable() })).max(6),
      }),
    )
    .max(12),
  truncated: z.literal(true).optional(),
}).refine((t) => new TextEncoder().encode(JSON.stringify(t)).length <= SITE_READ_THEME_MAX_BYTES, `the theme record is over ${SITE_READ_THEME_MAX_BYTES} bytes`);
export type SiteReadTheme = z.infer<typeof SiteReadThemeSchema>;
export const SiteReadPageSchema = z.strictObject({
  path: SitePagePathSchema,
  title: z.string().max(200),
  sections: z.array(z.strictObject({ key: SiteSectionKeySchema.nullable(), name: z.string().max(80) })).max(SITE_SECTIONS_MAX),
  /** An exact stashId read that left out this many trailing section summaries to keep its element (review B1). */
  sectionsOmitted: z.number().int().min(1).optional(),
});
/** GET /api/makes/:makeId/site?view=read[&page=][&section=]: the read projection of the pinned current rev. */
export const SiteReadSchema = z.strictObject({
  makeId: MakeIdSchema,
  rev: z.number().int().min(1),
  title: z.string().max(200),
  pages: z.array(SiteReadPageSchema).max(SITE_PAGES_MAX),
  fragments: z.array(SiteReadFragmentSchema),
  /** Set when the projection stopped keeping records at its byte budget; `total` then counts what the read matched. */
  truncated: z.literal(true).optional(),
  total: z.strictObject({ fragments: z.number().int().min(0), elements: z.number().int().min(0) }).optional(),
  /**
   * S3b-3b: the whole site's theme record. The server sends it on every read (SiteReadThemedSchema); it is optional
   * here only so the canvas frame bar, which does not use it, keeps parsing reads it already understands.
   */
  theme: SiteReadThemeSchema.optional(),
});
export type SiteRead = z.infer<typeof SiteReadSchema>;
/** The read as the server answers it and read_site forwards it: the theme record is always present. */
export const SiteReadThemedSchema = SiteReadSchema.extend({ theme: SiteReadThemeSchema });
export type SiteReadThemed = z.infer<typeof SiteReadThemedSchema>;
/**
 * The query of the read projection; `section` and `stashId` each need `page`, and a read takes one or the other
 * (checked by the route with a clear message). Anything else refuses.
 */
export const SiteReadQuerySchema = z.strictObject({
  view: z.literal("read"),
  page: SitePagePathSchema.optional(),
  section: SiteReadSectionFilterSchema.optional(),
  stashId: z.string().regex(STASH_ID_PATTERN).optional(),
});
export type SiteReadQuery = z.infer<typeof SiteReadQuerySchema>;

/**
 * S4a decision 8: build_site's `direction`, not stored. When present every field is required. These are the rules the
 * input alone decides; build_site checks the rest against the selection and the pages (coverage, palette.from, sections).
 */
export const SITE_DIRECTION_REFS_MAX = 500;
export const SITE_DIRECTION_SKIP_MAX = 80;
export const SITE_DIRECTION_TYPE_MAX = 60;
export const SITE_DIRECTION_PATTERN_MAX = 120;
export const SITE_DIRECTION_PATTERNS_MIN = 3;
/**
 * Outer transport caps on direction content fields so content-limit breaches (refs count, duplicate ids, skip length,
 * type lengths, pattern length) reach build_site's checkDirection and are reported together in one combined error.
 */
const SITE_DIRECTION_REFS_INPUT_MAX = 2000;
/** M15 ask 5: at most this many ids in one direction ref's sequence (fits inside SITE_DIRECTION_REFS_MAX). */
export const SITE_DIRECTION_SEQUENCE_MAX = 200;
const SITE_DIRECTION_SKIP_INPUT_MAX = 200;
const SITE_DIRECTION_TYPE_INPUT_MAX = 1000;
const SITE_DIRECTION_PATTERN_INPUT_MAX = 1000;
export const SiteDirectionTakeSchema = z.enum(["palette", "type", "layout", "imagery", "mood"]);
export const SiteDirectionRefSchema = z
  .strictObject({
    itemId,
    /**
     * M15 ask 5: ordered frames from one video, selected stills (itemId first), that share this entry's takes or skip
     * and count as one entry. Membership, order and kinds are checked by build_site's checkDirection. Not stored in
     * the site spec; kept in chat history with the tool input.
     */
    sequence: z.array(itemId).min(2).max(SITE_DIRECTION_SEQUENCE_MAX).optional(),
    takes: z.array(SiteDirectionTakeSchema).max(SiteDirectionTakeSchema.options.length).optional(),
    // The model sees SITE_DIRECTION_SKIP_MAX in the description; checkDirection enforces it alongside all other rules.
    skip: z
      .string()
      .max(SITE_DIRECTION_SKIP_INPUT_MAX, { error: (i) => `skip is ${String(i.input ?? "").trim().length} characters; at most ${SITE_DIRECTION_SKIP_MAX}` })
      .describe(`a reason of at most ${SITE_DIRECTION_SKIP_MAX} characters`)
      .optional(),
  })
  .superRefine((r, c) => {
    const takes = (r.takes?.length ?? 0) > 0;
    if (r.skip !== undefined) {
      const why = r.skip.trim();
      if (why.length < 1)
        c.addIssue({ code: "custom", path: ["skip"], message: `skip needs a reason of 1 to ${SITE_DIRECTION_SKIP_MAX} characters (got ${why.length})` });
      if (takes) c.addIssue({ code: "custom", path: ["skip"], message: "a ref has takes or skip, never both" });
    } else if (!takes) c.addIssue({ code: "custom", path: ["takes"], message: "a ref needs takes (at least one) or skip with a reason" });
  });
export const SiteDirectionSchema = z.strictObject({
  refs: z
    .array(SiteDirectionRefSchema)
    .max(SITE_DIRECTION_REFS_INPUT_MAX, { error: (i) => `direction.refs has ${Array.isArray(i.input) ? i.input.length : 0} entries; at most ${SITE_DIRECTION_REFS_MAX}` })
    .describe(`at most ${SITE_DIRECTION_REFS_MAX} unique selected references`),
  palette: z.strictObject({ source: z.enum(["derived", "exact", "given", "default"]), from: itemId.optional() }),
  typePair: z.strictObject({
    display: z
      .string()
      .trim()
      .min(1)
      .max(SITE_DIRECTION_TYPE_INPUT_MAX, { error: (i) => `display is ${String(i.input ?? "").trim().length} characters; at most ${SITE_DIRECTION_TYPE_MAX}` })
      .describe(`at most ${SITE_DIRECTION_TYPE_MAX} characters`),
    body: z
      .string()
      .trim()
      .min(1)
      .max(SITE_DIRECTION_TYPE_INPUT_MAX, { error: (i) => `body is ${String(i.input ?? "").trim().length} characters; at most ${SITE_DIRECTION_TYPE_MAX}` })
      .describe(`at most ${SITE_DIRECTION_TYPE_MAX} characters`),
  }),
  spacing: z.enum(["tight", "regular", "airy"]),
  sections: z
    .array(
      z.strictObject({
        key: SiteSectionKeySchema,
        pattern: z
          .string()
          .trim()
          .min(1)
          .max(SITE_DIRECTION_PATTERN_INPUT_MAX, { error: (i) => `pattern is ${String(i.input ?? "").trim().length} characters; at most ${SITE_DIRECTION_PATTERN_MAX}` })
          .describe(`layout pattern, at most ${SITE_DIRECTION_PATTERN_MAX} characters`),
      }),
    )
    .min(1)
    .max(SITE_PAGES_MAX * SITE_SECTIONS_MAX),
});
export type SiteDirection = z.infer<typeof SiteDirectionSchema>;

export const SITE_MAKER_TOOL_INPUTS = {
  /** Build a static site from Tailwind-classed HTML sections (sanitized, no scripts). New make + site frame. */
  build_site: z.strictObject({
    frameId: nodeId.optional(),
    title: z.string().trim().min(1).max(120),
    pages: z.array(SitePageInputSchema).min(1).max(SITE_PAGES_MAX),
    palette: z.array(HexSchema).max(12).optional(),
    fontItemIds: z.array(itemId).max(3).optional(),
    /** "scroll" adds the pinned scroll runtime; absent: scroll when a section marks up data-sc-act, else static. */
    mode: SiteModeSchema.optional(),
    /** Shared header and footer on every page (S3a-1). */
    header: SiteSharedFragmentSchema.optional(),
    footer: SiteSharedFragmentSchema.optional(),
    /** S4a decision 8: how each selected reference is used; required when the selection holds references. */
    direction: SiteDirectionSchema.optional(),
  }),
  /** Text or link edits to a built site; one new version per call; refused when rev is stale. */
  edit_site: z.strictObject({ makeId: MakeIdSchema, rev: z.number().int().min(1), edits: z.array(SiteEditSchema).min(1).max(50) }),
  /** Replace one keyed section of the current version; every other section keeps its bytes (and its text edits). */
  rebuild_site_section: z.strictObject({
    makeId: MakeIdSchema,
    rev: z.number().int().min(1),
    key: SiteSectionKeySchema,
    html: z.string().min(1).max(SITE_SECTION_HTML_MAX),
    name: z.string().trim().min(1).max(80).optional(),
  }),
  /** S3b-2b decision 7: read the site of an owner frame: pages, sections and the elements operations can address. */
  read_site: z.strictObject({ frameId: nodeId, page: SitePagePathSchema.optional(), section: SiteReadSectionFilterSchema.optional(), stashId: z.string().regex(STASH_ID_PATTERN).optional() }),
  /** S3b-2b decision 6: one ordered batch of 1..50 operations on the site of an owner frame; one new version. */
  change_site: z.strictObject({ frameId: nodeId, expectRev: z.number().int().min(1), ops: z.array(SiteAgentWriteOpSchema).min(1).max(50) }),
  /** W2-5b: copy the current version of an owner site frame into a new site frame beside it, with its own make. */
  duplicate_site: z.strictObject({ frameId: nodeId, title: z.string().trim().min(1).max(200).optional() }),
} as const;

/** Site maker tools still pending: none (handlers in packages/agent/src/maker/site.ts). */
export const SITE_MAKER_PENDING: readonly (keyof typeof SITE_MAKER_TOOL_INPUTS)[] = [];

// ---------------------------------------------------------------------------
// Routes (Maker-D): build, edit, versions, restore, export, state
// ---------------------------------------------------------------------------

/** Media copied into a built site (cap per build). */
export const SITE_MEDIA_MAX = 60;
/** Font files copied per build (every family's files together). */
export const SITE_FONT_FILES_MAX = 12;

/**
 * POST /api/makes/:makeId/site/build. `spec`: build these sections (the agent, or a rebuild of the stored spec).
 * `canvas`: read the make's site frames from the canvas (frame = section; frames grouped by `page`, ordered by y then x).
 * `expectRev` guards against a rebuild over edits the caller has not seen (409).
 */
export const SiteBuildRequestSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("spec"), spec: SiteSpecSchema, expectRev: z.number().int().min(0).optional() }),
  z.strictObject({
    source: z.literal("canvas"),
    title: z.string().trim().min(1).max(120).optional(),
    expectRev: z.number().int().min(0).optional(),
  }),
]);
export type SiteBuildRequest = z.infer<typeof SiteBuildRequestSchema>;

export const SitePageInfoSchema = z.object({ path: z.string(), title: z.string(), file: z.string() });
export type SitePageInfo = z.infer<typeof SitePageInfoSchema>;

/** `section`: one keyed section rebuilt (rebuild_site_section); the rest of the page is copied unchanged. */
export const SiteVersionKindSchema = z.enum(["build", "edit", "restore", "section"]);
/** One `make_versions` row of a site (json column), newest rev first in listings. */
export const SiteVersionSchema = z.object({
  rev: z.number().int().min(1),
  kind: SiteVersionKindSchema,
  copiedFrom: z.strictObject({ makeId: MakeIdSchema, rev: z.number().int().positive() }).optional(),
  createdAt: z.string(),
  /** Short human line: "Built 2 pages", "Edited 1 text", "Restored rev 3". */
  note: z.string().max(200),
  pages: z.array(SitePageInfoSchema),
  bytes: z.number().int().nonnegative(),
  /** restore: the rev it copied. */
  fromRev: z.number().int().min(1).nullable(),
  warnings: z.array(z.string().max(300)).max(50),
  /** build: where the sections came from (the editor offers the matching rebuild). */
  source: z.enum(["spec", "canvas"]).nullable().default(null),
  /**
   * S3b-1 decision 11: true when the rev's stored spec and bindings describe its pages exactly (every rev written by
   * this slice; a restore copies the value). Absent on older revs: an edit verifies them first.
   */
  specSync: z.boolean().optional(),
});
export type SiteVersion = z.infer<typeof SiteVersionSchema>;

/** The named state of S3b-1 decision 11 and its one action: a version whose pages its stored description cannot draw. */
export const SITE_NEEDS_REBUILD = {
  message: "This version cannot be edited in place",
  action: "Rebuild from the stored description",
  detail: "Rebuilding draws the whole site again from its stored description and replaces the hand edits of this version.",
} as const;

/**
 * Targeted changes (edits and section rebuilds) the version `rev` holds on top of its newest build, following
 * restores to the rev they copied (S3b-1 decision 13). A full build from a different spec would replace them.
 * Null when the walk cannot finish on these rows (a predecessor is not among them, as past the listed 200): the
 * count is unknown, and a caller treats it as having targeted changes (verify R1).
 */
type CountVersion = Pick<SiteVersion, "rev" | "kind" | "fromRev">;

/** Same guarded traversal for the bounded UI list and the server's row-by-row lookup. */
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

/**
 * Warnings of a restore that kept the current spec (the old version has no stored spec): the spec then no longer
 * describes the pages, so section lists from it are not shown as the site's (fix batch, WARN).
 */
export const SITE_SPEC_KEPT_WARNINGS = [
  "This version predates stored provenance; the current spec and sources were kept.",
  "This version has no stored spec; the current spec was kept.",
] as const;

/** GET /api/makes/:makeId/site: what the editor needs to draw. `rev` 0 = nothing built yet. */
export const SiteStateSchema = z.object({
  makeId: MakeIdSchema,
  title: z.string(),
  canvasId: z.string(),
  frameId: z.string(),
  rev: z.number().int().min(0),
  /** Pages of the current rev (empty before the first build). */
  pages: z.array(SitePageInfoSchema),
  versions: z.array(SiteVersionSchema),
  /** The stored build input (null before the first spec build). */
  spec: SiteSpecSchema.nullable(),
  /** Newest export folder, absolute path on this Mac (local single-user app). */
  lastExport: z.object({ rev: z.number().int().min(1), folder: z.string(), files: z.number().int(), bytes: z.number().int() }).nullable(),
});
export type SiteState = z.infer<typeof SiteStateSchema>;

/** POST /api/makes/:makeId/site/section: what rebuild_site_section posts (409 when `rev` is stale). */
export const SiteSectionRebuildInputSchema = z.strictObject({
  rev: z.number().int().min(1),
  key: SiteSectionKeySchema,
  html: z.string().min(1).max(SITE_SECTION_HTML_MAX),
  name: z.string().trim().min(1).max(80).optional(),
});
export type SiteSectionRebuildInput = z.infer<typeof SiteSectionRebuildInputSchema>;

// ---------------------------------------------------------------------------
// Site plan (Maker-D): the sections list the user builds in the panel, the references per section, palette and fonts.
// Stored beside the make (plan.json); the Build button turns it into one chat message for the agent.
// ---------------------------------------------------------------------------

export const SITE_SECTION_TYPES: readonly { id: "hero" | "features" | "gallery" | "text" | "quote" | "cta" | "footer"; label: string }[] = [
  { id: "hero", label: "Hero" },
  { id: "features", label: "Features" },
  { id: "gallery", label: "Gallery / work" },
  { id: "text", label: "Text" },
  { id: "quote", label: "Testimonial / quote" },
  { id: "cta", label: "Call to action" },
  { id: "footer", label: "Footer" },
];
export const SiteSectionTypeSchema = z.enum(["hero", "features", "gallery", "text", "quote", "cta", "footer"]);
export type SiteSectionType = z.infer<typeof SiteSectionTypeSchema>;
export const SITE_PLAN_REFS_MAX = 8;
export const SITE_PLAN_BRIEF_MAX = 280;

export const SitePlanSectionSchema = z.strictObject({
  key: SiteSectionKeySchema,
  type: SiteSectionTypeSchema,
  name: z.string().trim().min(1).max(80),
  /** the user's own words for this section (optional). */
  brief: z.string().max(SITE_PLAN_BRIEF_MAX).default(""),
  /** Library items to look at for this section, each with its pick role. */
  refs: z.array(PickSchema).max(SITE_PLAN_REFS_MAX).default([]),
  /** Scroll sites only: the act this section plays (scrub a video, pin kinetic text, or flow). Absent: read from the frame. */
  scrollRole: SiteScrollRoleSchema.optional(),
});
export type SitePlanSection = z.infer<typeof SitePlanSectionSchema>;

export const SitePlanSchema = z.strictObject({
  sections: z.array(SitePlanSectionSchema).max(SITE_SECTIONS_MAX).default([]),
  /** A palette, design kit or brand kit item and its colours (hex), or null for the agent's own choice. */
  palette: z.strictObject({ itemId: itemId.nullable(), title: z.string().max(120), hexes: z.array(HexSchema).max(12) }).nullable().default(null),
  /** Library fonts with local files (font-f1 display, font-f2 text, font-f3). */
  fontItemIds: z.array(itemId).max(3).default([]),
  /** Absent on plans stored before scroll sites: static. */
  mode: SiteModeSchema.default("static"),
});
export type SitePlan = z.infer<typeof SitePlanSchema>;
/** PUT /api/makes/:makeId/site/plan */
export const SitePlanResponseSchema = z.object({ plan: SitePlanSchema });

/** Answer of build, edit and restore. */
export const SiteWriteResponseSchema = z.object({
  state: SiteStateSchema,
  version: SiteVersionSchema,
  /** S3b-1 decision 8: the request changed nothing, so no version was written; `version` is the current one. */
  unchanged: z.boolean().optional(),
});
export type SiteWriteResponse = z.infer<typeof SiteWriteResponseSchema>;

/**
 * W2-5b POST /api/makes/:makeId/site/duplicate: an empty body. The server picks the new frame's id (a fresh uuidv7,
 * answered as state.frameId; the canvas is the source make's). Answers 201 SiteDuplicateResponse: the new make's state
 * and its rev 1, and the source rev that was copied.
 */
export const SiteDuplicateRequestSchema = z.strictObject({});
export type SiteDuplicateRequest = z.infer<typeof SiteDuplicateRequestSchema>;
export const SiteDuplicateResponseSchema = SiteWriteResponseSchema.extend({ sourceRev: z.number().int().min(1) });
export type SiteDuplicateResponse = z.infer<typeof SiteDuplicateResponseSchema>;

/** POST /api/makes/:makeId/site/versions: step back = copy an older rev into a new rev (409 when `rev` is stale). */
export const SiteRestoreInputSchema = z.strictObject({ rev: z.number().int().min(1), restoreRev: z.number().int().min(1) });

/** POST /api/makes/:makeId/site/export: the current rev unless `rev` is given. */
export const SiteExportInputSchema = z.strictObject({ rev: z.number().int().min(1).optional() });
export const SiteExportResponseSchema = z.object({
  rev: z.number().int().min(1),
  folder: z.string(),
  files: z.array(z.string()),
  bytes: z.number().int().nonnegative(),
});
export type SiteExportResponse = z.infer<typeof SiteExportResponseSchema>;

/** Parent -> preview frame: outline this element (null clears). Checked by the selection script. */
export const SiteHostMessageSchema = z.strictObject({
  type: z.literal("stash-site-highlight"),
  stashId: z.string().regex(STASH_ID_PATTERN).nullable(),
});
