import { GEN_PROMPT_MAX, GEN_SIDE_MAX, GEN_SIDE_MIN, type GenInputSlot, type GenLimits, type GenMode, type GenModelOption, type GenOptionParam, type GenOptions, type GenProvider, type GenSetting } from "@stash/schema";
import { nearestAspect } from "./types";

export interface ModelRow extends Omit<GenModelOption, "settings" | "slots" | "limits"> { aspects: readonly string[]; fixed: Readonly<Record<string, string>>; sourceMaxBytes?: number; }
interface CatalogSetting extends GenSetting { id: "resolution" | "quality"; }
export interface ModelEntry extends ModelRow { settings: readonly CatalogSetting[]; slots: readonly GenInputSlot[]; limits: GenLimits; }
export interface ProviderTable { provider: GenProvider; livePrice: boolean; defaults: Record<GenMode, string>; models: readonly ModelEntry[]; }
export interface GenChoice { model: string; resolution: string | null; quality: string | null; aspect: string; sourceCount: number; }
export class ChoiceError extends Error {}
interface ChoiceRequest { model?: string; resolution?: string; quality?: string; width?: number; height?: number; aspect?: string; frame?: { width: number; height: number }; sourceCount: number; }

function catalogEntry(row: ModelRow): ModelEntry {
  const settings: CatalogSetting[] = [
    ...(row.resolution ? [{ id: "resolution" as const, label: "Level", values: row.resolution.values, default: row.resolution.default, level: true as const }] : []),
    ...(row.quality ? [{ id: "quality" as const, label: row.quality.level ? "Level" : "Quality", values: row.quality.values, default: row.quality.default, ...(row.quality.level ? { level: true as const } : {}) }] : []),
  ];
  const slots: GenInputSlot[] = [
    { id: "prompt", label: "Prompt", max: 1, requiredIn: [...row.modes] },
    ...(row.maxSources > 0 ? [{ id: "sources" as const, label: "Source images", max: row.maxSources, requiredIn: row.modes.filter((m) => m === "remix") }] : []),
  ];
  return { ...row, settings, slots, limits: { promptMax: GEN_PROMPT_MAX, sourcesMax: row.maxSources, sideMin: GEN_SIDE_MIN, sideMax: GEN_SIDE_MAX, ...(row.sourceMaxBytes ? { sourceBytesMax: row.sourceMaxBytes } : {}) } };
}

export const levelSide = (value: string | null): number | null => {
  const m = value ? /^(\d+(?:\.\d+)?)k$/.exec(value) : null;
  return m ? Math.round(Number(m[1]) * 1024) : null;
};
const levelParam = (entry: ModelEntry): "resolution" | "quality" | null => (entry.resolution ? "resolution" : entry.quality?.level ? "quality" : null);
const aspectRatio = (aspect: string) => { const [w, h] = aspect.split(":").map(Number); return w && h ? w / h : 1; };

export function pixelSize(table: ProviderTable, choice: GenChoice): { width: number; height: number } {
  const entry = findModel(table, choice.model), lp = entry ? levelParam(entry) : null;
  const long = (lp && levelSide(choice[lp])) || 1024, r = aspectRatio(choice.aspect);
  return r >= 1 ? { width: long, height: Math.round(long / r) } : { width: Math.round(long * r), height: long };
}

export function frameFit(table: ProviderTable, choice: GenChoice, frame: { width: number; height: number }): { crop: boolean; smaller: boolean } {
  const px = pixelSize(table, choice);
  return { crop: Math.abs(Math.log(aspectRatio(choice.aspect)) - Math.log(frame.width / frame.height)) > 0.02, smaller: px.width < frame.width || px.height < frame.height };
}

