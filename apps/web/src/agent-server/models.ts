/**
 * Which chat models can run on this machine now (owner: Agent-A), for GET /api/agent/models and the composer picker.
 * Cheap file checks only: the CLI resolves to an executable, and the login it uses is present. A login file is tested
 * for existence only; nothing here reads it.
 *   claude  the `claude` CLI (its login lives in the macOS Keychain)
 *   gpt     the `codex` CLI and ~/.codex/auth.json
 *   gemini  the Antigravity CLI and ~/Library/Keychains (macOS only)
 */
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { AGENT_DEFAULT_MODEL, AGENT_MODEL_REGISTRY, type AgentModelEntry, type AgentModelInfo } from "@stash/schema";
import { agentServerConfig, type AgentServerConfig } from "./config";

const executable = (p: string) => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** True when `bin` is an executable path, or a name found on PATH. */
export function resolvesBin(bin: string, path = process.env.PATH ?? ""): boolean {
  if (bin.includes("/")) return isAbsolute(bin) && executable(bin);
  return path.split(delimiter).some((dir) => dir && executable(join(dir, bin)));
}

type Check = { available: boolean; reason: string | null };

export function runnerAvailability(runner: AgentModelEntry["runner"], cfg: AgentServerConfig = agentServerConfig(), home = homedir()): Check {
  const no = (reason: string): Check => ({ available: false, reason });
  if(process.env.STASH_AUTH_MODE==="google"&&runner!=="claude-cli")return no("This CLI is not enabled for private run credentials.");
  if (runner === "claude-cli") {
    if (!resolvesBin(cfg.claudeBin)) return no("The Claude CLI is not installed.");
    // runChat refuses Claude without USER (its CLI cannot find the login then); the picker says so too.
    if (!process.env.USER?.trim()) return no("The Claude CLI needs USER to find its login. Set that server environment variable and restart.");
    return { available: true, reason: null };
  }
  if (runner === "codex-cli") {
    if (!resolvesBin(cfg.codexBin)) return no("The Codex CLI is not installed.");
    if (!existsSync(join(home, ".codex", "auth.json"))) return no("Codex is not signed in (run codex login).");
    return { available: true, reason: null };
  }
  if (process.platform !== "darwin") return no("The Antigravity CLI runs here only on macOS.");
  if (!resolvesBin(cfg.agyBin)) return no("The Antigravity CLI is not installed.");
  if (!existsSync(join(home, "Library", "Keychains"))) return no("Antigravity cannot reach the login Keychain.");
  return { available: true, reason: null };
}

export function agentModels(cfg: AgentServerConfig = agentServerConfig()): AgentModelInfo[] {
  const byRunner = new Map<AgentModelEntry["runner"], Check>();
  return AGENT_MODEL_REGISTRY.map((m) => {
    const check = byRunner.get(m.runner) ?? runnerAvailability(m.runner, cfg);
    byRunner.set(m.runner, check);
    return { id: m.id, label: m.label, provider: m.provider, runner: m.runner, vision: m.vision, default: m.id === AGENT_DEFAULT_MODEL, ...check };
  });
}
