import { MOTION_FIX_ROUNDS_MAX, MOTION_RUN_HEADER, MotionModelSchema, MotionRunRequestSchema, MotionSelectionSchema, motionModelEntry, motionRoleAllowed } from "@stash/schema";
import { z } from "zod";
import { AgentHttpError } from "@/agent-server/errors";
import { followRun, type MotionRunEvent } from "@/agent-server/motion/follow";
import { motionRoute, NO_STORE, parseBody } from "@/agent-server/motion/http";
import { openProject } from "@/agent-server/motion/projects";
import { liveLoopOf, startMotionLoop, stopMotionLoop } from "@/agent-server/motion/loop";
import type { AsyncQueue } from "@/agent-server/state";
import { ndjsonStream, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { privateRequestOrigin } from "@/lib/auth/config";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/run";
/** A little longer than the slowest CLI takes to end. */
const STOP_WAIT_MS = 11_000;
type Ctx = { params: Promise<{ id: string }> };
const Body = z.strictObject({
  baseRevision: z.number().int().min(0), instruction: z.string().trim().max(8000), selection: MotionSelectionSchema,
  lineup: z.array(z.strictObject({ model: MotionModelSchema, role: z.enum(["maker", "auditor"]) })).min(1).max(2),
  /** How often the maker may work on what the auditor finds. */
  fixRounds: z.number().int().min(1).max(MOTION_FIX_ROUNDS_MAX).default(1),
});
/** Closing it only stops the reading. The run goes on until it is done or someone stops it. */
const stream = (req: Request, events: AsyncQueue<MotionRunEvent>) => ndjsonStream(req, events, () => void events.return());

/** Starts a run and answers with its events, one line of JSON each. A header holds its id, for Stop. */
export const POST = motionRoute(path, "POST", async (req, { params }: Ctx) => {
  const { id } = await params, scope = requestStoreScope(req), { lineup, fixRounds, ...rest } = await parseBody(req, Body), makers = lineup.filter((s) => s.role === "maker"), auditor = lineup.find((s) => s.role === "auditor")?.model ?? null;
  if (makers.length !== 1) throw new AgentHttpError(400, "A run needs one maker, and at most one auditor.");
  if (auditor && !motionRoleAllowed(auditor, "auditor")) throw new AgentHttpError(400, `${motionModelEntry(auditor).label} cannot be an auditor.`);
  if (auditor === makers[0]!.model) throw new AgentHttpError(400, "Choose another model as the auditor: a model does not check its own work.");
  openProject(scope, id);
  const parsed = MotionRunRequestSchema.safeParse({ projectId: id, model: makers[0]!.model, role: "maker", ...rest });
  if (!parsed.success) throw new AgentHttpError(400, parsed.error.issues.map((i) => i.message).join(" "));
  const { model, baseRevision, instruction, selection } = parsed.data;
  const loop = startMotionLoop(scope, { projectId: id, maker: model, auditor, fixRounds, baseRevision, instruction, selection }, { apiBase: privateRequestOrigin(req) }), res = stream(req, loop.log.follow());
  res.headers.set(MOTION_RUN_HEADER, loop.id);
  return res;
});
/** The events so far of the run that `run` names, then the rest as they come. */
export const GET = motionRoute(path, "GET", async (req, { params }: Ctx) => {
  const { id } = await params, scope = requestStoreScope(req), run = new URL(req.url).searchParams.get("run");
  if (!run) throw new AgentHttpError(400, "Name the run to follow.");
  openProject(scope, id);
  return stream(req, followRun(scope, id, run));
});
/** Stops the run at work on the project, whichever model is at work in it. With `run`, the id of the one that is meant, it leaves any other one alone and says `other`. 202: it was told to stop, and something of it is still ending. */
export const DELETE = motionRoute(path, "DELETE", async (req, { params }: Ctx) => {
  const { id } = await params, scope = requestStoreScope(req);
  openProject(scope, id);
  const live = liveLoopOf(scope, id), meant = new URL(req.url).searchParams.get("run");
  if (live && meant && live.id !== meant) return Response.json({ stopped: false, other: true }, { headers: NO_STORE });
  const gone = !live || await stopMotionLoop(live, STOP_WAIT_MS);
  return Response.json({ stopped: !!live }, { status: gone ? 200 : 202, headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
