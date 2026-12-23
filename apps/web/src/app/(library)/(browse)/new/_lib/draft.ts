import { CreateItemInputSchema, type CreatableKind, type CreateItemInput, type ItemSummary, type MediaRef, type SizedMedia } from "@stash/schema";
import type { z } from "zod";

export interface LocalMedia { file: File; previewUrl: string; kind: "image" | "video"; width: number | null; height: number | null; durationS: number | null; poster: { file: File; previewUrl: string } | null; }
type StepDraft = { key: string; title: string; body: string; tool: string; atS: string; media: LocalMedia | null };
export interface Draft {
  title: string; summary: string; tags: string; owned: boolean;
  link: { url: string; description: string }; prompt: { text: string; targetModel: string };
  palette: { swatches: { key: string; name: string; hex: string }[] };
  recipe: { domain: string; goal: string; tools: string; difficulty: "" | "easy" | "medium" | "hard"; durationMin: string; ingredients: { key: string; name: string; amount: string }[]; steps: StepDraft[]; result: LocalMedia | null };
  tactic: { domain: string; when: string; how: string; pitfalls: string; params: { key: string; name: string; def: string; min: string; max: string }[]; timestamps: { key: string; atS: string; label: string }[]; before: LocalMedia | null; after: LocalMedia | null };
  site: { tech: string }; media: LocalMedia | null; sourceUrl: string; fetchedSourceUrl: string | null;
}
export type Resolve = (m: LocalMedia, which: "file" | "poster") => MediaRef;

let seq = 0;
export const key = () => `k${++seq}`;
export const emptyStep = (): StepDraft => ({ key: key(), title: "", body: "", tool: "", atS: "", media: null });
export const emptyDraft = (): Draft => ({
  title: "", summary: "", tags: "", owned: false, link: { url: "", description: "" }, prompt: { text: "", targetModel: "" },
  palette: { swatches: [{ key: key(), name: "", hex: "#3E46FF" }] },
  recipe: { domain: "video-edit", goal: "", tools: "", difficulty: "", durationMin: "", ingredients: [], steps: [emptyStep()], result: null },
  tactic: { domain: "video-edit", when: "", how: "", pitfalls: "", params: [], timestamps: [], before: null, after: null },
  site: { tech: "" }, media: null, sourceUrl: "", fetchedSourceUrl: null,
});

const list = (s: string, sep: RegExp = /,/) => s.split(sep).map((x) => x.trim()).filter(Boolean);
const num = (s: string) => { const t = s.trim(); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : Number.NaN; };
const orNull = (s: string) => s.trim() || null;

export const withArticle = { image: "an image", video: "a video" } as const;
export const promptVariables = (text: string) => [...new Set([...text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]!))];
export const placeholderResolve: Resolve = (m, which) => ({ root: "store", path: `uploads/u_${"0".repeat(32)}.${which === "poster" || m.kind === "image" ? "png" : "mp4"}` });
const previewResolve: Resolve = (m, which) => ({ root: "remote", url: which === "poster" ? (m.poster?.previewUrl ?? m.previewUrl) : m.previewUrl });

export function uploadsOf(kind: CreatableKind, d: Draft): File[] {
  const files: File[] = [];
  toCreateInput(kind, d, (m, which) => { const f = which === "poster" ? m.poster?.file : m.file; if (f && !files.includes(f)) files.push(f); return placeholderResolve(m, which); }, null);
  return files;
}
export const draftPreviewUrls = (d: Draft) => [d.media, d.recipe.result, ...d.recipe.steps.map((s) => s.media), d.tactic.before, d.tactic.after].flatMap((m) => (m ? [m.previewUrl, ...(m.poster ? [m.poster.previewUrl] : [])] : []));

function sizedOf(m: LocalMedia | null, resolve: Resolve): SizedMedia | null {
  if (!m) return null;
  const ref = m.kind === "video" ? (m.poster ? resolve(m, "poster") : null) : resolve(m, "file");
  return ref ? { media: ref, width: m.width, height: m.height } : null;
}

export function toCreateInput(kind: CreatableKind, d: Draft, resolve: Resolve, boardId: string | null): unknown {
  const common = { kind, title: d.title.trim(), summary: orNull(d.summary), tags: list(d.tags), owned: d.owned, boardId };
  switch (kind) {
    case "link": return { ...common, payload: { url: d.link.url.trim(), description: orNull(d.link.description) } };
    case "prompt": return { ...common, payload: { text: d.prompt.text, targetModel: orNull(d.prompt.targetModel), variables: promptVariables(d.prompt.text).map((name) => ({ name })) } };
    case "palette": return { ...common, payload: { swatches: d.palette.swatches.map((s) => ({ name: s.name.trim() || undefined, hex: s.hex.trim() })) } };
    case "recipe": return { ...common, payload: { domain: d.recipe.domain.trim(), goal: d.recipe.goal.trim(), tools: list(d.recipe.tools), difficulty: d.recipe.difficulty || null, durationMin: num(d.recipe.durationMin), ingredients: d.recipe.ingredients.filter((g) => g.name.trim()).map((g) => ({ name: g.name.trim(), amount: orNull(g.amount) })), steps: d.recipe.steps.map((s) => ({ title: s.title.trim(), body: s.body, tool: orNull(s.tool), atS: num(s.atS), media: sizedOf(s.media, resolve) })), result: sizedOf(d.recipe.result, resolve) } };
    case "editing-tactic": return { ...common, payload: { domain: d.tactic.domain.trim(), when: d.tactic.when.trim(), how: list(d.tactic.how, /\n/), pitfalls: list(d.tactic.pitfalls, /\n/), params: d.tactic.params.filter((p) => p.name.trim()).map((p) => { const n = num(p.def); return { name: p.name.trim(), default: p.def.trim() === "" ? null : Number.isNaN(n ?? 0) ? p.def.trim() : n, min: num(p.min), max: num(p.max) }; }), timestamps: d.tactic.timestamps.filter((x) => x.label.trim() || x.atS.trim()).map((x) => ({ atS: num(x.atS), label: x.label.trim() })), before: sizedOf(d.tactic.before, resolve), after: sizedOf(d.tactic.after, resolve) } };
    case "image": return { ...common, ...(d.sourceUrl.trim() && { sourceUrl: d.sourceUrl.trim() }), payload: d.media ? { media: resolve(d.media, "file"), width: d.media.width, height: d.media.height } : {} };
    case "video": return { ...common, payload: d.media ? { media: resolve(d.media, "file"), poster: d.media.poster ? resolve(d.media, "poster") : null, width: d.media.width, height: d.media.height, durationS: d.media.durationS } : {} };
    case "site-template": { const url = d.link.url.trim(), shot = sizedOf(d.media, resolve); return { ...common, payload: { demoUrl: url, pages: shot ? [{ name: "Home", url: url || null, media: shot }] : [], tech: list(d.site.tech) } }; }
  }
}

