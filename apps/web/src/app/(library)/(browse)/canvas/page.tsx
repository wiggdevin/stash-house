import { getIdentityStore,getStore,requireCanvasPhase } from "@stash/data";
import { pageStoreScope } from "@/lib/auth/page-context";
import { readAuthConfig } from "@/lib/auth/config";
import { CanvasList } from "@/canvas/CanvasList";
import { canvasCards } from "@/canvas/server/covers";

export default async function CanvasListPage(){
  const scope=await pageStoreScope("shared"), mode=readAuthConfig().mode;
  requireCanvasPhase(getIdentityStore());
  const canvases=canvasCards(getStore(scope));
  return <CanvasList initial={canvases} authority={{...scope,mode}} canRestore={scope.role==="owner"}/>;
}
