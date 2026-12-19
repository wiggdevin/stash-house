import { ClientCommandAckBodySchema } from "@stash/schema";
import { ackClientCommand } from "@/agent-server/client-bridge";
import { errorResponse } from "@/agent-server/errors";
import { apiRoute, parseJson, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/client-ack";

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    // Older tabs send { commandId, ok, result?, error?, revision? }; newer ones add a top-level reason. A browser's
    // status is checked against ok but not trusted: the bridge derives the status from the reason.
    const parsed = await parseJson(req, ClientCommandAckBodySchema, 128 * 1024);
    if (!parsed.ok) return parsed.res;
    const { commandId, ok, result, error, revision, reason } = parsed.data;
    const acked = ackClientCommand(commandId, {
      ok,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }, scope);
    if (!acked) {
      return Response.json(
        { acked: false, error: "Unknown or unauthorized client command" },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json({ acked }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
});

export const OPTIONS = scopedOptions(path);