export function validate(kind: CreatableKind, d: Draft): { ok: true; input: CreateItemInput } | { ok: false; errors: string[] } {
  if ((kind === "image" || kind === "video") && !d.media) return { ok: false, errors: [`Pick ${withArticle[kind]} file.`] };
  if (d.media && (kind === "image" || kind === "video") && d.media.kind !== kind) return { ok: false, errors: [`That file is not ${withArticle[kind]}.`] };
  if (kind === "site-template" && d.media?.kind !== "image") return { ok: false, errors: ["Pick a screenshot of the site."] };
  const frameless = (m: LocalMedia | null) => m?.kind === "video" && !m.poster;
  const noFrame = kind === "recipe" ? [...d.recipe.steps.map((s, i) => (frameless(s.media) ? `Step ${i + 1} media` : null)), frameless(d.recipe.result) ? "Result" : null]
    : kind === "editing-tactic" ? [frameless(d.tactic.before) ? "Before" : null, frameless(d.tactic.after) ? "After" : null] : [];
  const frameErrors = noFrame.filter((x): x is string => x !== null).map((w) => `${w}: Could not read a frame from that video. Pick another file.`);
  if (frameErrors.length) return { ok: false, errors: frameErrors.slice(0, 6) };
  const r = CreateItemInputSchema.safeParse(toCreateInput(kind, d, placeholderResolve, null));
  if (r.success) return { ok: true, input: r.data };
  return { ok: false, errors: [...new Set(r.error.issues.map(problem))].slice(0, 6) };
}

function problem(i: z.core.$ZodIssue): string {
  if (i.code === "too_small" && (i.origin === "string" || (i.origin === "array" && i.minimum === 1))) return `${label(i.path)} is required.`;
  if (i.code === "invalid_format" && i.format === "url") return "Enter a full web address.";
  return `${label(i.path)}: ${i.message}`;
}

function label(path: PropertyKey[]): string {
  const p = path.filter((x) => x !== "payload").map(String);
  if (p[0] === "steps" && p[1] !== undefined) return `Step ${Number(p[1]) + 1} ${p.slice(2).join(" ")}`.trim();
  if (p[0] === "swatches" && p[1] !== undefined) return `Swatch ${Number(p[1]) + 1}`;
  if (p[0] === "sourceUrl") return "Source address";
  if (p[0] === "url" || p[0] === "demoUrl") return "URL";
  const name = p.join(" ") || "Item";
  return name[0]!.toUpperCase() + name.slice(1);
}

export function previewSummary(kind: CreatableKind, d: Draft): ItemSummary {
  const p = (toCreateInput(kind, d, previewResolve, null) as { payload: Record<string, unknown> }).payload;
  const cover: SizedMedia | null = kind === "image" && d.media ? { media: previewResolve(d.media, "file"), width: d.media.width, height: d.media.height }
    : kind === "video" && d.media ? (d.media.poster ? { media: previewResolve(d.media, "poster"), width: d.media.width, height: d.media.height } : null)
    : kind === "recipe" ? ((p.result as SizedMedia | null) ?? (p.steps as { media: SizedMedia | null }[]).find((s) => s.media)?.media ?? null)
    : kind === "editing-tactic" ? ((p.after as SizedMedia | null) ?? (p.before as SizedMedia | null) ?? null)
    : kind === "site-template" ? ((p.pages as { media: SizedMedia }[])[0]?.media ?? null) : null;
  return {
    id: "preview", kind, title: d.title.trim() || "Untitled",
    summary: orNull(d.summary) ?? (kind === "recipe" ? orNull(d.recipe.goal) : kind === "editing-tactic" ? orNull(d.tactic.when) : null),
    tags: list(d.tags),
    colors: kind === "palette" ? d.palette.swatches.map((s) => s.hex.toUpperCase()).filter((h) => /^#[0-9A-F]{6}/.test(h)).map((h) => h.slice(0, 7)) : [],
    boards: [], cover, playable: kind === "video" && d.media ? previewResolve(d.media, "file") : null, source: "stash-studio",
    sourceUrl: kind === "link" || kind === "site-template" ? orNull(d.link.url) : kind === "image" ? orNull(d.sourceUrl) : null,
    packetType: null, assetCount: 0, typefaces: [], hasPrompt: kind === "prompt", commercialUse: d.owned, origin: "user",
  };
}
