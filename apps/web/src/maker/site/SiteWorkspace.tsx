"use client";
/** The full-page site workspace (Maker-D): the editor with every device frame, and a way back to the canvas. */
import { ArrowLeft } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { SiteEditor } from "./SiteEditor";
import { useSite } from "./useSite";

export function SiteWorkspace({ makeId }: { makeId: string }) {
  const { state } = useSite(makeId);
  return (
    <main className="min-h-dvh bg-black px-4 pt-4 pb-10 text-white sm:px-6" data-testid="site-workspace">
      <nav aria-label="Back" className="mb-5">
        <Link
          href={state ? `/canvas/${state.canvasId}` : "/"}
          className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[14px] leading-5 text-gray-300 transition-colors duration-over hover:bg-white/10 hover:text-white"
          data-testid="site-back-to-canvas"
        >
          <ArrowLeft className="size-4" aria-hidden />
          {state ? "Back to the canvas" : "Home"}
        </Link>
      </nav>
      <SiteEditor makeId={makeId} variant="page" />
    </main>
  );
}
