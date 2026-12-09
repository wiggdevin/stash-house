import { getIdentityStore, getStore, mintSyncGrant, requireCanvasPhase } from "@stash/data";
import { canvasDocName } from "@stash/doc/names";
import { requestSession, requestStoreScope, RequestScopeError } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { readAuthConfig } from "@/lib/auth/config";

const path="/api/canvases/[canvasId]/sync-grant";
const grantHandler=scopedRoute(path,"POST",async (req:Request,{params}:{params:Promise<{canvasId:string}>})=>{
  const mode=readAuthConfig().mode;
  const scope=requestStoreScope(req);
  if (mode==="open") {
    const host=req.headers.get("host");
    if (!host || req.headers.get("origin")!==`http://${host}`) throw new RequestScopeError(403);
  }
  const identity=getIdentityStore();
  requireCanvasPhase(identity);
  const {canvasId}=await params;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(canvasId)) return Response.json({error:"not found"},{status:404});
  getStore(scope).assertCanvasReference(canvasId);
  const session=mode==="google"?requestSession(req):null;
  if (mode==="google" && (!session || scope.userId!==session.userId)) throw new RequestScopeError(401);
  const grant=mintSyncGrant(identity,{...scope,canvasId,sessionId:session?.id ?? null,purpose:"browser",jobId:null},mode);
  if (!grant) throw new RequestScopeError(403);
  return Response.json({...grant,documentName:canvasDocName(scope.workspaceId,canvasId)},{headers:{"Cache-Control":"no-store"}});
});
export async function POST(req:Request,context:{params:Promise<{canvasId:string}>}){
  const response=await grantHandler(req,context);
  response.headers.set("Cache-Control","no-store");
  return response;
}
export const OPTIONS=scopedOptions(path);
