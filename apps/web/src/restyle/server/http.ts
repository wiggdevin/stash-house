import { AGENT_RUN_HEADER, AgentHttpError } from "@/agent-server/errors";

/** A set's total is a person's approval, so an agent run may read sets and never price, start or delete one. */
export function refuseAgent(req: Request): void {
  if (req.headers.has(AGENT_RUN_HEADER)) throw new AgentHttpError(403, "only a person can price, start or delete a restyle set");
}
