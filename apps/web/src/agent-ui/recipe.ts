import { GEN_MAX_SOURCES, GEN_SIDE_MAX, GEN_SIDE_MIN, type GenerationProvenance, type GenEstimateRequest, type GenMode, type GenOptions, type GenSource } from "@stash/schema";
import { choiceFields, findModel, resolveChoice, type GenChoice } from "./genOptions";
import { stopName } from "./makeBar";

export const RECIPE_ACTIONS = ["rerun", "remix", "variations", "reference"] as const;
export type RecipeAction = (typeof RECIPE_ACTIONS)[number];
export const ACTION_LABEL: Record<RecipeAction, string> = { rerun: "Re-run", remix: "Remix", variations: "Variations", reference: "Use as reference" };
export const VARIATIONS_COUNT = 4;
export interface RecipeAnchor { nodeId: string; itemId: string; part: string | null; frameId: string | null; title: string; }
export interface Recipe { action: RecipeAction; anchor: RecipeAnchor; mode: GenMode; prompt: string; sources: GenSource[]; choice: GenChoice | null; count: number; aspect: string | null; notes: string[]; }
export type SourceIssue = { reason: "gone" | "not-image" | "unchecked"; name: string };
export interface ActionState { action: RecipeAction; enabled: boolean; hint: string; }
export const recipeSourceKey = (s: GenSource): string => JSON.stringify([s.itemId, s.part ?? null]);
const ISSUE_WORDS: Record<SourceIssue["reason"], string> = { gone: "no longer in the library", "not-image": "not an image the model can read", unchecked: "could not be checked" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function actionsFor(record: GenerationProvenance | null | undefined, inFrame: boolean, refusal: string | null = null): ActionState[] {
  const remix: ActionState = { action: "remix", enabled: true, hint: "new prompt, this as source" }, reference: ActionState = { action: "reference", enabled: true, hint: "empty prompt" };
  const list: ActionState[] = !record ? [remix, reference] : [{ action: "rerun", enabled: true, hint: "same recipe" }, remix, inFrame ? { action: "variations", enabled: false, hint: "one at a time in a frame" } : { action: "variations", enabled: true, hint: `${VARIATIONS_COUNT} runs` }, reference];
  return refusal ? list.map((a) => ({ ...a, enabled: false, hint: "frame cannot take it" })) : list;
}
export const remixRequest = (prompt: string, sources: GenSource[], options: GenOptions | null, choice: Partial<GenChoice> | null): GenEstimateRequest => ({ mode: "remix", prompt, sources, ...(options ? choiceFields(resolveChoice(options, "remix", choice)) : {}) });
export const recordSources = (r: GenerationProvenance): GenSource[] => r.sources ? r.sources.map((s) => ({ itemId: s.itemId, part: s.part })) : r.sourceItemIds.map((itemId) => ({ itemId, part: null }));
export const levelSide = (value: string | null | undefined): number | null => { const m = value ? /^(\d+(?:\.\d+)?)k$/.exec(value) : null; return m ? Math.round(Number(m[1]) * 1024) : null; };

export function recipeSize(options: GenOptions | null, choice: GenChoice | null, aspect: string | null | undefined): { width: number; height: number } | null {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspect ?? "");
  if (!m || !options || !choice) return null;
  const w = Number(m[1]), h = Number(m[2]);
  if (!(w > 0 && h > 0) || w === h) return null;
  const model = findModel(options, choice.model), long = levelSide(model?.resolution ? choice.resolution : model?.quality?.level ? choice.quality : null) ?? 1024;
  const r = w / h, clamp = (v: number) => Math.max(GEN_SIDE_MIN, Math.min(GEN_SIDE_MAX, Math.round(v)));
  return r >= 1 ? { width: clamp(long), height: clamp(long / r) } : { width: clamp(long * r), height: clamp(long) };
}
export function recipeFields(r: Pick<Recipe, "mode" | "sources" | "anchor" | "aspect">, options: GenOptions | null, choice: GenChoice | null, canvasId: string) {
  const size = r.anchor.frameId ? null : recipeSize(options, choice, r.aspect);
  return { mode: r.mode, sources: r.sources, ...(r.anchor.frameId ? { canvas: { canvasId, frameId: r.anchor.frameId } } : {}), ...(size ?? {}), ...(choice ? choiceFields(choice) : {}) };
}

function choiceFor(options: GenOptions | null, mode: GenMode, record: GenerationProvenance, notes: string[]): GenChoice | null {
  if (!options) { notes.push("The model list did not load: the record's model and settings apply once it does."); return null; }
  const c = resolveChoice(options, mode, { model: record.model, resolution: record.resolution ?? null, quality: record.quality ?? null });
  const found = findModel(options, record.model), label = findModel(options, c.model)?.label ?? c.model;
  if (!found) notes.push(`${record.model} is no longer offered: using ${label}.`);
  else if (found.id !== c.model) notes.push(`${found.label} cannot ${mode}: using ${label}.`);
  else for (const [field, words] of [["resolution", "level"], ["quality", "quality"]] as const) {
    const want = record[field];
    if (want && c[field] !== want) notes.push(`${label} no longer offers ${words} ${stopName(want)}: using ${c[field] ? stopName(c[field]!) : "its default"}.`);
  }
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
  const max = Math.min(GEN_MAX_SOURCES, model ? (model.slots?.find((s) => s.id === "sources")?.max ?? model.limits?.sourcesMax ?? model.maxSources) : GEN_MAX_SOURCES);
  if (sources.length > max) {
    notes.push(`${model?.label ?? "The model"} takes ${max ? `at most ${plural(max, "source image")}` : "no source images"}: using the first ${max}.`);
    sources = sources.slice(0, max);
    if (mode === "remix" && !sources.length) mode = "generate";
  }
  return { action, anchor, mode, prompt: capPrompt(record.prompt, options, choice, notes), sources, choice, count: action === "variations" && !anchor.frameId ? VARIATIONS_COUNT : 1, aspect: anchor.frameId ? null : (record.aspect ?? null), notes };
}

export function recipeLine(r: Pick<Recipe, "action" | "anchor" | "mode" | "sources">): string {
  const of = `${ACTION_LABEL[r.action]} of ${r.anchor.title || "the picture"}`;
  if (r.action === "reference") return `${of} · source of a remix`;
  return r.mode === "remix" ? `${of} · remix of ${plural(r.sources.length, "source")}` : r.sources.length ? `${of} · ${plural(r.sources.length, "reference")}` : `${of} · from the prompt`;
}
