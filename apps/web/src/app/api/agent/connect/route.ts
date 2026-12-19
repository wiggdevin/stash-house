import { browserOwner, ConnectError, list, manage, MANAGE, MOTION_NEEDS_PIXELS } from "@/agent-server/connect/broker";
import { connectError, connectGuard, reply } from "@/agent-server/connect/http";
import { assertObserverRequest, publishOwner, setGoalOwner } from "@/agent-server/connect/live-owner";
import { reviewOwner } from "@/agent-server/connect/review-owner";
import { readConnectBody, setupOwner, TOO_LARGE } from "@/agent-server/connect/setup-owner";
import { reviewAction } from "@/contracts/frame-review";
import { livePublish } from "@/contracts/live-canvas";
import { setupAction } from "@/contracts/workspace-setup";
import { scopedOptions, scopedRoute, scopedSyncRoute } from "@/lib/auth/route-boundary";

export const dynamic = "force-dynamic";
const path = "/api/agent/connect";
const badReq = (error: string) => Response.json({ error }, { status: 400, headers: { "cache-control": "no-store" } });

export const GET = scopedSyncRoute(path, "GET", (req: Request) => {
  const blocked = connectGuard(req);
  if (blocked) return blocked;
  const { owner, cookie } = browserOwner(req);
  return reply({ connections: list(owner) }, cookie);
});
export const POST = scopedRoute(path, "POST", async (req: Request) => {
  const blocked = connectGuard(req);
  if (blocked) return blocked;
  try {
    const read = await readConnectBody(req);
    if ("tooLarge" in read) return badReq(TOO_LARGE);
    const body = read.body, live = livePublish.safeParse(body);
    if (live.success) return reply(publishOwner(req, live.data));
    const parsed = MANAGE.safeParse(body);
    if (parsed.success) {
      const input = parsed.data;
      if (input.action === "setLiveGoal") return reply(setGoalOwner(req, input));
      const isObs = input.action === "create" && input.kind === "observer";
      if (isObs) {
        if (input.scope.type !== "canvas" || input.live !== undefined || input.task !== undefined) throw new ConnectError(400, "An observer is for one canvas, with no live switch or task");
        if (input.motion !== undefined && input.pixels !== true) throw new ConnectError(400, MOTION_NEEDS_PIXELS);
        assertObserverRequest(req, input.scope.canvasId);
      }
      const { owner, cookie } = browserOwner(req, isObs);
      return reply(manage(owner, input), cookie);
    }
    const review = reviewAction.safeParse(body);
    if (review.success) { const { owner, cookie } = browserOwner(req, review.data.action === "reviewShare"); return reply(await reviewOwner(req, owner, review.data), cookie); }
    const setup = setupAction.safeParse(body);
    if (!setup.success) return badReq("Bad request");
    const { owner, cookie } = browserOwner(req, setup.data.action === "setupApprove");
    return reply(setupOwner(req, owner, setup.data), cookie);
  } catch (e) { return connectError(e); }
});
export const OPTIONS = scopedOptions(path);
