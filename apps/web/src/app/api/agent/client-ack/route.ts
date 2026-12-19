import { z } from "zod";
import { ackClientCommand } from "@/agent-server/client-bridge";
import { errorResponse } from "@/agent-server/errors";
import { apiRoute, parseJson, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/client-ack";

const BodySchema = z.strictObject({
  commandId: z.string().trim().min(1).max(120),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().max(4000).optional(),
  revision: z.number().int().nonnegative().optional(),
});

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    const parsed = await parseJson(req, BodySchema, 128 * 1024);
    if (!parsed.ok) return parsed.res;
    const { commandId, ok, result, error, revision } = parsed.data;
    const acked = ackClientCommand(commandId, {
      ok,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(revision !== undefined ? { revision } : {}),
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