const param = (values: string[], dflt: string, level?: true): GenOptionParam => ({ values, default: dflt, ...(level ? { level } : {}) });
export const catalog = (rows: readonly ModelRow[]): readonly ModelEntry[] => rows.map(catalogEntry);
export const findModel = (table: ProviderTable, id: string): ModelEntry | null =>
  table.models.find((m) => m.id === id || m.aliases?.includes(id)) ?? null;

export function normalizeChoice(table: ProviderTable, mode: GenMode, req: ChoiceRequest): GenChoice {
  const asked = req.model ?? table.defaults[mode], entry = findModel(table, asked);
  if (!entry) throw new ChoiceError(`${asked.slice(0, 100)} is not an image model ${table.provider} offers here`);
  if (!entry.modes.includes(mode)) throw new ChoiceError(`${entry.label} cannot ${mode}`);
  const pick = (name: "resolution" | "quality", p: GenOptionParam | null, value: string | undefined): string | null => {
    if (!p) { if (value !== undefined) throw new ChoiceError(`${entry.label} has no ${name === "resolution" ? "level" : "quality"} to choose`); return null; }
    const v = value ?? p.default;
    if (!p.values.includes(v)) throw new ChoiceError(`${entry.label} has no ${name} ${v.slice(0, 20)}`);
    return v;
  };
  const resolution = pick("resolution", entry.resolution, req.resolution), quality = pick("quality", entry.quality, req.quality);
  if (req.sourceCount > entry.maxSources)
    throw new ChoiceError(entry.maxSources ? `${entry.label} takes at most ${entry.maxSources} source ${entry.maxSources === 1 ? "image" : "images"}` : `${entry.label} takes no source images`);
  const [aw, ah] = (req.aspect ?? "").split(":").map(Number), shape = req.frame ?? (aw && ah ? { width: aw, height: ah } : { width: req.width, height: req.height });
  const choice: GenChoice = {
    model: entry.id, resolution, quality, sourceCount: req.sourceCount,
    aspect: nearestAspect(shape.width, shape.height, entry.aspects),
  };
  const lp = levelParam(entry), p = lp && entry[lp];
  if (req.frame && lp && p && req[lp] === undefined && frameFit(table, choice, req.frame).smaller) {
    const from = levelSide(choice[lp]) ?? 0;
    const up = p.values.filter((v) => (levelSide(v) ?? 0) > from).sort((a, b) => levelSide(a)! - levelSide(b)!);
    choice[lp] = up.find((v) => !frameFit(table, { ...choice, [lp]: v }, req.frame!).smaller) ?? up.at(-1) ?? choice[lp];
  }
  return choice;
}

export const publicOptions = (table: ProviderTable, paidRun: boolean): GenOptions => ({
  provider: table.provider, paidRun, livePrice: table.livePrice, defaults: { ...table.defaults },
  models: table.models.map((m) => ({
    id: m.id, label: m.label, kind: m.kind, modes: m.modes, ...(m.aliases ? { aliases: m.aliases } : {}),
    resolution: m.resolution, quality: m.quality, maxSources: m.maxSources,
    settings: m.settings.map((x) => ({ ...x })), slots: m.slots.map((x) => ({ ...x, requiredIn: [...x.requiredIn] })), limits: { ...m.limits },
  })),
});

export function modelArgs(table: ProviderTable, prompt: string, choice: GenChoice): string[] | null {
  const entry = findModel(table, choice.model);
  if (!entry || entry.id !== choice.model) return null;
  const args = [entry.id, `--prompt=${prompt}`, `--aspect_ratio=${choice.aspect}`];
  for (const s of entry.settings) if (choice[s.id]) args.push(`--${s.id}=${choice[s.id]}`);
  for (const [k, v] of Object.entries(entry.fixed)) args.push(`--${k}=${v}`);
  return args;
}

const NB_ASPECTS = ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
const GPT_ASPECTS = ["1:1", "4:3", "3:4", "16:9", "21:9", "9:16", "3:2", "2:3", "4:5", "5:4"] as const;
const SOUL_ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] as const;
const REFS = 4, BOTH: GenMode[] = ["generate", "remix"];

