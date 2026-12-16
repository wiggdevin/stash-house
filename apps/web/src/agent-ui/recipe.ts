/**
 * Recipe actions (W2-3, owner: Agent-B; DESIGN.md "Recipe actions"). A generated image keeps its request on the item
 * (`provenance.generation`, written by the job since W1-B). These pure functions turn that record into the make bar's
 * state for one action: prompt, mode, sources, model and settings, count, and one line for anything the record asks
 * that the catalog can no longer give. The record's prompt is data: it is only ever put in the prompt field.
 */
import { GEN_MAX_SOURCES, GEN_SIDE_MAX, GEN_SIDE_MIN, type GenerationProvenance, type GenEstimateRequest, type GenMode, type GenOptions, type GenSource } from "@stash/schema";
import { choiceFields, findModel, resolveChoice, type GenChoice } from "./genOptions";
import { stopName } from "./makeBar";

export const RECIPE_ACTIONS = ["rerun", "remix", "variations", "reference"] as const;
export type RecipeAction = (typeof RECIPE_ACTIONS)[number];

export const ACTION_LABEL: Record<RecipeAction, string> = { rerun: "Re-run", remix: "Remix", variations: "Variations", reference: "Use as reference" };
export const VARIATIONS_COUNT = 4;

/** The selected picture the action starts from: a free image card, or an image layer in a frame. */
export interface RecipeAnchor {
  nodeId: string;
  itemId: string;
  part: string | null;
  /** The frame the layer is in now (a free card: null). The result lands there. */
  frameId: string | null;
  title: string;
}

export interface Recipe {
  action: RecipeAction;
  anchor: RecipeAnchor;
  mode: GenMode;
  prompt: string;
  sources: GenSource[];
  /** The model and settings to put in the picker; null leaves the bar's own choice as it is. */
  choice: GenChoice | null;
  count: number;
  /**
   * The aspect the record asks on the free canvas (null: a frame sets it, or nothing to keep). The request asks it by
   * size, at the current level (`recipeSize`); the price's aspect is checked against it.
   */
  aspect: string | null;
  /** What could not be honoured, in words. Empty when the record was honoured exactly. */
  notes: string[];
}

/** Why a record source is left out (B6): the server's own source check refused it, or the check itself failed. */
export type SourceIssue = { reason: "gone" | "not-image" | "unchecked"; name: string };
export const recipeSourceKey = (source: GenSource): string => JSON.stringify([source.itemId, source.part ?? null]);
const ISSUE_WORDS: Record<SourceIssue["reason"], string> = {
  gone: "no longer in the library",
  "not-image": "not an image the model can read",
  unchecked: "could not be checked",
};

export interface ActionState {
  action: RecipeAction;
  enabled: boolean;
  /** The short hint on the row's right, or why it is off. */
  hint: string;
}

/**
 * The actions a picture offers: all four with a record, Remix and Use as reference without one. `refusal`: the frame
 * the result would land in cannot take a picture now (generationTarget refused it); every action is then off (the menu
 * shows the reason).
 */
export function actionsFor(record: GenerationProvenance | null | undefined, inFrame: boolean, refusal: string | null = null): ActionState[] {
  const remix: ActionState = { action: "remix", enabled: true, hint: "new prompt, this as source" };
  const reference: ActionState = { action: "reference", enabled: true, hint: "empty prompt" };
  const list: ActionState[] = !record ? [remix, reference] : [
    { action: "rerun", enabled: true, hint: "same recipe" },
    remix,
    inFrame ? { action: "variations", enabled: false, hint: "one at a time in a frame" } : { action: "variations", enabled: true, hint: `${VARIATIONS_COUNT} runs` },
    reference,
  ];
  return refusal ? list.map((a) => ({ ...a, enabled: false, hint: "frame cannot take it" })) : list;
}

/** Library remix starts a new item, with just the chosen pictures as sources. */
export function remixRequest(prompt: string, sources: GenSource[], options: GenOptions | null, choice: Partial<GenChoice> | null): GenEstimateRequest {
  return { mode: "remix", prompt, sources, ...(options ? choiceFields(resolveChoice(options, "remix", choice)) : {}) };
}

