import { randomBytes } from "node:crypto";
import { GEN_PROMPT_MAX, type GenProvider, type GenSource, type RestyleQuoteItem, type StoreScope } from "@stash/schema";
import { agentServerConfig } from "@/agent-server/config";
import { choiceFor } from "@/agent-server/costs";
import { AgentHttpError } from "@/agent-server/errors";
import { approvedDigests, estimateForRequest } from "@/agent-server/jobs";
import { getProvider } from "@/agent-server/providers";
import { findModel, frameFit, pixelSize, type GenChoice } from "@/agent-server/providers/options";
import { resolveSource, sourceShape, type ResolvedSource } from "@/agent-server/sources";
import { judgeEnabled } from "./judge";

/** Measured: this model at this size kept layouts best, at the lowest price. */
const TESTED = { model: "gpt_image_2", resolution: "1k", quality: "medium" };
/** Tested wording. A change to it needs the same tests again. */
const PROMPT = "The first image is a LAYOUT, the second image is a STYLE. Redraw the layout as if the designer of the second image had made it. Keep from the first image: composition, every section, component, control and text block in the same position, size and order, and its wording. Replace everything about its look: reset EVERY headline, label and body text in the lettering of the second image, matching its typeface character, weight, width, case and outline treatment; do not keep any typeface from the first image. Recolour every surface, icon and photograph using only the colours of the second image, in similar proportions, and use every one of its main colours, including the darkest and the lightest. Use its corners, borders, texture and lighting. Do not copy its objects, products, logos or words. Output one flat, straight-on, sharp screen design.";
export const restylePrompt = (notes: string | null) => `${PROMPT}${notes ? `\n\nNotes about the style from the person who asked: ${notes}` : ""}`.slice(0, GEN_PROMPT_MAX);

const EXPIRES_MS = 23 * 60 * 60_000, AT_ONCE = 4;
export interface Settings { provider: GenProvider; model: string; resolution: string | null; quality: string | null }
/** `digests`: the layout and the style as the approval key has them, so that only the priced pictures are ever scored. */
export interface PricedItem extends RestyleQuoteItem { key: string | null; digests: [string, string] | null }
export interface StoredQuote { id: string; createdAt: string; expiresAt: string; notes: string | null; judge: boolean; total: number; items: PricedItem[] }

const optional = (s: Pick<Settings, "resolution" | "quality">) => ({ ...(s.resolution ? { resolution: s.resolution } : {}), ...(s.quality ? { quality: s.quality } : {}) });

/** The settings as the provider names them; refuses a model that cannot take a layout and a style. */
export function settingsFor(asked: { model?: string; resolution?: string; quality?: string }): Settings {
  const { provider } = agentServerConfig(), table = getProvider(provider).table, tested = findModel(table, TESTED.model);
  const useTested = tested?.modes.includes("remix") && (!asked.model || findModel(table, asked.model)?.id === tested.id);
  const c = choiceFor({ mode: "remix", sourceCount: 2, ...(useTested ? TESTED : {}), ...asked });
  return { provider, model: c.model, resolution: c.resolution, quality: c.quality };
}

async function sizeOf(source: ResolvedSource): Promise<{ width: number; height: number }> {
  const size = await sourceShape(source);
  if (!size) throw new AgentHttpError(422, "this picture could not be read", "source_not_image");
  return size;
}

const times = (n: number) => (Math.round(n * 10) / 10).toString();
/** What happens to a layout the model has no shape for. The whole picture is always sent. */
export function shapeNote(size: { width: number; height: number }, choice: GenChoice): string | null {
  const table = getProvider(agentServerConfig().provider).table;
  if (!frameFit(table, choice, size).crop) return null;
  const px = pixelSize(table, choice), r = Math.log(size.width / size.height) - Math.log(px.width / px.height);
  if (Math.abs(r) <= Math.log(1.15)) return `The result is ${choice.aspect}, close to the layout's shape, so spacing may shift a little.`;
  const tall = r < 0, ratio = tall ? size.height / size.width : size.width / size.height;
  return `This layout is ${times(ratio)} times as ${tall ? "tall as it is wide" : "wide as it is tall"}, and the closest shape this model makes is ${choice.aspect}. Nothing is cut off before it is sent, but the model has to fit all of it into that shape: expect smaller or missing text, and some parts may be left out.`;
}

/** The exact request a price is for. The start sends the same one, or the approval key refuses it. */
export const requestFor = (s: Settings, layout: GenSource, style: GenSource, notes: string | null, size: { width: number; height: number }) =>
  ({ mode: "remix" as const, prompt: restylePrompt(notes), sources: [layout, style], model: s.model, ...optional(s), ...size });

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Prices each layout with its own approval key. A layout that cannot be made is listed with its reason and costs nothing. */
export async function priceRows(scope: StoreScope, s: Settings, style: GenSource, rows: ReadonlyArray<{ index: number; layout: GenSource }>, notes: string | null): Promise<StoredQuote> {
  // A style that cannot be converted would refuse every layout, so it is refused once, before any is priced.
  const styleSource = resolveSource(scope, style);
  await sizeOf(styleSource);
  const table = getProvider(s.provider).table, items: PricedItem[] = [], refusals: AgentHttpError[] = [], queue = [...rows], judged = judgeEnabled();
  const price = async ({ index, layout }: { index: number; layout: GenSource }): Promise<PricedItem> => {
    try {
      const source = resolveSource(scope, layout), size = await sizeOf(source), choice = choiceFor({ mode: "remix", sourceCount: 2, model: s.model, ...optional(s), ...size }), px = pixelSize(table, choice);
      const e = await estimateForRequest(scope, requestFor(s, layout, style, notes, px));
      if (!e.approvalKey || e.provider !== s.provider) throw new AgentHttpError(409, "the image provider changed; ask for the price again", "estimate_changed");
      // Taken from the key itself: hashing the files again here could read a different picture from the one it priced.
      const digests = approvedDigests(scope, e.approvalKey) as [string, string];
      return { index, credits: e.credits, key: e.approvalKey, digests, refused: null, aspect: e.aspect ?? choice.aspect, ...px, shapeNote: shapeNote(size, choice) };
    } catch (e) {
      if (!(e instanceof AgentHttpError)) throw e;
      refusals.push(e);
      return { index, credits: null, key: null, digests: null, refused: e.message.slice(0, 500), aspect: null, width: null, height: null, shapeNote: null };
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let r = queue.shift(); r; r = queue.shift()) items.push(await price(r)); }));
  if (refusals.length === rows.length) throw refusals[0]!;
  const now = Date.now();
  return {
    id: `rq_${randomBytes(8).toString("hex")}`, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + EXPIRES_MS).toISOString(), notes, judge: judged,
    total: round(items.reduce((n, i) => n + (i.credits ?? 0), 0)), items: items.sort((a, b) => a.index - b.index),
  };
}
