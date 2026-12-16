/**
 * /new form state (owner: builder A, user items). Pure: turns a form draft into a CreateItemInput for
 * POST /api/items and into an ItemSummary for the preview tile. Files are uploaded at save time; until then a
 * draft holds the File and a blob: URL for the preview.
 */
import {
  CreateItemInputSchema,
  type CreatableKind,
  type CreateItemInput,
  type ItemSummary,
  type MediaRef,
  type SizedMedia,
} from "@stash/schema";

export interface LocalMedia {
  file: File;
  /** blob: URL for the preview; never sent to the server. */
  previewUrl: string;
  kind: "image" | "video";
  width: number | null;
  height: number | null;
  durationS: number | null;
  /** Video only: a frame grabbed in the browser, uploaded as the poster. */
  poster: { file: File; previewUrl: string } | null;
}

export interface StepDraft {
  key: string;
  title: string;
  body: string;
  tool: string;
  atS: string;
  media: LocalMedia | null;
}

export interface Draft {
  title: string;
  summary: string;
  tags: string;
  owned: boolean;
  link: { url: string; description: string };
  prompt: { text: string; targetModel: string };
  palette: { swatches: { key: string; name: string; hex: string }[] };
  recipe: {
    domain: string;
    goal: string;
    tools: string;
    difficulty: "" | "easy" | "medium" | "hard";
    durationMin: string;
    ingredients: { key: string; name: string; amount: string }[];
    steps: StepDraft[];
    result: LocalMedia | null;
  };
  tactic: {
    domain: string;
    when: string;
    how: string;
    pitfalls: string;
    params: { key: string; name: string; def: string; min: string; max: string }[];
    timestamps: { key: string; atS: string; label: string }[];
    before: LocalMedia | null;
    after: LocalMedia | null;
  };
  /** site-template: the address is `link.url` and the screenshot is `media`; these are the extra fields. */
  site: { tech: string };
  media: LocalMedia | null;
  /** image: the web address the picture came from (filled by "or paste an image address"; editable, optional). */
  sourceUrl: string;
  /** The address a fetch put in `sourceUrl` with `media`; replacing or removing that media clears it (unless edited). */
  fetchedSourceUrl: string | null;
}

let seq = 0;
export const key = () => `k${++seq}`;

export function emptyStep(): StepDraft {
  return { key: key(), title: "", body: "", tool: "", atS: "", media: null };
}

export function emptyDraft(): Draft {
  return {
    title: "",
    summary: "",
    tags: "",
    owned: false,
    link: { url: "", description: "" },
    prompt: { text: "", targetModel: "" },
    palette: { swatches: [{ key: key(), name: "", hex: "#3E46FF" }] },
    recipe: { domain: "video-edit", goal: "", tools: "", difficulty: "", durationMin: "", ingredients: [], steps: [emptyStep()], result: null },
    tactic: { domain: "video-edit", when: "", how: "", pitfalls: "", params: [], timestamps: [], before: null, after: null },
    site: { tech: "" },
    media: null,
    sourceUrl: "",
    fetchedSourceUrl: null,
  };
}

const list = (s: string, sep: RegExp = /,/) => s.split(sep).map((x) => x.trim()).filter(Boolean);
const lines = (s: string) => list(s, /\n/);
const num = (s: string): number | null => {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : Number.NaN;
};
const orNull = (s: string) => (s.trim() ? s.trim() : null);

/** Variables written as {{name}} in a prompt. */
export function promptVariables(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]!))];
}

/**
 * The files a save must upload: exactly the ones the request references (read off toCreateInput). A video in a
 * recipe step or tactic before/after is stored as its poster only, so its video file is not uploaded.
 */
export function uploadsOf(kind: CreatableKind, d: Draft): File[] {
  const files: File[] = [];
  const record: Resolve = (m, which) => {
    const f = which === "poster" ? m.poster?.file : m.file;
    if (f && !files.includes(f)) files.push(f);
    return placeholderResolve(m, which);
  };
  toCreateInput(kind, d, record, null);
  return files;
}

/** Every blob: preview URL a draft holds, across all kinds (switching kind keeps the other sections). */
export function draftPreviewUrls(d: Draft): string[] {
  const all = [d.media, d.recipe.result, ...d.recipe.steps.map((s) => s.media), d.tactic.before, d.tactic.after];
  return all.flatMap((m) => (m ? [m.previewUrl, ...(m.poster ? [m.poster.previewUrl] : [])] : []));
}

