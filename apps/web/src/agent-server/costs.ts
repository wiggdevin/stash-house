import type { AgentStore } from "@stash/data";
import type { GenEstimate, GenSource } from "@stash/schema";
import { agentServerConfig } from "./config";
import { AgentHttpError } from "./errors";
import { getProvider, ProviderError } from "./providers";
import { ChoiceError, frameFit, normalizeChoice, pixelSize, type GenChoice } from "./providers/options";
import { resolveSource, sourceShape, type ResolvedSource } from "./sources";

export interface EstimateArgs {
  mode: "generate" | "remix"; prompt: string; sources: GenSource[];
  model?: string; resolution?: string; quality?: string; width?: number; height?: number; aspect?: string;
  frame?: { id: string; width: number; height: number; name?: string; fit?: "contain" | "cover" };
}

export function choiceFor(args: Omit<EstimateArgs, "prompt" | "sources"> & { sourceCount: number }): GenChoice {
  try { return normalizeChoice(getProvider(agentServerConfig().provider).table, args.mode, args); }
  catch (e) { if (e instanceof ChoiceError) throw new AgentHttpError(422, e.message, "provider_rejected"); throw e; }
}

export async function estimateWithSources(store: AgentStore, args: EstimateArgs): Promise<{ estimate: GenEstimate; sources: ResolvedSource[]; choice: GenChoice }> {
  const cfg = agentServerConfig(), asked = { ...args, sourceCount: args.sources.length }, first = choiceFor(asked);
  const sources = args.sources.map((source) => resolveSource(store.store.scope, source)), provider = getProvider(cfg.provider);
  // With no shape asked for, a picture made from a reference keeps the reference's shape.
  const shapes: Awaited<ReturnType<typeof sourceShape>>[] = [];
  for (const s of sources) shapes.push(await sourceShape(s));
  const shape = !args.frame && !args.aspect && !(args.width && args.height) ? shapes[0] : null;
  const choice = shape ? choiceFor({ ...asked, ...shape }) : first;
  let priced: { credits: number };
  try { priced = await provider.estimate({ mode: args.mode, prompt: args.prompt, choice }); }
  catch (e) {
    if (e instanceof ProviderError) {
      const status = e.code === "provider_auth" || e.code === "provider_credits" ? 503 : e.code === "provider_rejected" ? 422 : 502;
      throw new AgentHttpError(status, `the provider could not price this (${e.code})`, e.code);
    }
    throw e;
  }
  const spentToday = store.spentOn(localDay()), allowed = priced.credits === 0 || spentToday + priced.credits <= cfg.dailyCap;
  return {
    sources, choice,
    estimate: {
      provider: cfg.provider, model: choice.model, resolution: choice.resolution, quality: choice.quality, aspect: choice.aspect,
      sourceCount: choice.sourceCount, livePrice: provider.table.livePrice,
      ...(!args.frame && !args.aspect && args.width && args.height ? { width: args.width, height: args.height } : pixelSize(provider.table, choice)),
      ...(args.frame ? { frame: { id: args.frame.id, width: args.frame.width, height: args.frame.height, ...frameFit(provider.table, choice, args.frame), ...(args.frame.fit === "contain" ? { crop: false } : {}), ...(args.frame.name ? { name: args.frame.name } : {}) } } : {}),
      credits: priced.credits, spentToday, dailyCap: cfg.dailyCap, allowed,
      reason: allowed ? null : `daily cap: ${spentToday} of ${cfg.dailyCap} credits spent today; this needs ${priced.credits}`,
      sendsMedia: sources.map((s) => ({ itemId: s.itemId, part: s.part, title: s.title, rightsUse: s.rights.use, commercialUse: s.rights.commercialUse })),
    },
  };
}

export const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
