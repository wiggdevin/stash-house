import { AGENT_RUN_HEADER } from "@/agent-server/errors";
import { recordRunChange } from "@/agent-server/state";

export function agentRunIdOf(req: Request): string | null {
  const raw = req.headers.get(AGENT_RUN_HEADER)?.trim();
  return raw && raw.length <= 120 ? raw : null;
}

export function recordAgentChange(req: Request, change: Record<string, unknown>, label?: string): void {
  const runId = agentRunIdOf(req);
  if (!runId) return;
  recordRunChange(runId, change, label);
}
