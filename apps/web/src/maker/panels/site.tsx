"use client";
import { setFrameMake } from "@stash/doc";
import { Globe, Maximize2 } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { PanelHeader } from "@/maker-canvas/panel-slot";
import { Button, control } from "@/ui";
import { useSiteStart } from "../site/controller";
import { useFrameChatRunning } from "../site/start";
import { SiteEditor } from "../site/SiteEditor";
import type { MakerPanel, MakerPanelProps } from "../types";

function SitePanel({ canvasId, doc, frame }: MakerPanelProps) {
  const [open, setOpen] = useState(true), { pending: creating, error, start: startMake } = useSiteStart(canvasId, frame.id);
  const chatRunning = useFrameChatRunning(canvasId, frame.id), pill = useRef<HTMLButtonElement>(null), wasOpen = useRef(open), header = useContext(PanelHeader);
  useEffect(() => { if (wasOpen.current && !open) pill.current?.focus(); wasOpen.current = open; }, [open]);
  if (!open) return <Button ref={pill} size="sm" variant="secondary" icon={Globe} onClick={() => setOpen(true)} onPointerDown={(e) => e.stopPropagation()} data-hotkey-boundary="" className="mx-3 my-3" data-testid="site-panel-open">Show site tools</Button>;
  return (
    <section aria-label="Site maker" className={cn("flex flex-col gap-4 text-foreground", header ? "px-3 py-3" : "mx-2 my-2 rounded-card bg-surface p-4")} data-testid="site-panel" data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      {frame.makeId ? (
        <>
          <SiteEditor key={frame.makeId} makeId={frame.makeId} variant="panel" title={frame.name} onClose={() => setOpen(false)} />
          <Link href={`/makes/site/${frame.makeId}`} className={cn(control("secondary", "sm"), "self-start")} data-testid="site-open-workspace"><Maximize2 className="size-4" aria-hidden />Open the workspace</Link>
        </>
      ) : (
        <div className="flex flex-col items-start gap-stack" onKeyDown={(e) => e.key === "Escape" && setOpen(false)} data-testid="site-panel-start">
          <p className="text-sm text-muted-foreground">Each site frame becomes one section. Previews and versions stay on this Mac.</p>
          <Button size="sm" icon={Globe} busy={creating || undefined} disabled={!creating && chatRunning} onClick={() => void startMake(frame.name.trim() || "Site", (makeId) => setFrameMake(doc, frame.id, makeId, "local-user"))} data-testid="site-start">Start site</Button>
          {error && <p role="alert" className="text-xs text-destructive" data-testid="site-start-error">{error}</p>}
        </div>
      )}
    </section>
  );
}

export const Panel: MakerPanel | null = SitePanel;