/** Resolves a local file to the MediaRef the server should store (an upload path, or a blob: URL for preview). */
export type Resolve = (m: LocalMedia, which: "file" | "poster") => MediaRef;

const PLACEHOLDER_IMG = "uploads/u_00000000000000000000000000000000.png";
const PLACEHOLDER_VID = "uploads/u_00000000000000000000000000000000.mp4";
/** For validating before upload: stands in a well-formed upload path of the right type. */
export const placeholderResolve: Resolve = (m, which) => ({ root: "store", path: which === "poster" || m.kind === "image" ? PLACEHOLDER_IMG : PLACEHOLDER_VID });
/** For the preview tile: the blob: URLs. */
export const previewResolve: Resolve = (m, which) => ({ root: "remote", url: which === "poster" ? (m.poster?.previewUrl ?? m.previewUrl) : m.previewUrl });

function sizedOf(m: LocalMedia | null, resolve: Resolve): SizedMedia | null {
  if (!m) return null;
  // A video step/result shows its poster as the image.
  const ref = m.kind === "video" ? (m.poster ? resolve(m, "poster") : null) : resolve(m, "file");
  return ref ? { media: ref, width: m.width, height: m.height } : null;
}

/** The request body (not yet validated). */
export function toCreateInput(kind: CreatableKind, d: Draft, resolve: Resolve, boardId: string | null): unknown {
  const common = {
    kind,
    title: d.title.trim(),
    summary: orNull(d.summary),
    tags: list(d.tags),
    owned: d.owned,
    boardId,
  };
  switch (kind) {
    case "link":
      return { ...common, payload: { url: d.link.url.trim(), description: orNull(d.link.description) } };
    case "prompt":
      return {
        ...common,
        payload: { text: d.prompt.text, targetModel: orNull(d.prompt.targetModel), variables: promptVariables(d.prompt.text).map((name) => ({ name })) },
      };
    case "palette":
      return { ...common, payload: { swatches: d.palette.swatches.map((s) => ({ name: s.name.trim() || undefined, hex: s.hex.trim() })) } };
    case "recipe": {
      const r = d.recipe;
      return {
        ...common,
        payload: {
          domain: r.domain.trim(),
          goal: r.goal.trim(),
          tools: list(r.tools),
          difficulty: r.difficulty || null,
          durationMin: num(r.durationMin),
          ingredients: r.ingredients.filter((g) => g.name.trim()).map((g) => ({ name: g.name.trim(), amount: orNull(g.amount) })),
          steps: r.steps.map((s) => ({
            title: s.title.trim(),
            body: s.body,
            tool: orNull(s.tool),
            atS: num(s.atS),
            media: sizedOf(s.media, resolve),
          })),
          result: sizedOf(r.result, resolve),
        },
      };
    }
    case "editing-tactic": {
      const t = d.tactic;
      return {
        ...common,
        payload: {
          domain: t.domain.trim(),
          when: t.when.trim(),
          how: lines(t.how),
          pitfalls: lines(t.pitfalls),
          params: t.params
            .filter((p) => p.name.trim())
            .map((p) => {
              const n = num(p.def);
              return { name: p.name.trim(), default: p.def.trim() === "" ? null : Number.isNaN(n ?? 0) ? p.def.trim() : n, min: num(p.min), max: num(p.max) };
            }),
          timestamps: t.timestamps.filter((x) => x.label.trim() || x.atS.trim()).map((x) => ({ atS: num(x.atS), label: x.label.trim() })),
          before: sizedOf(t.before, resolve),
          after: sizedOf(t.after, resolve),
        },
      };
    }
    case "image": {
      const m = d.media;
      const sourceUrl = d.sourceUrl.trim();
      return { ...common, ...(sourceUrl && { sourceUrl }), payload: m ? { media: resolve(m, "file"), width: m.width, height: m.height } : {} };
    }
    case "video": {
      const m = d.media;
      return {
        ...common,
        payload: m ? { media: resolve(m, "file"), poster: m.poster ? resolve(m, "poster") : null, width: m.width, height: m.height, durationS: m.durationS } : {},
      };
    }
    case "site-template": {
      const url = d.link.url.trim();
      const shot = sizedOf(d.media, resolve);
      return {
        ...common,
        payload: { demoUrl: url, pages: shot ? [{ name: "Home", url: url || null, media: shot }] : [], tech: list(d.site.tech) },
      };
    }
  }
}

