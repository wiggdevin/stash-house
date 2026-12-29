import type { AgentToolName, FrictionReport, ToolFailure } from "@stash/schema";
import { failureOf } from "./errors";
import type { ToolContext, ToolHandlers } from "./tools";

export type ToolLog = { report(input: FrictionReport): string | null; call(name: AgentToolName, durationMs: number, error?: string | ToolFailure): void };
const reports = new WeakMap<object, number>();

export async function reportFriction(ctx: ToolContext, input: FrictionReport) {
  const log = ctx.budget.telemetry;
  if (log) { const id = log.report(input); return id ? { id } : { recorded: false }; }
  if (ctx.config.outsideAgent) return { recorded: false };
  const count = reports.get(ctx.budget) ?? 0;
  if (count >= 50) return { recorded: false };
  reports.set(ctx.budget, count + 1);
  return { accepted: true };
}

export function withTelemetry(handlers: ToolHandlers): ToolHandlers {
  for (const key of Object.keys(handlers) as AgentToolName[]) {
    const handler = handlers[key] as (ctx: ToolContext, input: unknown) => Promise<unknown>;
    handlers[key] = async (ctx: ToolContext, input: unknown) => {
      const log = ctx.budget.telemetry;
      if (!log) return handler(ctx, input);
      const start = Date.now();
      const done = (error?: ToolFailure) => { try { log.call(key, Date.now() - start, error); } catch { /* telemetry never interrupts a tool */ } };
      let res: unknown;
      try { res = await handler(ctx, input); } catch (e) { done(failureOf(e)); throw e; }
      done();
      return res;
    };
  }
  return handlers;
}
