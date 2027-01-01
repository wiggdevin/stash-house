import { homedir } from "node:os";
import { join } from "node:path";
import { GenProviderSchema, type GenProvider } from "@stash/schema";

export interface AgentServerConfig {
  provider: GenProvider; paidRunOptIn: boolean; dailyCap: number; mockCredits: number;
  claudeBin: string; codexBin: string; agyBin: string; /** The DeepSeek wrapper of the motion runs; null when the operator has not set one up. */ deepseekBin: string | null; runTimeoutMs: number; idleMs: number; canvasReadMs: number;
}
export const paidRunAllowed = (c: Pick<AgentServerConfig, "provider" | "paidRunOptIn">): boolean => c.provider === "mock" || c.provider === "codex" || c.paidRunOptIn;

const num = (value: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

const TIMER_MAX_MS = 2_147_483_647, AGENT_RUN_CEILING_MS = 1_800_000, AGENT_RUN_IDLE_MS = 300_000;

export function agentServerConfig(settings: Record<string, string | undefined> = process.env): AgentServerConfig {
  const raw = settings.STASH_GEN_PROVIDER?.trim() || "higgsfield", provider = GenProviderSchema.safeParse(raw);
  if (!provider.success) throw new Error(`STASH_GEN_PROVIDER must be mock, higgsfield, kie or codex (got "${raw.slice(0, 40)}")`);
  const ceiling = num(settings.STASH_AGENT_TIMEOUT_MS, AGENT_RUN_CEILING_MS, 1, TIMER_MAX_MS);
  return {
    provider: provider.data, paidRunOptIn: settings.STASH_GEN_PAID_RUN === "1",
    dailyCap: num(settings.STASH_GEN_DAILY_CAP, 20), mockCredits: num(settings.STASH_MOCK_GEN_CREDITS, 0),
    claudeBin: settings.STASH_CLAUDE_BIN || "claude", codexBin: settings.STASH_CODEX_BIN || "codex",
    agyBin: settings.STASH_AGY_BIN || join(homedir(), ".local", "bin", "agy"), deepseekBin: settings.STASH_DEEPSEEK_BIN || null, runTimeoutMs: ceiling,
    idleMs: Math.min(num(settings.STASH_AGENT_IDLE_MS, AGENT_RUN_IDLE_MS, 1, TIMER_MAX_MS), ceiling),
    canvasReadMs: num(settings.STASH_AGENT_CANVAS_READ_MS, 4000, 1),
  };
}
