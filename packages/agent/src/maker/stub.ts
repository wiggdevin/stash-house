import { ToolError } from "../errors";

/** A maker tool whose builder has not finished it. Never reached by a run: AGENT_TOOLS_PENDING hides it. */
export const notBuilt = (name: string) => async (): Promise<never> => {
  throw new ToolError(`${name} is not built yet`);
};
