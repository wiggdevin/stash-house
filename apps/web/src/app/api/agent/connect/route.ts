import { scopedRoute, scopedSyncRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { browserOwner,list,manage,MANAGE } from "@/agent-server/connect/broker";
import { connectGuard,connectError,reply } from "@/agent-server/connect/http";
import { readJson } from "@/library/server/http";
export const dynamic="force-dynamic";
function GET(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  const {owner,cookie}=browserOwner(req); return reply({connections:list(owner)},cookie);
}
async function POST(req:Request) {
  const blocked=connectGuard(req); if(blocked)return blocked;
  try {
    const parsed=MANAGE.safeParse(await readJson(req,16384)); if(!parsed.success)return Response.json({error:"Bad request"},{status:400});
    const {owner,cookie}=browserOwner(req); return reply(manage(owner,parsed.data),cookie);
  }catch(e){return connectError(e);}
}

const scopedGET = scopedSyncRoute("/api/agent/connect", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/agent/connect", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/connect");
