import { getIdentityStore,getStore,requireCanvasPhase } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
import { readAuthConfig } from "@/lib/auth/config";
import { CanvasList } from "@/canvas/CanvasList";

export default async function CanvasListPage(){
  const scope=await pageStoreScope("shared"), mode=readAuthConfig().mode;
  requireCanvasPhase(getIdentityStore());
  const canvases=getStore(scope).listCanvasSummaries();
  return <CanvasList initial={canvases} authority={{...scope,mode}} canRestore={scope.role==="owner"}/>;
}
