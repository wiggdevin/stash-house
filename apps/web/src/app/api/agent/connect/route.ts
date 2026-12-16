import { scopedRoute, scopedSyncRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { browserOwner,ConnectError,list,manage,MANAGE,MOTION_NEEDS_PIXELS } from "@/agent-server/connect/broker";
import { connectGuard,connectError,reply } from "@/agent-server/connect/http";
import { reviewAction } from "@/contracts/frame-review";
import { reviewOwner } from "@/agent-server/connect/review-owner";
import { setupAction } from "@/contracts/workspace-setup";
import { readConnectBody, setupOwner, TOO_LARGE } from "@/agent-server/connect/setup-owner";
import { livePublish } from "@/contracts/live-canvas";
import { assertObserverRequest, publishOwner, setGoalOwner } from "@/agent-server/connect/live-owner";
export const dynamic="force-dynamic";
function GET(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  const {owner,cookie}=browserOwner(req); return reply({connections:list(owner)},cookie);
}
async function POST(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  try {
    const read=await readConnectBody(req);
    if("tooLarge" in read)return Response.json({error:TOO_LARGE},{status:400,headers:{"cache-control":"no-store"}});
    const body=read.body;
    // A background live publish: uses the existing owner cookie only, never mints or renews one.
    const live=livePublish.safeParse(body);
    if(live.success)return reply(publishOwner(req,live.data));
    const parsed=MANAGE.safeParse(body);
    if(parsed.success){
      const input=parsed.data;
      // The shared canvas goal: the existing owner cookie only, never minted or renewed.
      if(input.action==="setLiveGoal")return reply(setGoalOwner(req,input));
      // A read-only observer: shape, then request conditions, then the owner (a first pairing is not locked out).
      if(input.action==="create"&&input.kind==="observer"){
        if(input.scope.type!=="canvas"||input.live!==undefined||input.task!==undefined)throw new ConnectError(400,"An observer is for one canvas, with no live switch or task");
        if(input.motion!==undefined&&input.pixels!==true)throw new ConnectError(400,MOTION_NEEDS_PIXELS);
        assertObserverRequest(req,input.scope.canvasId);
        const {owner,cookie}=browserOwner(req,true); return reply(manage(owner,input),cookie);
      }
      const {owner,cookie}=browserOwner(req); return reply(manage(owner,input),cookie);
    }
    const review=reviewAction.safeParse(body);
    if(!review.success){
      const setup=setupAction.safeParse(body);
      if(!setup.success)return Response.json({error:"Bad request"},{status:400,headers:{"cache-control":"no-store"}});
      // A successful approval renews the owner cookie so the same owner can cancel and recover the setup.
      const {owner,cookie}=browserOwner(req,setup.data.action === "setupApprove");
      return reply(setupOwner(req,owner,setup.data),cookie);
    }
    // Keep the same owner able to revoke invitations through the entire review.
    const {owner,cookie}=browserOwner(req,review.data.action === "reviewShare");
    return reply(await reviewOwner(req,owner,review.data),cookie);
  }catch(e){return connectError(e);}
}

const scopedGET = scopedSyncRoute("/api/agent/connect", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/agent/connect", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/connect");
