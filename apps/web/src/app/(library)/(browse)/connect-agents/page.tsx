import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import Link from "@/lib/auth/scoped-link";
import { ArrowLeft } from "lucide-react";
import { notFound } from "next/navigation";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { control } from "@/ui";
export const dynamic="force-dynamic";
export default async function ConnectAgents({searchParams}:{searchParams:Promise<{canvas?:string}>}){
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-5");
  if(process.env.STASH_ENABLE_BYOA!=="1")notFound();
  const {canvas}=await searchParams;
  return <div className="mx-auto max-w-3xl pt-7 text-foreground">
    {canvas&&<Link href={"/canvas/"+encodeURIComponent(canvas)} className={control("quiet","sm")+" connect-link mb-block -ml-3"}><ArrowLeft aria-hidden className="size-4"/>Back to canvas</Link>}
    <h1 className="text-base font-medium">Connect your agent</h1>
    <p className="mt-1 text-sm text-muted-foreground">Use your own agent account. Connections are scoped to your chosen workspace and expire after 24 hours.</p>
    <AgentConnections initialCanvas={canvas??"main"}/>
  </div>;
}
