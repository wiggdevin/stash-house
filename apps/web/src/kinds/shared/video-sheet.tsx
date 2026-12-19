"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { useId, useRef, useState } from "react";
import type { CanvasItemNode, Chapter } from "@stash/schema";
import type { SheetProps } from "@/contracts";
import { Player } from "./player";
import { CHIP_CLS, formatTime, sheetDetail, SheetShell, viewBool, viewNumber, viewWriter } from "./ui";

export function VideoLikeSheet({ kind, title, node, screenWidth, onViewChange, src, poster, chapters, durationS, defaultLoop }: {
  kind: "video" | "motion"; title: string; node: CanvasItemNode; screenWidth: number;
  onViewChange: SheetProps["onViewChange"]; src: string | null; poster: string | null;
  chapters: readonly Chapter[]; durationS: number | null; defaultLoop: boolean;
}) {
  const detail = sheetDetail(screenWidth);
  const set = viewWriter(kind, onViewChange);
  const trimIn = viewNumber(node, "viewTrimIn", 0);
  const trimOutRaw = viewNumber(node, "viewTrimOut", -1);
  const trimOut = trimOutRaw >= 0 ? trimOutRaw : null;
  const posterTime = viewNumber(node, "viewPosterTime", -1);
  const now = useRef(0), id = useId();

  if (detail === "tiny" || !src) {
    return (
      <SheetShell kind={kind} title={title} detail={detail}>
        {poster ? <ScopedImg data-testid={`${kind}-sheet-poster`} src={poster} alt={title} className="min-h-0 w-full flex-1 rounded-grid object-cover" /> : <p className="text-muted-foreground">{src ? null : "No playable file."}</p>}
      </SheetShell>
    );
  }
  return (
    <SheetShell kind={kind} title={title} detail={detail}>
      <Player src={src} poster={poster} title={title} chapters={chapters} loop={viewBool(node, "viewLoop", defaultLoop)} muted={viewBool(node, "viewMuted", true)} trimIn={trimIn || null} trimOut={trimOut} compact={detail === "compact"} testIdPrefix={`${kind}-sheet-player`} onLoopChange={(v) => set("viewLoop", v)} onMutedChange={(v) => set("viewMuted", v)} onTime={(t) => { now.current = t; }} />
      {detail === "full" && (
        <div className="grid grid-cols-2 gap-2 text-xs">
          <TrimField id={`${id}-in`} testId={`${kind}-trim-in`} label="Trim in (s)" max={durationS ?? undefined} stored={trimIn} commit={(t) => { const v = t === "" ? 0 : Number(t); if (Number.isFinite(v) && v >= 0 && (trimOut == null || v < trimOut)) set("viewTrimIn", v); }} />
          <TrimField id={`${id}-out`} testId={`${kind}-trim-out`} label="Trim out (s)" max={durationS ?? undefined} stored={trimOut} placeholder={durationS != null ? String(durationS) : "end"} commit={(t) => { const v = Number(t); if (t === "") set("viewTrimOut", undefined); else if (Number.isFinite(v) && v > trimIn) set("viewTrimOut", v); }} />
          <button type="button" data-testid={`${kind}-poster-time`} aria-label="Use the current frame as poster" onClick={() => set("viewPosterTime", Math.round(now.current * 10) / 10)} className={`col-span-2 justify-center hover:text-white ${CHIP_CLS}`}>
            Set poster frame{posterTime >= 0 ? ` (now ${formatTime(posterTime)})` : ""}
          </button>
        </div>
      )}
    </SheetShell>
  );
}

function TrimField({ id, testId, label, max, stored, placeholder, commit }: { id: string; testId: string; label: string; max: number | undefined; stored: number | null; placeholder?: string; commit: (text: string) => void }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <label htmlFor={id} className="space-y-1 text-muted-foreground">
      <span>{label}</span>
      <input id={id} data-testid={testId} type="number" min={0} max={max} step={0.1} value={text ?? (stored ?? "")} placeholder={placeholder} onChange={(e) => { setText(e.target.value); if (e.target.value.trim() !== "") commit(e.target.value.trim()); }} onBlur={() => { if (text !== null && text.trim() === "") commit(""); setText(null); }} className="block h-7 w-full rounded-md border border-input bg-gray-950 px-2 text-white" />
    </label>
  );
}
