"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * "Make" section of the canvas inspector (integrator, phase 4): Export PNG for ad and board frames, and Save to the
 * Made board for every make type. It lands in the inspector's panel slot (InSlot), so it follows the inspector's
 * keyboard and focus rules. Results and errors are announced in a polite live region with a link to the file or item.
 * Values: DESIGN.md "Maker layer patterns" (panel rows 34px, pill buttons, off-white primary, 100ms standard).
 */
import { frameChildren, getFrame } from "@stash/doc";
import type { FrameNode } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { InSlot } from "@/maker-canvas/panel-slot";
import { keys } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { kitEdit, onKitEdits } from "./brand/kit-edits";
import { clipEditor } from "./clip/useClip";
import { MakeActionError, assertLiveFrame, makeActionsApi } from "./make-actions-api";
import { motionFingerprint } from "./motion/fingerprint";
import { getMotionFreshness, onMotionFreshness, requestMotionRender } from "./motion/render-request";

const EXPORTS = new Set<FrameNode["makeType"]>(["ad", "board"]);
const SAVE_HINT: Record<FrameNode["makeType"], string> = {
  ad: "Saves a PNG of this frame.",
  board: "Saves a PNG of this frame.",
  "brand-kit": "Saves the kit with its DESIGN.md and tokens.",
  site: "Saves the newest build with page shots.",
  clip: "Saves the newest rendered MP4.",
  storyboard: "Saves the newest sheet with every shot.",
  "app-screen": "Saves the newest sheet with every screen.",
  motion: "Saves the newest rendered MP4.",
};

type Result =
  | { kind: "export"; url: string; size: string }
  | { kind: "save"; itemId: string; title: string }
  | { kind: "error"; text: string; renderAgain?: boolean }
  | { kind: "rendering" };

/** Save to Made refused a motion MP4 older than its frame (409 from make-save's fingerprint check). */
/** Output links are 44px tall on touch (3z WARN 11). */
const LINK = "inline-flex items-center underline underline-offset-2 max-sm:min-h-11 pointer-coarse:min-h-11";
const staleRender = (frame: FrameNode, e: unknown) => frame.makeType === "motion" && e instanceof MakeActionError && e.status === 409 && /render it again/.test(e.message);

const BTN =
  "inline-flex h-8 max-sm:h-11 pointer-coarse:h-11 items-center gap-1.5 rounded-full px-3.5 text-[14px] leading-5 font-medium transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#fdfdfd] disabled:opacity-50";

