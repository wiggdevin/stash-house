import type { AgentToolName, FrictionReport } from "@stash/schema";
import { ToolError } from "./errors";
import type { ToolContext, ToolHandlers } from "./tools";

// Connect shares the broker's budget object across its stateless requests.
// Chat runs in another process and is recorded from the driver's result stream.
export type ToolLog = {
  report(input: FrictionReport): string|null;
  call(name: AgentToolName, durationMs: number, error?: string): void;
};
const reports = new WeakMap<object, number>();
export async function reportFriction(ctx: ToolContext, input: FrictionReport) {
  const log = ctx.budget.telemetry;
  if (log) {
    const id = log.report(input);
    return id ? {id} : {recorded:false};
  }
  if (ctx.config.outsideAgent) return {recorded:false};
  const count = reports.get(ctx.budget) ?? 0;
  if (count >= 50) return {recorded:false};
  reports.set(ctx.budget,count+1);
  return {accepted:true};
}

export function withTelemetry(handlers: ToolHandlers): ToolHandlers {
  for (const key of Object.keys(handlers) as AgentToolName[]) {
    const handler = handlers[key] as (ctx: ToolContext, input: unknown) => Promise<unknown>;
    handlers[key] = async (ctx: ToolContext, input: unknown) => {
      const log = ctx.budget.telemetry;
      if (!log) return handler(ctx,input);
      const start = Date.now();
      try {
        const result = await handler(ctx,input);
        log.call(key,Date.now()-start);
        return result;
      } catch (e) {
        log.call(key,Date.now()-start,e instanceof ToolError ? e.message : "failed");
        throw e;
      }
    };
  }
  return handlers;
}