/** Field-level problems for the form, from the shared zod schema (same rules as the server). */
export function validate(kind: CreatableKind, d: Draft): { ok: true; input: CreateItemInput } | { ok: false; errors: string[] } {
  if ((kind === "image" || kind === "video") && !d.media) return { ok: false, errors: [`Pick a ${kind} file.`] };
  if (d.media && (kind === "image" || kind === "video") && d.media.kind !== kind) return { ok: false, errors: [`That file is not a ${kind}.`] };
  if (kind === "site-template" && d.media?.kind !== "image") return { ok: false, errors: ["Pick a screenshot of the site."] };
  // A step, result, before or after video is stored as its poster only (sizedOf): with no frame it would save as no media.
  const frameless = (m: LocalMedia | null) => m?.kind === "video" && !m.poster;
  const noFrame =
    kind === "recipe"
      ? [...d.recipe.steps.map((s, i) => (frameless(s.media) ? `Step ${i + 1} media` : null)), frameless(d.recipe.result) ? "Result" : null]
      : kind === "editing-tactic"
        ? [frameless(d.tactic.before) ? "Before" : null, frameless(d.tactic.after) ? "After" : null]
        : [];
  const frameErrors = noFrame.filter((x): x is string => x !== null).map((w) => `${w}: Could not read a frame from that video. Pick another file.`);
  if (frameErrors.length) return { ok: false, errors: frameErrors.slice(0, 6) };
  const r = CreateItemInputSchema.safeParse(toCreateInput(kind, d, placeholderResolve, null));
  if (r.success) return { ok: true, input: r.data };
  return { ok: false, errors: [...new Set(r.error.issues.map((i) => `${label(i.path)}: ${i.message}`))].slice(0, 6) };
}

function label(path: PropertyKey[]): string {
  const p = path.filter((x) => x !== "payload").map(String);
  if (p[0] === "steps" && p[1] !== undefined) return `Step ${Number(p[1]) + 1} ${p.slice(2).join(" ")}`.trim();
  if (p[0] === "swatches" && p[1] !== undefined) return `Swatch ${Number(p[1]) + 1}`;
  if (p[0] === "sourceUrl") return "Source address";
  return p.join(" ") || "Item";
}

/** Grid-shaped summary for the preview tile (rendered by the kind's own Card). */
export function previewSummary(kind: CreatableKind, d: Draft): ItemSummary {
  const input = toCreateInput(kind, d, previewResolve, null) as { payload: Record<string, unknown> };
  const p = input.payload;
  let cover: SizedMedia | null = null;
  let playable: MediaRef | null = null;
  if (kind === "image" && d.media) cover = { media: previewResolve(d.media, "file"), width: d.media.width, height: d.media.height };
  if (kind === "video" && d.media) {
    cover = d.media.poster ? { media: previewResolve(d.media, "poster"), width: d.media.width, height: d.media.height } : null;
    playable = previewResolve(d.media, "file");
  }
  if (kind === "recipe") cover = (p.result as SizedMedia | null) ?? (p.steps as { media: SizedMedia | null }[]).find((s) => s.media)?.media ?? null;
  if (kind === "editing-tactic") cover = (p.after as SizedMedia | null) ?? (p.before as SizedMedia | null) ?? null;
  if (kind === "site-template") cover = (p.pages as { media: SizedMedia }[])[0]?.media ?? null;
  const colors = kind === "palette" ? d.palette.swatches.map((s) => s.hex.toUpperCase()).filter((h) => /^#[0-9A-F]{6}/.test(h)).map((h) => h.slice(0, 7)) : [];
  return {
    id: "preview",
    kind,
    title: d.title.trim() || "Untitled",
    summary: orNull(d.summary) ?? (kind === "recipe" ? orNull(d.recipe.goal) : kind === "editing-tactic" ? orNull(d.tactic.when) : null),
    tags: list(d.tags),
    colors,
    boards: [],
    cover,
    playable,
    source: "stash-studio",
    sourceUrl: kind === "link" || kind === "site-template" ? orNull(d.link.url) : kind === "image" ? orNull(d.sourceUrl) : null,
    packetType: null,
    assetCount: 0,
    typefaces: [],
    hasPrompt: kind === "prompt",
    commercialUse: d.owned,
    origin: "user",
  };
}
