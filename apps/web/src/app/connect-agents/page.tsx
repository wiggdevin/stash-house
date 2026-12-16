import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import Link from "@/lib/auth/scoped-link";
import { notFound } from "next/navigation";
import { AgentConnections } from "@/agent-ui/AgentConnections";
export const dynamic="force-dynamic";
export default async function ConnectAgents({searchParams}:{searchParams:Promise<{canvas?:string}>}){
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-5");
  if(process.env.STASH_ENABLE_BYOA!=="1")notFound();
  const {canvas}=await searchParams;
  return <main className="mx-auto max-w-3xl px-5 py-10 text-white">
    <Link href={canvas?"/canvas/"+encodeURIComponent(canvas):"/"} className="connect-link inline-flex items-center text-sm text-muted-foreground hover:text-white">← Back to Stash House</Link>
    <p className="mt-6 text-xs font-medium uppercase tracking-wide text-muted-foreground">Private V2 preview</p>
    <h1 className="mt-2 text-3xl font-semibold">Connect your agent</h1>
    <p className="mt-2 text-sm text-muted-foreground">Use your own Claude Code, Codex, Antigravity or Grok Build account. Connections are scoped to your chosen workspace and expire after 24 hours.</p>
    <AgentConnections initialCanvas={canvas??"main"}/>
  </main>;
}
