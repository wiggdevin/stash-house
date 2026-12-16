/**
 * Agent-layer server settings (owner: Agent-A). Read once per request from process settings; nothing here is secret
 * except the provider keys, which are read by the provider modules at call time and never logged or returned.
 *
 * STASH_GEN_PROVIDER     mock | higgsfield | kie   (default higgsfield; vitest sets mock)
 * STASH_GEN_DAILY_CAP    provider credits per local day (default 20)
 * STASH_MOCK_GEN_CREDITS credits one mock call costs (default 0: placeholders spend nothing). A value above 0 is a
 *                        test override only (vitest pins 1 to exercise the spend ledger and the cap); never set it in use
 * STASH_CLAUDE_BIN       path of the `claude` CLI (default "claude" on PATH; tests point it at a fake)
 * STASH_CODEX_BIN        path of the `codex` CLI (default "codex" on PATH)
 * STASH_AGY_BIN          path of the Antigravity CLI (default ~/.local/bin/agy: the real binary, never the shell alias)
 * STASH_AGENT_CANVAS_READ_MS  how long a run waits to read the canvas for its inspiration (default 4000)
 * STASH_AGENT_IDLE_MS    idle limit: a run is stopped when it has had no activity for this long (CLI output, partial
 *                        output included, a pushed event, or a web request of the run; never while such a request is
 *                        in flight) (default 300000; never above the ceiling)
 * STASH_AGENT_TIMEOUT_MS hard ceiling of one run (default 1800000). In Google mode the run authority (agent_runs.deadline_at)
 *                        stays capped at 300000, so a Google-mode run's ceiling is at most 300000
 * STASH_SYNC_URL         sync server the MCP peer joins (else NEXT_PUBLIC_STASH_SYNC_URL, else ws://127.0.0.1:5331)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { GenProviderSchema, type GenProvider } from "@stash/schema";

export interface AgentServerConfig {
  provider: GenProvider;
  /** STASH_GEN_PAID_RUN=1 exactly: a paid (non-mock) provider may run. Anything else: paid Run is off. */
  paidRunOptIn: boolean;
  dailyCap: number;
  mockCredits: number;
  claudeBin: string;
  codexBin: string;
  agyBin: string;
  /** Hard ceiling of one run (STASH_AGENT_TIMEOUT_MS). */
  runTimeoutMs: number;
  /** Idle limit (STASH_AGENT_IDLE_MS), at most runTimeoutMs. */
  idleMs: number;
  canvasReadMs: number;
}

/** Whether a Run may start: always on mock; on a paid provider only with the opt-in. */
export const paidRunAllowed = (c: Pick<AgentServerConfig, "provider" | "paidRunOptIn">): boolean => c.provider === "mock" || c.paidRunOptIn;

/** A non-negative number, or `fallback` when unset, blank or invalid ("" must not become 0: audit 2026-12-08). */
function num(value: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** The longest delay a Node timer keeps; a longer one fires at once. */
const TIMER_MAX_MS = 2_147_483_647;

export const AGENT_RUN_CEILING_MS = 1_800_000;
export const AGENT_RUN_IDLE_MS = 300_000;

export function agentServerConfig(settings: Record<string, string | undefined> = process.env): AgentServerConfig {
  const raw = settings.STASH_GEN_PROVIDER?.trim() || "higgsfield";
  const provider = GenProviderSchema.safeParse(raw);
  // A typo ("mok") must not fall through to a paid provider.
  if (!provider.success) throw new Error(`STASH_GEN_PROVIDER must be mock, higgsfield or kie (got "${raw.slice(0, 40)}")`);
  const ceiling = num(settings.STASH_AGENT_TIMEOUT_MS, AGENT_RUN_CEILING_MS, 1, TIMER_MAX_MS);
  return {
    provider: provider.data,
    paidRunOptIn: settings.STASH_GEN_PAID_RUN === "1",
    dailyCap: num(settings.STASH_GEN_DAILY_CAP, 20),
    // The mock makes placeholders: it spends nothing and never counts against the daily cap (dock intent decision 2).
    mockCredits: num(settings.STASH_MOCK_GEN_CREDITS, 0),
    claudeBin: settings.STASH_CLAUDE_BIN || "claude",
    codexBin: settings.STASH_CODEX_BIN || "codex",
    agyBin: settings.STASH_AGY_BIN || join(homedir(), ".local", "bin", "agy"),
    // 0 would end every run at once, so it counts as unset.
    runTimeoutMs: ceiling,
    idleMs: Math.min(num(settings.STASH_AGENT_IDLE_MS, AGENT_RUN_IDLE_MS, 1, TIMER_MAX_MS), ceiling),
    canvasReadMs: num(settings.STASH_AGENT_CANVAS_READ_MS, 4000, 1),
  };
}