/** The record's sources with their parts (older items keep only the ids). */
export function recordSources(record: GenerationProvenance): GenSource[] {
  return record.sources ? record.sources.map((s) => ({ itemId: s.itemId, part: s.part })) : record.sourceItemIds.map((itemId) => ({ itemId, part: null }));
}

/** The long side of a level value ("1k" 1024, "1.5k" 1536, "2k" 2048, "4k" 4096), or null (the server's levelSide). */
export function levelSide(value: string | null | undefined): number | null {
  const m = value ? /^(\d+(?:\.\d+)?)k$/.exec(value) : null;
  return m ? Math.round(Number(m[1]) * 1024) : null;
}

/**
 * The request size for the record's aspect at the choice's level (B5): the level's long side (1024 for a model with no
 * level), the other side by the aspect, as the server's pixelSize makes it. Explicit width and height are the only
 * way a request asks an aspect, and the server takes them as the size, so they must be the level's own size. null for
 * 1:1, an aspect that does not parse, or no catalog or choice yet (the server's default size is then used).
 */
export function recipeSize(options: GenOptions | null, choice: GenChoice | null, aspect: string | null | undefined): { width: number; height: number } | null {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspect ?? "");
  if (!m || !options || !choice) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!(w > 0 && h > 0) || w === h) return null;
  const model = findModel(options, choice.model);
  const levelValue = model?.resolution ? choice.resolution : model?.quality?.level ? choice.quality : null;
  const long = levelSide(levelValue) ?? 1024;
  const r = w / h;
  const clamp = (v: number) => Math.max(GEN_SIDE_MIN, Math.min(GEN_SIDE_MAX, Math.round(v)));
  return r >= 1 ? { width: clamp(long), height: clamp(long / r) } : { width: clamp(long * r), height: clamp(long) };
}

/**
 * The recipe's part of a request (B5, W2): mode, sources, the frame target of a frame picture, the size for the
 * record's aspect at the choice's level, and the choice. The live price and the start both build from this, so the
 * price, the confirm's estimate and the started job ask the same values.
 */
