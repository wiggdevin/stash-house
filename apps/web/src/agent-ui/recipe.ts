import { GEN_MAX_SOURCES, GEN_SIDE_MAX, GEN_SIDE_MIN, type GenerationProvenance, type GenEstimateRequest, type GenMode, type GenOptions, type GenSource } from "@stash/schema";
import { choiceFields, findModel, resolveChoice, type GenChoice } from "./genOptions";
import { stopName } from "./makeBar";
import { maxSourcesOf, plural } from "./shared";

export type RecipeAction = "rerun" | "remix" | "variations" | "reference";
export const ACTION_LABEL: Record<RecipeAction, string> = { rerun: "Re-run", remix: "Remix", variations: "Variations", reference: "Use as reference" };
export interface RecipeAnchor { nodeId: string; itemId: string; part: string | null; frameId: string | null; title: string; }
export interface Recipe { action: RecipeAction; anchor: RecipeAnchor; mode: GenMode; prompt: string; sources: GenSource[]; choice: GenChoice | null; count: number; aspect: string | null; notes: string[]; }
export type SourceIssue = { reason: "gone" | "not-image" | "unchecked"; name: string };
export const recipeSourceKey = (s: GenSource) => JSON.stringify([s.itemId, s.part ?? null]);
const ISSUE_WORDS: Record<SourceIssue["reason"], string> = { gone: "no longer in the library", "not-image": "not an image the model can read", unchecked: "could not be checked" };

export function actionsFor(record: GenerationProvenance | null | undefined, inFrame: boolean, refusal: string | null = null) {
  const remix = { action: "remix" as const, enabled: true, hint: "new prompt, this as source" }, reference = { action: "reference" as const, enabled: true, hint: "empty prompt" };
  const list = !record ? [remix, reference] : [{ action: "rerun" as const, enabled: true, hint: "same recipe" }, remix, { action: "variations" as const, enabled: !inFrame, hint: inFrame ? "one at a time in a frame" : "4 runs" }, reference];
  return refusal ? list.map((a) => ({ ...a, enabled: false, hint: "frame cannot take it" })) : list;
}
export const remixRequest = (prompt: string, sources: GenSource[], options: GenOptions | null, choice: Partial<GenChoice> | null): GenEstimateRequest => ({ mode: "remix", prompt, sources, ...(options ? choiceFields(resolveChoice(options, "remix", choice)) : {}) });
export const recordSources = (r: GenerationProvenance): GenSource[] => r.sources ? r.sources.map((s) => ({ itemId: s.itemId, part: s.part })) : r.sourceItemIds.map((itemId) => ({ itemId, part: null }));
const levelSide = (v: string | null | undefined) => { const m = v ? /^(\d+(?:\.\d+)?)k$/.exec(v) : null; return m ? Math.round(Number(m[1]) * 1024) : null; };

export function recipeSize(options: GenOptions | null, choice: GenChoice | null, aspect: string | null | undefined): { width: number; height: number } | null {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspect ?? "");
  if (!m || !options || !choice) return null;
  const w = Number(m[1]), h = Number(m[2]);
  if (!(w > 0 && h > 0) || w === h) return null;
  const model = findModel(options, choice.model), long = levelSide(model?.resolution ? choice.resolution : model?.quality?.level ? choice.quality : null) ?? 1024;
  const r = w / h, clamp = (v: number) => Math.max(GEN_SIDE_MIN, Math.min(GEN_SIDE_MAX, Math.round(v)));
  return r >= 1 ? { width: clamp(long), height: clamp(long / r) } : { width: clamp(long * r), height: clamp(long) };
}
export function recipeFields(r: Pick<Recipe, "mode" | "sources" | "anchor" | "aspect">, options: GenOptions | null, choice: GenChoice | null, canvasId: string): Omit<GenEstimateRequest, "prompt"> {
  return { mode: r.mode, sources: r.sources, ...(r.anchor.frameId ? { canvas: { canvasId, frameId: r.anchor.frameId } } : recipeSize(options, choice, r.aspect) ?? {}), ...(choice ? choiceFields(choice) : {}) };
}

