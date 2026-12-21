import { ComponentRuntimeSchema } from "@stash/schema";
import { z } from "zod";
import { errorResponse } from "@/agent-server/errors";
import { videoToComponent } from "@/agent-server/video-to-component";
import { apiRoute, parseJson, requestStoreScope, scopedOptions, storeOf } from "@/lib/api-kit";
import { agentChangeRefusal, agentRunIdOf, agentWrite, isAgentChangeRefused } from "../../_agent-receipt";

export const dynamic = "force-dynamic";
const path = "/api/agent/video-to-component";

const BodySchema = z.object({
  itemId: z.string().min(1).max(200),
  part: z.string().max(100).nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().max(4000).optional(),
  runtime: ComponentRuntimeSchema.optional(),
  startMs: z.number().int().min(0).max(86_400_000).optional(),
  endMs: z.number().int().min(1).max(86_400_000).optional(),
  sampleFrames: z.number().int().min(1).max(16).optional(),
}).refine(
  (v) => v.startMs === undefined || v.endMs === undefined || v.endMs > v.startMs,
  { message: "endMs must be greater than startMs" },
);

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    const scope = requestStoreScope(req);
    const parsed = await parseJson(req, BodySchema, 32 * 1024);
    if (!parsed.ok) return parsed.res;
    const { itemId, part, title, instructions, runtime, startMs, endMs, sampleFrames } = parsed.data;
    // A run that cannot take the change is refused before the frame work; the create then commits only with it.
    const agent = agentRunIdOf(req) !== null;
    if (agent) { const refused = agentChangeRefusal(req); if (refused) throw refused; }
    const store = storeOf(req);
    const commit = <T,>(write: () => T): T => agentWrite(req, store, write, (a) => {
      const artifact = a as { id: string; title: string };
      return { change: { action: "create_component", artifactId: artifact.id, after: a as Record<string, unknown> }, label: `Created component "${artifact.title}"` };
    });
    const input = {
      itemId,
      ...(part !== undefined ? { part } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(runtime !== undefined ? { runtime } : {}),
      ...(startMs !== undefined ? { startMs } : {}),
      ...(endMs !== undefined ? { endMs } : {}),
      ...(sampleFrames !== undefined ? { sampleFrames } : {}),
    };
    const out = agent ? await videoToComponent(scope, input, commit) : await videoToComponent(scope, input);
    return Response.json(out, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    return errorResponse(e);
  }
});

export const OPTIONS = scopedOptions(path);