export function MakeActions({ canvasId, doc, frame }: { canvasId: string; doc: Y.Doc; frame: FrameNode }) {
  const queries = useQueryClient();
  const invalidateLibrary = useInvalidateLibrary();
  const [busy, setBusy] = useState<"export" | "save" | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  // 3z WARN 8: a motion frame says before the click why Save waits (no render yet, or the render is out of date).
  const fresh = useSyncExternalStore(onMotionFreshness, () => (frame.makeType === "motion" ? getMotionFreshness(frame.id) : null), () => null);
  const kitPending = () => frame.makeType === "brand-kit" && !!kitEdit(doc, frame.id);
  const kitDirty = useSyncExternalStore(onKitEdits, kitPending, () => false);
  const motionWait = fresh === "none" ? "Render an MP4 before saving." : fresh === "stale" ? "The frame changed since the last render. Render again before saving." : null;
  const waits = kitDirty ? "Use Save to make before saving this kit to Made." : motionWait;

  const run = async (what: "export" | "save") => {
    setBusy(what);
    setResult(null);
    // Only an "export unavailable" 503 after ensure means the Chromium shell is missing; a 503 from make creation or a
    // canvas-sync 503 ("canvas unavailable: …") carries its own text (audit 2026-12-15).
    let ensured = false;
    try {
      const live = () => getFrame(doc, frame.id);
      const make = await makeActionsApi.ensure(canvasId, frame, live);
      ensured = true;
      // B2: the frame again, right before the request (a peer may have turned it into a page view).
      assertLiveFrame(live);
      // PNG actions must render the same frame and layers that are visible here, even if sync is delayed.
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
          do {
            rev = await editor.flush();
          } while (rev !== null && editor.get().save === "pending");
          if (rev === null) throw new MakeActionError(409, editor.get().save === "conflict"
            ? "This clip changed elsewhere. Reload it before saving to Made. Reloading discards unsaved edits."
            : "Save the clip before saving it to Made.");
          expectRev = rev;
          assertLiveFrame(live);
        }
        const done = expectFrame
          ? await makeActionsApi.save(make.id, undefined, expectFrame)
          : await makeActionsApi.save(make.id, expectRev);
        invalidateLibrary();
        void queries.invalidateQueries({ queryKey: ["canvas-tray"] });
        void queries.invalidateQueries({ queryKey: keys.item(done.item.id) });
        void queries.invalidateQueries({ queryKey: ["canvas-item", done.item.id] });
        setResult({ kind: "save", itemId: done.item.id, title: done.item.title });
      }
    } catch (e) {
      const text = e instanceof MakeActionError ? (e.status === 503 && ensured && e.message.startsWith("export unavailable") ? "Export needs the local Chromium shell, which is missing." : e.status === 429 ? "An export is already running. Try again in a moment." : e.message) : "The request failed.";
      setResult({ kind: "error", text, renderAgain: staleRender(frame, e) });
    } finally {
      setBusy(null);
    }
  };

  const renderAgain = () => setResult(requestMotionRender(frame.id) ? { kind: "rendering" } : { kind: "error", text: "Open the motion panel to render this frame." });

  return (
    // Save to Made follows the make's own editing and preview controls (3z WARN 6).
    <InSlot doc={doc} actions>
      <section data-testid="make-actions" aria-label="Make" className="border-t border-gray-900 px-3 py-2.5">
        <h3 className="mb-2 text-[13px] leading-4 font-medium text-[#d4d4d4]">Make</h3>
        <div className="flex flex-wrap gap-2">
          {EXPORTS.has(frame.makeType) ? (
            <button type="button" data-testid="make-export-png" aria-label={`Export ${frame.name} as PNG`} disabled={!!busy} onClick={() => void run("export")} className={`${BTN} border border-[#2f2f2f] text-[#fdfdfd] hover:bg-white/5`}>
              {busy === "export" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
              Export PNG
            </button>
          ) : null}
          <button type="button" data-testid="make-save" aria-label={`Save ${frame.name} to the Made board`} aria-describedby={waits ? `make-save-waits-${frame.id}` : undefined} disabled={!!busy || !!waits} onClick={() => void run("save")} className={`${BTN} bg-[#fdfdfd] text-[#0e0e0e] hover:bg-[#e5e5e5]`}>
            {busy === "save" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
            Save to Made
          </button>
        </div>
        {waits ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <p id={`make-save-waits-${frame.id}`} data-testid="make-save-waits" className="text-[12px] leading-4 text-amber-200">
              {waits}
            </p>
            {fresh === "stale" ? (
              <button type="button" data-testid="make-render-first" onClick={renderAgain} className={`${BTN} border border-[#2f2f2f] text-[#fdfdfd] hover:bg-white/5`}>
                Render again
              </button>
            ) : null}
          </div>
        ) : (
          <p className="mt-2 text-[12px] leading-4 text-muted-foreground">{SAVE_HINT[frame.makeType]}</p>
        )}
        <p role="status" aria-live="polite" data-testid="make-actions-status" className="mt-1.5 text-[13px] leading-5 text-[#d4d4d4] empty:hidden">
          {result?.kind === "export" ? (
            <ScopedAnchor href={result.url} target="_blank" rel="noreferrer" data-testid="make-export-link" className={LINK}>
              PNG ready ({result.size})
            </ScopedAnchor>
          ) : result?.kind === "save" ? (
            <>
              Saved “{result.title}”.{" "}
              <Link href={`/i/${encodeURIComponent(result.itemId)}`} data-testid="make-saved-link" className={LINK}>
                Open
              </Link>{" "}
              ·{" "}
              <Link href="/b/made" data-testid="make-made-link" className={LINK}>
                Made board
              </Link>
            </>
          ) : result?.kind === "error" ? (
            <span data-testid="make-actions-error">{result.text}</span>
          ) : result?.kind === "rendering" ? (
            <span data-testid="make-rendering">Rendering. Save again when the MP4 is ready.</span>
          ) : null}
        </p>
        {result?.kind === "error" && result.renderAgain ? (
          <button type="button" data-testid="make-render-again" onClick={renderAgain} className={`${BTN} mt-2 border border-[#2f2f2f] text-[#fdfdfd] hover:bg-white/5`}>
            Render again
          </button>
        ) : null}
      </section>
    </InSlot>
  );
}
