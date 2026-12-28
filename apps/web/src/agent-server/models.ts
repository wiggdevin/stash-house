import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { AGENT_DEFAULT_MODEL, AGENT_MODEL_REGISTRY, type AgentModelEntry, type AgentModelInfo, type MotionModelEntry } from "@stash/schema";
import { agentServerConfig, type AgentServerConfig } from "./config";

const executable = (p: string) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };
const resolvesBin = (bin: string, path = process.env.PATH ?? "") =>
  bin.includes("/") ? isAbsolute(bin) && executable(bin) : path.split(delimiter).some((dir) => dir && executable(join(dir, bin)));

type Check = { available: boolean; reason: string | null };

export function runnerAvailability(runner: AgentModelEntry["runner"] | MotionModelEntry["runner"], cfg: AgentServerConfig = agentServerConfig(), home = homedir()): Check {
  const no = (reason: string): Check => ({ available: false, reason }), ok: Check = { available: true, reason: null };
  if (process.env.STASH_AUTH_MODE === "google" && runner !== "claude-cli") return no("This CLI is not enabled for private run credentials.");
  if (runner === "claude-cli") {
    if (!resolvesBin(cfg.claudeBin)) return no("The Claude CLI is not installed.");
    return process.env.USER?.trim() ? ok : no("The Claude CLI needs USER to find its login. Set that server environment variable and restart.");
  }
  if (runner === "codex-cli") {
    if (!resolvesBin(cfg.codexBin)) return no("The Codex CLI is not installed.");
    return existsSync(join(home, ".codex", "auth.json")) ? ok : no("Codex is not signed in (run codex login).");
  }
  if (runner === "deepseek-cli") {
    if (!cfg.deepseekBin) return no("DeepSeek is not set up on this server (STASH_DEEPSEEK_BIN is not set).");
    return resolvesBin(cfg.deepseekBin) ? ok : no("The DeepSeek command in STASH_DEEPSEEK_BIN cannot be run.");
  }
  if (process.platform !== "darwin") return no("The Antigravity CLI runs here only on macOS.");
  if (!resolvesBin(cfg.agyBin)) return no("The Antigravity CLI is not installed.");
  return existsSync(join(home, "Library", "Keychains")) ? ok : no("Antigravity cannot reach the login Keychain.");
}

export function agentModels(cfg: AgentServerConfig = agentServerConfig()): AgentModelInfo[] {
  const byRunner = new Map<AgentModelEntry["runner"], Check>();
  return AGENT_MODEL_REGISTRY.map((m) => {
    const check = byRunner.get(m.runner) ?? runnerAvailability(m.runner, cfg);
    byRunner.set(m.runner, check);
    return { id: m.id, label: m.label, provider: m.provider, runner: m.runner, vision: m.vision, default: m.id === AGENT_DEFAULT_MODEL, ...check };
  });
}
