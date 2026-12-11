/**
 * Generation options (brief 2026-12-08 G1, amendment G-A1): one static table per provider is the one allow list of
 * models, levels, qualities, aspects and source counts. `normalizeChoice` turns a request into a full, concrete
 * choice once; the estimate, the job and the provider call all use that choice. Anything the table does not offer is
 * refused here, before any provider call. No discovery at request time and no prices (prices come from the estimate).
 */
import type { GenMode, GenModelOption, GenOptionParam, GenOptions, GenProvider } from "@stash/schema";
import { nearestAspect } from "./types";

/** A model in a provider table: what the client sees plus the server-only aspects and pinned flags. */
export interface ModelEntry extends GenModelOption {
  /** Aspect ratios this model offers; the request's width:height maps to the nearest one. Never "auto". */
  aspects: readonly string[];
  /** CLI flags pinned on every call (cost and create alike): batch size 1, PNG output, a default thinking level. */
  fixed: Readonly<Record<string, string>>;
}

export interface ProviderTable {
  provider: GenProvider;
  livePrice: boolean;
  defaults: Record<GenMode, string>;
  models: readonly ModelEntry[];
}

/** The full, concrete choice one call runs with. null where the model has no such option. */
export interface GenChoice {
  model: string;
  resolution: string | null;
  quality: string | null;
  aspect: string;
  sourceCount: number;
}

/** A request the table refuses (unknown model, a level the model lacks, too many sources). Our own words only. */
export class ChoiceError extends Error {}

export interface ChoiceRequest {
  model?: string;
  resolution?: string;
  quality?: string;
  width?: number;
  height?: number;
  /** The target frame (W1-B1): its shape sets the aspect, and its size raises a default level that is too small. */
  frame?: { width: number; height: number };
  sourceCount: number;
}

/** The long side of a level value ("1k" 1024, "1.5k" 1536, "2k" 2048, "4k" 4096), or null for a non-level value. */
export function levelSide(value: string | null): number | null {
  const m = value ? /^(\d+(?:\.\d+)?)k$/.exec(value) : null;
  return m ? Math.round(Number(m[1]) * 1024) : null;
}

/** Which option is the model's level: its resolution, else a quality marked as the level (Soul). */
function levelParam(entry: ModelEntry): "resolution" | "quality" | null {
  if (entry.resolution) return "resolution";
  return entry.quality?.level ? "quality" : null;
}

/** w:h of an aspect id ("16:9"). */
function aspectRatio(aspect: string): number {
  const [w, h] = aspect.split(":").map(Number);
  return w && h ? w / h : 1;
}

/** The pixel size a choice is made at: the level's long side at the choice's aspect (1024 for a model with no level). */
export function pixelSize(table: ProviderTable, choice: GenChoice): { width: number; height: number } {
  const entry = findModel(table, choice.model);
  const lp = entry ? levelParam(entry) : null;
  const long = (lp && levelSide(choice[lp])) || 1024;
  const r = aspectRatio(choice.aspect);
  return r >= 1 ? { width: long, height: Math.round(long / r) } : { width: Math.round(long * r), height: long };
}

/** How a choice fits its frame: `crop` when the shapes differ, `smaller` when the picture does not cover the frame. */
export function frameFit(table: ProviderTable, choice: GenChoice, frame: { width: number; height: number }): { crop: boolean; smaller: boolean } {
  const px = pixelSize(table, choice);
  return {
    crop: Math.abs(Math.log(aspectRatio(choice.aspect)) - Math.log(frame.width / frame.height)) > 0.02,
    smaller: px.width < frame.width || px.height < frame.height,
  };
}

const param = (values: string[], dflt: string, level?: true): GenOptionParam => ({ values, default: dflt, ...(level ? { level } : {}) });

/** The model entry for an id or one of its aliases, or null. */
export function findModel(table: ProviderTable, id: string): ModelEntry | null {
  return table.models.find((m) => m.id === id || m.aliases?.includes(id)) ?? null;
}

export function normalizeChoice(table: ProviderTable, mode: GenMode, req: ChoiceRequest): GenChoice {
  const asked = req.model ?? table.defaults[mode];
  const entry = findModel(table, asked);
  if (!entry) throw new ChoiceError(`${asked.slice(0, 100)} is not an image model ${table.provider} offers here`);
  if (!entry.modes.includes(mode)) throw new ChoiceError(`${entry.label} cannot ${mode}`);
  const pick = (name: "resolution" | "quality", p: GenOptionParam | null, value: string | undefined): string | null => {
    if (!p) {
      if (value !== undefined) throw new ChoiceError(`${entry.label} has no ${name === "resolution" ? "level" : "quality"} to choose`);
      return null;
    }
    const v = value ?? p.default;
    if (!p.values.includes(v)) throw new ChoiceError(`${entry.label} has no ${name} ${v.slice(0, 20)}`);
    return v;
  };
  const resolution = pick("resolution", entry.resolution, req.resolution);
  const quality = pick("quality", entry.quality, req.quality);
  if (req.sourceCount > entry.maxSources) {
    throw new ChoiceError(entry.maxSources ? `${entry.label} takes at most ${entry.maxSources} source ${entry.maxSources === 1 ? "image" : "images"}` : `${entry.label} takes no source images`);
  }
  const choice: GenChoice = {
    model: entry.id,
    resolution,
    quality,
    aspect: req.frame ? nearestAspect(req.frame.width, req.frame.height, entry.aspects) : nearestAspect(req.width, req.height, entry.aspects),
    sourceCount: req.sourceCount,
  };
  // A frame raises the default level to the lowest one that covers it (the top one when none does). A named level is kept.
  const lp = levelParam(entry);
  const p = lp && entry[lp];
  if (req.frame && lp && p && req[lp] === undefined && frameFit(table, choice, req.frame).smaller) {
    const from = levelSide(choice[lp]) ?? 0;
    const up = p.values.filter((v) => (levelSide(v) ?? 0) > from).sort((a, b) => levelSide(a)! - levelSide(b)!);
    choice[lp] = up.find((v) => !frameFit(table, { ...choice, [lp]: v }, req.frame!).smaller) ?? up.at(-1) ?? choice[lp];
  }
  return choice;
}

