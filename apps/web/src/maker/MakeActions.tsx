"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { frameChildren, getFrame } from "@stash/doc";
import type { FrameNode } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import Link from "@/lib/auth/scoped-link";
import { useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { InSlot } from "@/maker-canvas/panel-slot";
import { Button, Tooltip } from "@/ui";
import { keys } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { kitEdit, onKitEdits } from "./brand/kit-edits";
import { clipEditor } from "./clip/useClip";
import { MakeActionError, assertLiveFrame, makeActionsApi } from "./make-actions-api";
import { motionFingerprint } from "./motion/fingerprint";
import { getMotionFreshness, onMotionFreshness, requestMotionRender } from "./motion/render-request";

const EXPORTS = new Set<FrameNode["makeType"]>(["ad", "board"]);
const SAVE_HINT: Record<FrameNode["makeType"], string> = {
  ad: "Saves a PNG of this frame.", board: "Saves a PNG of this frame.",
  "brand-kit": "Saves the kit with its DESIGN.md and tokens.", site: "Saves the newest build with page shots.",
  clip: "Saves the newest rendered MP4.", storyboard: "Saves the newest sheet with every shot.",
  "app-screen": "Saves the newest sheet with every screen.", motion: "Saves the newest rendered MP4.",
};
type Result = { kind: "export"; url: string; size: string } | { kind: "save"; itemId: string; title: string } | { kind: "error"; text: string; renderAgain?: boolean } | { kind: "rendering" };
const LINK = "inline-flex items-center text-white underline underline-offset-2 max-sm:min-h-11 max-sm:px-2 pointer-coarse:min-h-11 pointer-coarse:px-2";
const staleRender = (frame: FrameNode, e: unknown) => frame.makeType === "motion" && e instanceof MakeActionError && e.status === 409 && /render it again/.test(e.message);

export function MakeActions({ canvasId, doc, frame }: { canvasId: string; doc: Y.Doc; frame: FrameNode }) {
  const queries = useQueryClient(), invalidateLibrary = useInvalidateLibrary();
  const [busy, setBusy] = useState<"export" | "save" | null>(null), [result, setResult] = useState<Result | null>(null);
  const fresh = useSyncExternalStore(onMotionFreshness, () => (frame.makeType === "motion" ? getMotionFreshness(frame.id) : null), () => null);
  const kitPending = () => frame.makeType === "brand-kit" && !!kitEdit(doc, frame.id);
  const kitDirty = useSyncExternalStore(onKitEdits, kitPending, () => false);
  const waits = kitDirty ? "Use Save to make before saving this kit to Made."
    : fresh === "none" ? "Render an MP4 before saving."
    : fresh === "stale" ? "The frame changed since the last render. Render again before saving." : null;

  const run = async (what: "export" | "save") => {
    setBusy(what); setResult(null); let ensured = false;
    try {
      const live = () => getFrame(doc, frame.id), make = await makeActionsApi.ensure(canvasId, frame, live);
      ensured = true; assertLiveFrame(live);
      const expectFrame = EXPORTS.has(frame.makeType) ? motionFingerprint(live()!, frameChildren(doc, frame.id)) : undefined;
      if (what === "export") {
        const done = await makeActionsApi.exportPng(make.id, 1, frame.id, expectFrame);
        setResult({ kind: "export", url: done.url, size: `${done.output.width}×${done.output.height}` });
      } else {
        if (kitPending()) return;
        const editor = frame.makeType === "clip" ? clipEditor(doc, make.id) : undefined;
        let expectRev: number | undefined;
        if (editor) {
          let rev: number | null;
          do { rev = await editor.flush(); } while (rev !== null && editor.get().save === "pending");
          if (rev === null) throw new MakeActionError(409, editor.get().save === "conflict" ? "This clip changed elsewhere. Reload it before saving to Made. Reloading discards unsaved edits." : "Save the clip before saving it to Made.");
          expectRev = rev; assertLiveFrame(live);
        }
        const done = expectFrame ? await makeActionsApi.save(make.id, undefined, expectFrame) : await makeActionsApi.save(make.id, expectRev);
        invalidateLibrary();
        for (const queryKey of [["canvas-tray"], keys.item(done.item.id), ["canvas-item", done.item.id]]) void queries.invalidateQueries({ queryKey });
        setResult({ kind: "save", itemId: done.item.id, title: done.item.title });
      }
    } catch (e) {
      const text = e instanceof MakeActionError
        ? (e.status === 503 && ensured && e.message.startsWith("export unavailable") ? "Export needs the local Chromium shell, which is missing." : e.status === 429 ? "An export is already running. Try again in a moment." : e.message)
        : "The request failed.";
      setResult({ kind: "error", text, renderAgain: staleRender(frame, e) });
    } finally { setBusy(null); }
  };
  const renderAgain = () => setResult(requestMotionRender(frame.id) ? { kind: "rendering" } : { kind: "error", text: "Open the motion panel to render this frame." });
  // Every other maker panel has a main action of its own.
  return (
    <InSlot doc={doc} actions>
      <section data-testid="make-actions" aria-label="Make" className="border-t border-white/10 p-3">
        <div className="flex flex-wrap gap-2">
          <Tooltip label={SAVE_HINT[frame.makeType]} muted={!!waits}>
            <Button size="sm" variant={frame.makeType === "board" ? "primary" : "secondary"} data-testid="make-save" aria-label={`Save ${frame.name} to the Made board`} aria-description={waits ? undefined : SAVE_HINT[frame.makeType]} aria-describedby={waits ? `make-save-waits-${frame.id}` : undefined} busy={busy === "save" || undefined} disabled={busy !== "save" && (!!busy || !!waits)} onClick={() => void run("save")}>Save to Made</Button>
          </Tooltip>
          {EXPORTS.has(frame.makeType) && <Button size="sm" variant="secondary" data-testid="make-export-png" aria-label={`Export ${frame.name} as PNG`} busy={busy === "export" || undefined} disabled={busy === "save"} onClick={() => void run("export")}>Export PNG</Button>}
        </div>
        {waits && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <p id={`make-save-waits-${frame.id}`} data-testid="make-save-waits" className="text-xs text-muted-foreground">{waits}</p>
            {fresh === "stale" && <Button size="sm" variant="secondary" data-testid="make-render-first" onClick={renderAgain}>Render again</Button>}
          </div>
        )}
        <p role="status" aria-live="polite" data-testid="make-actions-status" className="mt-2 text-xs break-words text-muted-foreground empty:hidden">
          {result?.kind === "export" ? <ScopedAnchor href={result.url} target="_blank" rel="noreferrer" data-testid="make-export-link" className={LINK}>PNG ready ({result.size})</ScopedAnchor>
            : result?.kind === "save" ? <>Saved “{result.title}”. <Link href={`/i/${encodeURIComponent(result.itemId)}`} data-testid="make-saved-link" className={LINK}>Open</Link> · <Link href="/b/made" data-testid="make-made-link" className={LINK}>Made board</Link></>
            : result?.kind === "error" ? <span data-testid="make-actions-error" className="text-destructive">{result.text}</span>
            : result?.kind === "rendering" ? <span data-testid="make-rendering">Rendering. Save again when the MP4 is ready.</span> : null}
        </p>
        {result?.kind === "error" && result.renderAgain && <Button size="sm" variant="secondary" data-testid="make-render-again" onClick={renderAgain} className="mt-2">Render again</Button>}
      </section>
    </InSlot>
  );
}