export function recipeFields(
  r: Pick<Recipe, "mode" | "sources" | "anchor" | "aspect">,
  options: GenOptions | null,
  choice: GenChoice | null,
  canvasId: string,
): { mode: GenMode; sources: GenSource[]; canvas?: { canvasId: string; frameId: string }; width?: number; height?: number; model?: string; resolution?: string; quality?: string } {
  const size = r.anchor.frameId ? null : recipeSize(options, choice, r.aspect);
  return {
    mode: r.mode,
    sources: r.sources,
    ...(r.anchor.frameId ? { canvas: { canvasId, frameId: r.anchor.frameId } } : {}),
    ...(size ?? {}),
    ...(choice ? choiceFields(choice) : {}),
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The model and settings the record asks, checked against the catalog, with a note for each change. */
function choiceFor(options: GenOptions | null, mode: GenMode, record: GenerationProvenance, notes: string[]): GenChoice | null {
  if (!options) {
    // W6: said, and the recipe is built again when the catalog arrives.
    notes.push("The model list did not load: the record's model and settings apply once it does.");
    return null;
  }
  const asked = { model: record.model, resolution: record.resolution ?? null, quality: record.quality ?? null };
  const c = resolveChoice(options, mode, asked);
  const found = findModel(options, record.model);
  const got = findModel(options, c.model);
  const label = got?.label ?? c.model;
  if (!found) notes.push(`${record.model} is no longer offered: using ${label}.`);
  else if (found.id !== c.model) notes.push(`${found.label} cannot ${mode}: using ${label}.`);
  else {
    for (const [field, words] of [
      ["resolution", "level"],
      ["quality", "quality"],
    ] as const) {
      const want = record[field];
      if (want && c[field] !== want) notes.push(`${label} no longer offers ${words} ${stopName(want)}: using ${c[field] ? stopName(c[field]!) : "its default"}.`);
    }
  }
  return c;
}

/**
 * The bar's state for one action on one picture. `issues` holds the record's sources the server's source check
 * refused, or that could not be checked, by item id and part; each is left out and named. `options` null (the
 * catalog did not load): the choice is left to the bar and the note says so.
 */
export function buildRecipe(
  action: RecipeAction,
  anchor: RecipeAnchor,
  record: GenerationProvenance | null | undefined,
  options: GenOptions | null,
  issues: ReadonlyMap<string, SourceIssue> = new Map(),
): Recipe {
  const notes: string[] = [];
  const self: GenSource[] = [{ itemId: anchor.itemId, part: anchor.part }];
  if (action === "reference") {
    // The picture becomes the source; the prompt is empty; model, settings and count stay as the bar has them.
    return { action, anchor, mode: "remix", prompt: "", sources: self, choice: null, count: 1, aspect: null, notes };
  }
  if (action === "remix") {
    const choice = record ? choiceFor(options, "remix", record, notes) : null;
    return { action, anchor, mode: "remix", prompt: record ? capPrompt(record.prompt, options, choice, notes) : "", sources: self, choice, count: 1, aspect: null, notes };
  }
  if (!record) throw new Error(`${ACTION_LABEL[action]} needs a generation record`);
  // Re-run and Variations: the record's own request.
  let mode: GenMode = record.mode;
  let sources = recordSources(record);
  const left = sources.flatMap((s) => {
    const i = issues.get(recipeSourceKey(s));
    return i ? [`${i.name} (${ISSUE_WORDS[i.reason]})`] : [];
  });
  if (left.length) {
    sources = sources.filter((s) => !issues.has(recipeSourceKey(s)));
    const what = `Left out ${left.join(", ")}`;
    if (mode === "remix" && !sources.length) {
      mode = "generate";
      notes.push(`${what}: this runs as Generate from the prompt.`);
    } else notes.push(`${what}: using the other ${plural(sources.length, "source")}.`);
  }
  const choice = choiceFor(options, mode, record, notes);
  const model = options && choice ? findModel(options, choice.model) : undefined;
  const max = Math.min(GEN_MAX_SOURCES, model ? (model.slots?.find((s) => s.id === "sources")?.max ?? model.limits?.sourcesMax ?? model.maxSources) : GEN_MAX_SOURCES);
  if (sources.length > max) {
    notes.push(`${model?.label ?? "The model"} takes ${max ? `at most ${plural(max, "source image")}` : "no source images"}: using the first ${max}.`);
    sources = sources.slice(0, max);
    if (mode === "remix" && !sources.length) mode = "generate";
  }
  const prompt = capPrompt(record.prompt, options, choice, notes);
  return {
    action,
    anchor,
    mode,
    prompt,
    sources,
    choice,
    // One at a time in a frame (B4): a frame takes one picture.
    count: action === "variations" && !anchor.frameId ? VARIATIONS_COUNT : 1,
    aspect: anchor.frameId ? null : (record.aspect ?? null),
    notes,
  };
}

function capPrompt(prompt: string, options: GenOptions | null, choice: GenChoice | null, notes: string[]): string {
  const model = options && choice ? findModel(options, choice.model) : undefined;
  const max = model?.limits?.promptMax;
  if (!max || prompt.length <= max) return prompt;
  notes.push(`${model.label} takes a prompt up to ${max.toLocaleString("en-US")} characters: the rest was cut.`);
  return prompt.slice(0, max);
}

/** "Re-run of Sunset · remix of 2 sources". */
export function recipeLine(r: Pick<Recipe, "action" | "anchor" | "mode" | "sources">): string {
  const of = `${ACTION_LABEL[r.action]} of ${r.anchor.title || "the picture"}`;
  if (r.action === "reference") return `${of} · source of a remix`;
  return r.mode === "remix" ? `${of} · remix of ${plural(r.sources.length, "source")}` : r.sources.length ? `${of} · ${plural(r.sources.length, "reference")}` : `${of} · from the prompt`;
}
