import { INSPIRATION_RESULTS_MAX } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";

export function resultIndex(raw: string): number {
  const i = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(i < INSPIRATION_RESULTS_MAX)) throw new AgentHttpError(404, "no such result");
  return i;
}
