import { resolve } from "node:path";
import { ArrowLeft } from "lucide-react";
import { notFound } from "next/navigation";
import { readAuthConfig } from "@/lib/auth/config";
import Link from "@/lib/auth/scoped-link";
import { control } from "@/ui";
import { Activity } from "./Activity";
import { ConnectAssistant } from "./ConnectAssistant";

export const dynamic = "force-dynamic";

/** /connect-assistant: approve the `stash-library` assistant connection (Spec 3A). Open mode on loopback only. */
export default async function ConnectAssistantPage({ searchParams }: { searchParams: Promise<{ pair?: string | string[] }> }) {
  if (readAuthConfig().mode !== "open") notFound();
  const raw = (await searchParams).pair;
  const pair = typeof raw === "string" && /^pr_[a-f0-9]{32}$/.test(raw) ? raw : null;
  const fixed = process.env.STASH_LIBRARY_BIN;
  const stable = fixed?.startsWith("/") === true;
  const bin = stable ? fixed : resolve(process.cwd(), "../../packages/agent/bin/stash-library-mcp.mjs");
  const port = process.env.STASH_WEB_PORT ?? process.env.PORT ?? "5340";
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Invalid web port");
  return (
    <main className="agent-connections mx-auto max-w-3xl px-5 py-4 sm:py-10 text-white">
      <Link href="/" className={`${control("quiet", "sm")} connect-link -ml-3`}><ArrowLeft aria-hidden className="size-4" />Back to Stash House</Link>
      <h1 className="mt-block text-base font-medium">Connect an assistant</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Assistants can search your library, read items and list boards. Seeing small image previews, creating boards and
        saving images each need your permission when you approve. They never get your original media files or the canvas,
        and never delete items or boards they did not create.
      </p>
      <ConnectAssistant pair={pair} bin={bin} stable={stable} port={port} savesEnabled={process.env.STASH_ASSISTANT_SAVE_URL === "1"} />
      <Activity />
    </main>
  );
}