function choiceFor(options: GenOptions | null, mode: GenMode, record: GenerationProvenance, notes: string[]): GenChoice | null {
  if (!options) { notes.push("The model list did not load: the record's model and settings apply once it does."); return null; }
  const c = resolveChoice(options, mode, { model: record.model, resolution: record.resolution ?? null, quality: record.quality ?? null });
  const found = findModel(options, record.model), label = findModel(options, c.model)?.label ?? c.model;
  if (!found) notes.push(`${record.model} is no longer offered: using ${label}.`);
  else if (found.id !== c.model) notes.push(`${found.label} cannot ${mode}: using ${label}.`);
  else for (const [f, w] of [["resolution", "level"], ["quality", "quality"]] as const) if (record[f] && c[f] !== record[f]) notes.push(`${label} no longer offers ${w} ${stopName(record[f]!)}: using ${c[f] ? stopName(c[f]!) : "its default"}.`);
  return c;
}
function capPrompt(prompt: string, options: GenOptions | null, choice: GenChoice | null, notes: string[]): string {
  const model = options && choice ? findModel(options, choice.model) : undefined, max = model?.limits?.promptMax;
  if (!max || prompt.length <= max) return prompt;
  notes.push(`${model.label} takes a prompt up to ${max.toLocaleString("en-US")} characters: the rest was cut.`);
  return prompt.slice(0, max);
}

export function buildRecipe(action: RecipeAction, anchor: RecipeAnchor, record: GenerationProvenance | null | undefined, options: GenOptions | null, issues: ReadonlyMap<string, SourceIssue> = new Map()): Recipe {
  const notes: string[] = [], self: GenSource[] = [{ itemId: anchor.itemId, part: anchor.part }];
  if (action === "reference") return { action, anchor, mode: "remix", prompt: "", sources: self, choice: null, count: 1, aspect: null, notes };
  if (action === "remix") { const choice = record ? choiceFor(options, "remix", record, notes) : null; return { action, anchor, mode: "remix", prompt: record ? capPrompt(record.prompt, options, choice, notes) : "", sources: self, choice, count: 1, aspect: null, notes }; }
  if (!record) throw new Error(`${ACTION_LABEL[action]} needs a generation record`);
  let mode: GenMode = record.mode, sources = recordSources(record);
  const left = sources.flatMap((s) => { const i = issues.get(recipeSourceKey(s)); return i ? [`${i.name} (${ISSUE_WORDS[i.reason]})`] : []; });
  if (left.length) {
    sources = sources.filter((s) => !issues.has(recipeSourceKey(s)));
    const what = `Left out ${left.join(", ")}`;
    if (mode === "remix" && !sources.length) { mode = "generate"; notes.push(`${what}: this runs as Generate from the prompt.`); }
    else notes.push(`${what}: using the other ${plural(sources.length, "source")}.`);
  }
  const choice = choiceFor(options, mode, record, notes), model = options && choice ? findModel(options, choice.model) : undefined;
  const max = Math.min(GEN_MAX_SOURCES, model ? maxSourcesOf(model) : GEN_MAX_SOURCES);
  if (sources.length > max) {
    notes.push(`${model?.label ?? "The model"} takes ${max ? `at most ${plural(max, "source image")}` : "no source images"}: using the first ${max}.`);
    sources = sources.slice(0, max);
    if (mode === "remix" && !sources.length) mode = "generate";
  }
  return { action, anchor, mode, prompt: capPrompt(record.prompt, options, choice, notes), sources, choice, count: action === "variations" && !anchor.frameId ? 4 : 1, aspect: anchor.frameId ? null : (record.aspect ?? null), notes };
}

export function recipeLine(r: Pick<Recipe, "action" | "anchor" | "mode" | "sources">): string {
  const of = `${ACTION_LABEL[r.action]} of ${r.anchor.title || "the picture"}`;
  return r.action === "reference" ? `${of} · source of a remix` : r.mode === "remix" ? `${of} · remix of ${plural(r.sources.length, "source")}` : r.sources.length ? `${of} · ${plural(r.sources.length, "reference")}` : `${of} · from the prompt`;
}