/** The client's view of a table (GET /api/generate/options): no aspects, no pinned flags, no prices. */
export function publicOptions(table: ProviderTable, paidRun: boolean): GenOptions {
  return {
    provider: table.provider,
    paidRun,
    livePrice: table.livePrice,
    defaults: { ...table.defaults },
    models: table.models.map(({ aspects: _a, fixed: _f, ...m }) => m),
  };
}

// ---- Higgsfield (checked 2026-12-08 with `higgsfield model get <id> --json`; fixtures in apps/web/test/agent/server/fixtures/higgsfield-models)

const NB_ASPECTS = ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
const GPT_ASPECTS = ["1:1", "4:3", "3:4", "16:9", "21:9", "9:16", "3:2", "2:3", "4:5", "5:4"] as const;
const SOUL_ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] as const;
const REFS = 4;

// Reference prices: test/agent/server/fixtures/higgsfield-ref-price-matrix.json (`generate cost` with 0-4 existing ids, 2026-12-08).
export const HIGGSFIELD_TABLE: ProviderTable = {
  provider: "higgsfield",
  livePrice: true,
  defaults: { generate: "nano_banana_2", remix: "nano_banana_2" },
  models: [
    // nano_banana_2 is the CLI's alias of nano_banana_pro: one entry, the old id stays the default (G-A2).
    { id: "nano_banana_2", label: "Nano Banana Pro", kind: "image", modes: ["generate", "remix"], aliases: ["nano_banana_pro"], resolution: param(["1k", "2k", "4k"], "2k"), quality: null, maxSources: REFS, aspects: NB_ASPECTS, fixed: {} },
    // One level, no slider; its thinking flag is pinned to the CLI default.
    { id: "nano_banana_2_lite", label: "Nano Banana 2 Lite", kind: "image", modes: ["generate", "remix"], resolution: param(["1k"], "1k"), quality: null, maxSources: REFS, aspects: NB_ASPECTS, fixed: { thinking: "HIGH" } },
    // Stops at 4K on purpose (8K is left out).
    { id: "nano_banana_3", label: "Nano Banana 3", kind: "image", modes: ["generate"], resolution: param(["1k", "2k", "4k"], "1k"), quality: null, maxSources: 0, aspects: NB_ASPECTS, fixed: { batch_size: "1", output_format: "png", thinking_level: "medium" } },
    { id: "gpt_image_2", label: "GPT Image 2", kind: "image", modes: ["generate", "remix"], resolution: param(["1k", "2k", "4k"], "2k"), quality: param(["low", "medium", "high"], "high"), maxSources: REFS, aspects: GPT_ASPECTS, fixed: {} },
    // `auto` is not an ordered quality stop: left out.
    { id: "gpt_image_2_6", label: "GPT Image 2.6", kind: "image", modes: ["generate"], resolution: param(["1k", "2k", "4k"], "1k"), quality: param(["low", "medium", "high", "xhigh", "max"], "low"), maxSources: 0, aspects: [...GPT_ASPECTS], fixed: { batch_size: "1", output_format: "png" } },
    // No resolution flag: its quality values are its level. One reference at most; no 21:9.
    { id: "text2image_soul_v2", label: "Higgsfield Soul 2.0", kind: "image", modes: ["generate", "remix"], resolution: null, quality: param(["1.5k", "2k"], "2k", true), maxSources: 1, aspects: SOUL_ASPECTS, fixed: {} },
  ],
};

// ---- Mock: a matching table that spends nothing unless the mock-credit test setting is on.

export const MOCK_DEFAULT_MODEL = "mock-image-1";
const ALL_ASPECTS = ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;

export const MOCK_TABLE: ProviderTable = {
  provider: "mock",
  livePrice: true,
  defaults: { generate: MOCK_DEFAULT_MODEL, remix: MOCK_DEFAULT_MODEL },
  models: [
    // The default level is the first, so the default call costs exactly STASH_MOCK_GEN_CREDITS.
    { id: MOCK_DEFAULT_MODEL, label: "Mock image", kind: "image", modes: ["generate", "remix"], resolution: param(["1k", "2k", "4k"], "1k"), quality: null, maxSources: REFS, aspects: ALL_ASPECTS, fixed: {} },
    { id: "mock-image-hq", label: "Mock image HQ", kind: "image", modes: ["generate", "remix"], resolution: param(["1k", "2k"], "1k"), quality: param(["low", "high"], "low"), maxSources: REFS, aspects: ALL_ASPECTS, fixed: {} },
    { id: "mock-image-lite", label: "Mock image lite", kind: "image", modes: ["generate", "remix"], resolution: param(["1k"], "1k"), quality: null, maxSources: 1, aspects: ALL_ASPECTS, fixed: {} },
  ],
};

/** Mock credits for a choice: `base` (STASH_MOCK_GEN_CREDITS, default 0) times the level step times the quality step. */
export function mockCredits(base: number, choice: GenChoice): number {
  const entry = findModel(MOCK_TABLE, choice.model);
  const step = (p: GenOptionParam | null | undefined, v: string | null) => (p && v ? Math.max(0, p.values.indexOf(v)) + 1 : 1);
  return base * step(entry?.resolution, choice.resolution) * step(entry?.quality, choice.quality);
}
