import { getIdentityStore,getStore,requireCanvasPhase,StoreAccessError } from "@stash/data";
import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope,pageAgentCapabilities } from "@/lib/auth/page-context";
import { notFound } from "next/navigation";
import {AgentCapabilityProvider} from "@/agent-ui/capabilities";
import { CanvasHost } from "@/canvas/CanvasHost";
import { CANVAS_ID_RE } from "@/canvas/recent";

export default async function CanvasPage({ params }: { params: Promise<{ canvasId: string }> }) {
  const mode=readAuthConfig().mode;
  const scope=await pageStoreScope("shared");
  requireCanvasPhase(getIdentityStore());
  const { canvasId } = await params;
  // The sync server refuses any other doc name; a bad id would otherwise sit on "connecting" forever.
  if (!CANVAS_ID_RE.test(canvasId)) notFound();
  try {getStore(scope).assertCanvasReference(canvasId);} catch(e) {if(e instanceof StoreAccessError && e.status===404)notFound();throw e;}
  const host=<CanvasHost key={JSON.stringify([scope.workspaceId,scope.userId,canvasId])} canvasId={canvasId} authority={{...scope,mode}} />;
  if(mode==="open")return host;
  const capabilities=await pageAgentCapabilities(scope);
  return <AgentCapabilityProvider capabilities={capabilities} key={capabilities.authorityKey}>{host}</AgentCapabilityProvider>;
}
