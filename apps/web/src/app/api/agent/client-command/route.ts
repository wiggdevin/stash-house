import { ClientCommandSchema } from "@stash/schema";
import { z } from "zod";
import { dispatchClientCommand } from "@/agent-server/client-bridge";
import { AGENT_RUN_HEADER, errorResponse } from "@/agent-server/errors";
import { liveRun } from "@/agent-server/state";
import { apiRoute, badInput, parseJson, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/client-command";

const BodySchema = z.strictObject({
  runId: z.string().trim().min(1).max(120).optional(),
  command: ClientCommandSchema,
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
});

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    const parsed = await parseJson(req, BodySchema, 64 * 1024);
    if (!parsed.ok) return parsed.res;
    const headerRunId = req.headers.get(AGENT_RUN_HEADER)?.trim() || undefined;
    const runId = parsed.data.runId ?? headerRunId;
    if (!runId) return badInput("runId is required in body or x-stash-agent-run header");
    const run = liveRun(runId);
    if (!run) {
      return Response.json({ error: "Agent run is not live" }, { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (run.storeScope.workspaceId !== scope.workspaceId || run.storeScope.userId !== scope.userId) {
      return Response.json(
        { error: "Agent run does not belong to this workspace or actor" },
        { status: 403, headers: { "cache-control": "no-store" } },
      );
    }
    const result = await dispatchClientCommand(runId, parsed.data.command, parsed.data.timeoutMs, scope);
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
});

export const OPTIONS = scopedOptions(path);