export const HIGGSFIELD_TABLE: ProviderTable = {
  provider: "higgsfield", livePrice: true, defaults: { generate: "nano_banana_2", remix: "nano_banana_2" },
  models: catalog([
    { id: "nano_banana_2", label: "Nano Banana Pro", kind: "image", modes: BOTH, aliases: ["nano_banana_pro"], resolution: param(["1k", "2k", "4k"], "2k"), quality: null, maxSources: REFS, aspects: NB_ASPECTS, fixed: {} },
    { id: "nano_banana_2_lite", label: "Nano Banana 2 Lite", kind: "image", modes: BOTH, resolution: param(["1k"], "1k"), quality: null, maxSources: REFS, aspects: NB_ASPECTS, fixed: { thinking: "HIGH" } },
    { id: "nano_banana_3", label: "Nano Banana 3", kind: "image", modes: ["generate"], resolution: param(["1k", "2k", "4k"], "1k"), quality: null, maxSources: 0, aspects: NB_ASPECTS, fixed: { batch_size: "1", output_format: "png", thinking_level: "medium" } },
    { id: "gpt_image_2", label: "GPT Image 2", kind: "image", modes: BOTH, resolution: param(["1k", "2k", "4k"], "2k"), quality: param(["low", "medium", "high"], "high"), maxSources: REFS, aspects: GPT_ASPECTS, fixed: {} },
    { id: "gpt_image_2_6", label: "GPT Image 2.6", kind: "image", modes: ["generate"], resolution: param(["1k", "2k", "4k"], "1k"), quality: param(["low", "medium", "high", "xhigh", "max"], "low"), maxSources: 0, aspects: [...GPT_ASPECTS], fixed: { batch_size: "1", output_format: "png" } },
    { id: "text2image_soul_v2", label: "Higgsfield Soul 2.0", kind: "image", modes: BOTH, resolution: null, quality: param(["1.5k", "2k"], "2k", true), maxSources: 1, aspects: SOUL_ASPECTS, fixed: {} },
  ]),
};

export const CODEX_TABLE: ProviderTable = {
  provider: "codex", livePrice: false, defaults: { generate: "codex-images", remix: "codex-images" },
  models: catalog([
    { id: "codex-images", label: "Codex Images", kind: "image", modes: BOTH, resolution: null, quality: null, maxSources: REFS, aspects: GPT_ASPECTS, fixed: {} },
  ]),
};

const MOCK_DEFAULT_MODEL = "mock-image-1";
export const MOCK_TABLE: ProviderTable = {
  provider: "mock", livePrice: true, defaults: { generate: MOCK_DEFAULT_MODEL, remix: MOCK_DEFAULT_MODEL },
  models: catalog([
    { id: MOCK_DEFAULT_MODEL, label: "Mock image", kind: "image", modes: BOTH, resolution: param(["1k", "2k", "4k"], "1k"), quality: null, maxSources: REFS, aspects: NB_ASPECTS, fixed: {} },
    { id: "mock-image-hq", label: "Mock image HQ", kind: "image", modes: BOTH, resolution: param(["1k", "2k"], "1k"), quality: param(["low", "high"], "low"), maxSources: REFS, aspects: NB_ASPECTS, fixed: {} },
    { id: "mock-image-lite", label: "Mock image lite", kind: "image", modes: BOTH, resolution: param(["1k"], "1k"), quality: null, maxSources: 1, aspects: NB_ASPECTS, fixed: {} },
  ]),
};

export function mockCredits(base: number, choice: GenChoice): number {
  const entry = findModel(MOCK_TABLE, choice.model);
  const step = (p: GenOptionParam | null | undefined, v: string | null) => (p && v ? Math.max(0, p.values.indexOf(v)) + 1 : 1);
  return base * step(entry?.resolution, choice.resolution) * step(entry?.quality, choice.quality);
}
