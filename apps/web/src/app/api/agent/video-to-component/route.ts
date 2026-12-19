import { ComponentRuntimeSchema } from "@stash/schema";
import { z } from "zod";
import { errorResponse } from "@/agent-server/errors";
import { videoToComponent } from "@/agent-server/video-to-component";
import { apiRoute, parseJson, requestStoreScope, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/video-to-component";

const BodySchema = z.object({
  itemId: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().max(4000).optional(),
  runtime: ComponentRuntimeSchema.optional(),
});

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    const parsed = await parseJson(req, BodySchema, 32 * 1024);
    if (!parsed.ok) return parsed.res;
    const { itemId, title, instructions, runtime } = parsed.data;
    const out = await videoToComponent(scope, {
      itemId,
      ...(title !== undefined ? { title } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(runtime !== undefined ? { runtime } : {}),
    });
    return Response.json(out, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
});

export const OPTIONS = scopedOptions(path);
