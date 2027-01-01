"use client";
import { ArrowLeft } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { control, Tooltip } from "@/ui";
import { SiteEditor } from "./SiteEditor";
import { useSite } from "./useSite";

export function SiteWorkspace({ makeId }: { makeId: string }) {
  const { state } = useSite(makeId);
  const backLabel = state ? "Back to the canvas" : "Home";
  return (
    <main className="min-h-dvh bg-page text-foreground" data-testid="site-workspace">
      <SiteEditor
        makeId={makeId}
        variant="page"
        back={(
          <nav aria-label="Back" className="shrink-0">
            <Tooltip label={backLabel}>
              <Link
                href={state ? `/canvas/${state.canvasId}` : "/"}
                aria-label={backLabel}
                className={control("quiet", "sm", true)}
                data-testid="site-back-to-canvas"
              >
                <ArrowLeft className="size-4" aria-hidden />
              </Link>
            </Tooltip>
          </nav>
        )}
      />
    </main>
  );
}
