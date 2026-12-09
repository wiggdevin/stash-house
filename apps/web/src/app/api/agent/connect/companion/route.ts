import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { authenticate,WORKER,work } from "@/agent-server/connect/broker";
import { connectGuard,connectError,reply } from "@/agent-server/connect/http";
import { readJson } from "@/library/server/http";
export const dynamic="force-dynamic";
async function POST(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  try {
    const c=authenticate(req,"companion");
    const parsed=WORKER.safeParse(await readJson(req,160*1024)); if(!parsed.success)return Response.json({error:"Bad request"},{status:400});
    return reply(work(c,parsed.data));
  }catch(e){return connectError(e);}
}

const scopedPOST = scopedRoute("/api/agent/connect/companion", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/connect/companion");
