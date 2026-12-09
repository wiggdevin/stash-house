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
import { resolveSource, type ResolvedSource } from "./sources";

export interface EstimateArgs {
  mode: "generate" | "remix";
  prompt: string;
  sources: GenSource[];
  model?: string;
  width?: number;
  height?: number;
}

/** Estimate plus the resolved source files (the job runner sends exactly these). */
export async function estimateWithSources(store: AgentStore, args: EstimateArgs): Promise<{ estimate: GenEstimate; sources: ResolvedSource[] }> {
  const cfg = agentServerConfig();
  const sources = args.sources.map(source=>resolveSource(store.store.scope,source));
  const provider = getProvider(cfg.provider);
  let priced: { model: string; credits: number };
  try {
    priced = await provider.estimate({
      mode: args.mode,
      prompt: args.prompt,
      model: args.model,
      width: args.width,
      height: args.height,
      sourceCount: sources.length,
    });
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
    estimate: {
      provider: cfg.provider,
      model: priced.model,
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
