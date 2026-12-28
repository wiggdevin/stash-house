"use client";
import { ArrowLeft } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { control } from "@/ui";
import { SiteEditor } from "./SiteEditor";
import { useSite } from "./useSite";

export function SiteWorkspace({ makeId }: { makeId: string }) {
  const { state } = useSite(makeId);
  return (
    <main className="min-h-dvh bg-page px-4 pt-4 pb-10 text-foreground sm:px-6" data-testid="site-workspace">
      <nav aria-label="Back" className="mb-stack">
        <Link href={state ? `/canvas/${state.canvasId}` : "/"} className={cn(control("quiet", "sm"), "-ml-3")} data-testid="site-back-to-canvas">
          <ArrowLeft className="size-4" aria-hidden />{state ? "Back to the canvas" : "Home"}
        </Link>
      </nav>
      <SiteEditor makeId={makeId} variant="page" />
    </main>
  );
}
