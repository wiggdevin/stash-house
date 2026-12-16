/**
 * Spend accounting (owner: Agent-A). Port of morphic-studio-clone server/src/costs.ts, in provider credits.
 * The daily cap is hard: a job reserves its estimated credits in generation_spend before the provider runs
 * (inside one SQLite transaction with the cap check), and a failed job refunds them. "Day" is the local date
 * (YYYY-MM-DD) of the machine. The cap is one budget per day across providers.
 */
import type { AgentStore } from "@stash/data";
import type { GenEstimate, GenProvider, GenSource } from "@stash/schema";
import { agentServerConfig } from "./config";
import { AgentHttpError } from "./errors";
import { getProvider, ProviderError } from "./providers";
import { ChoiceError, frameFit, normalizeChoice, pixelSize, type GenChoice } from "./providers/options";
import { resolveSource, type ResolvedSource } from "./sources";

export interface EstimateArgs {
  mode: "generate" | "remix";
  prompt: string;
  sources: GenSource[];
  model?: string;
  resolution?: string;
  quality?: string;
  width?: number;
  height?: number;
  /** The target frame read from the canvas (W1-B1): it sets the aspect and can raise the default level. */
  frame?: { id: string; width: number; height: number; name?: string; /** "contain": the picture lands whole, so it is never cropped. */ fit?: "contain" | "cover" };
}

/**
 * The full choice for a request, from the configured provider's table: defaults resolved once, anything the table does
 * not offer refused (422) before any provider call or source lookup.
 */
export function choiceFor(args: Omit<EstimateArgs, "prompt" | "sources"> & { sourceCount: number }): GenChoice {
  try {
    return normalizeChoice(getProvider(agentServerConfig().provider).table, args.mode, args);
  } catch (e) {
    if (e instanceof ChoiceError) throw new AgentHttpError(422, e.message, "provider_rejected");
    throw e;
  }
}

/** Estimate plus the resolved choice and source files (the job runner sends exactly these). */
export async function estimateWithSources(store: AgentStore, args: EstimateArgs): Promise<{ estimate: GenEstimate; sources: ResolvedSource[]; choice: GenChoice }> {
  const cfg = agentServerConfig();
  const choice = choiceFor({ ...args, sourceCount: args.sources.length });
  const sources = args.sources.map(source=>resolveSource(store.store.scope,source));
  const provider = getProvider(cfg.provider);
  let priced: { credits: number };
  try {
    priced = await provider.estimate({ mode: args.mode, prompt: args.prompt, choice });
  } catch (e) {
    if (e instanceof ProviderError) {
      const status = e.code === "provider_auth" || e.code === "provider_credits" ? 503 : e.code === "provider_rejected" ? 422 : 502;
      throw new AgentHttpError(status, `the provider could not price this (${e.code})`, e.code);
    }
    throw e;
  }
  const spentToday = store.spentOn(localDay());
  // A 0-credit job spends nothing, so the cap never refuses it (Neon review WARN 4).
  const allowed = priced.credits === 0 || spentToday + priced.credits <= cfg.dailyCap;
  return {
    sources,
    choice,
    estimate: {
      provider: cfg.provider,
      model: choice.model,
      resolution: choice.resolution,
      quality: choice.quality,
      aspect: choice.aspect,
      sourceCount: choice.sourceCount,
      livePrice: provider.table.livePrice,
      // One size calculation for the estimate and the job (W-04): an explicit width and height when there is no
      // frame, else the level's size.
      ...(!args.frame && args.width && args.height ? { width: args.width, height: args.height } : pixelSize(provider.table, choice)),
      ...(args.frame ? { frame: { id: args.frame.id, width: args.frame.width, height: args.frame.height, ...frameFit(provider.table, choice, args.frame), ...(args.frame.fit === "contain" ? { crop: false } : {}), ...(args.frame.name ? { name: args.frame.name } : {}) } } : {}),
      credits: priced.credits,
      spentToday,
      dailyCap: cfg.dailyCap,
      allowed,
      reason: allowed ? null : `daily cap: ${spentToday} of ${cfg.dailyCap} credits spent today; this needs ${priced.credits}`,
      sendsMedia: sources.map((s) => ({
        itemId: s.itemId,
        part: s.part,
        title: s.title,
        rightsUse: s.rights.use,
        commercialUse: s.rights.commercialUse,
      })),
    },
  };
}

/** Full estimate shown before running: credits, today's spend, cap, and which media would leave the machine. */
export async function estimateGeneration(store: AgentStore, args: EstimateArgs): Promise<GenEstimate> {
  return (await estimateWithSources(store, args)).estimate;
}

/** Reserve credits for a job under the cap; false when it would pass the cap. */
export function reserveSpend(store: AgentStore, jobId: string, credits: number, provider: string): boolean {
  return store.reserveSpend(jobId, provider as GenProvider, credits, localDay(), agentServerConfig().dailyCap);
}

export function localDay(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
