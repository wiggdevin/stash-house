import type { AgentReceipt, StoreScope } from "@stash/schema";
import type { LiveRun } from "@/agent-server/state";

type RunRegistry = { runs: Map<string, LiveRun> };
type ReceiptRecorder = {
  record(input: { runId: string; scope: string; summary: string; changes: unknown[] }): AgentReceipt;
};
type TakenChanges = { changes: unknown[]; labels: string[] };

export function makeUndoSeq(hexBase = 0) {
  let runSeq = 0;
  let seq = 0;
  const nextRunId = () => `r_${(hexBase + ++runSeq).toString(16).padStart(32, "0")}`;
  const uniq = (prefix: string, sep = " ") => `${prefix}${sep}${++seq}`;
  return { nextRunId, uniq };
}

export function makeUndoReq(baseUrl: string) {
  const req = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    method = "POST",
  ) =>
    new Request(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const runHeader = (runId: string) => ({ "x-stash-agent-run": runId });
  const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
  return { req, runHeader, idCtx };
}

export function makeRunHelpers(deps: {
  baseScope: () => StoreScope;
  globals: () => RunRegistry;
  takeChanges: (run: LiveRun) => TakenChanges;
  receipts: () => ReceiptRecorder;
  defaultScope: string | ((canvasId?: string) => string);
  conversationChar?: string;
}) {
  const convId = `c_${(deps.conversationChar ?? "3").repeat(32)}`;
  const liveRunFor = (
    runId: string,
    opts: { scope?: string; canvasId?: string; workspaceId?: string; userId?: string } = {},
  ): LiveRun => {
    const base = deps.baseScope();
    const scope =
      opts.scope ??
      (typeof deps.defaultScope === "function" ? deps.defaultScope(opts.canvasId) : deps.defaultScope);
    const run: LiveRun = {
      runId,
      scope,
      agentName: "test-agent",
      conversationId: convId,
      storeScope: { workspaceId: opts.workspaceId ?? base.workspaceId, userId: opts.userId ?? base.userId },
      allowGeneration: false,
      maxGenerations: 0,
      generations: 0,
      sourceItemIds: new Set(),
      ended: new AbortController(),
      push: () => {},
    };
    deps.globals().runs.set(runId, run);
    return run;
  };
  const flush = (run: LiveRun): AgentReceipt => {
    const { changes, labels } = deps.takeChanges(run);
    deps.globals().runs.delete(run.runId);
    return deps.receipts().record({
      runId: run.runId,
      scope: run.scope,
      summary: labels.join(", ") || "changes",
      changes,
    });
  };
  return { liveRunFor, flush };
}
