"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * Canvas sheet for playable kinds (video, motion). View keys: viewTrimIn, viewTrimOut, viewLoop, viewMuted,
 * viewPosterTime. Tiny sheets show the poster only; nothing downloads until the sheet is at least compact.
 */
import { useId, useRef } from "react";
import type { CanvasItemNode, Chapter } from "@stash/schema";
import type { SheetProps } from "@/contracts";
import { formatTime } from "./media";
import { Player } from "./player";
import { SheetShell } from "./ui";
import { sheetDetail, viewBool, viewNumber, viewWriter } from "./view";

export function VideoLikeSheet({ kind, title, node, screenWidth, onViewChange, src, poster, chapters, durationS, defaultLoop }: {
  kind: "video" | "motion";
  title: string;
  node: CanvasItemNode;
  screenWidth: number;
  onViewChange: SheetProps["onViewChange"];
  src: string | null;
  poster: string | null;
  chapters: readonly Chapter[];
  durationS: number | null;
  defaultLoop: boolean;
}) {
  const detail = sheetDetail(screenWidth);
  const set = viewWriter(kind, onViewChange);
  const loop = viewBool(node, "viewLoop", defaultLoop);
  const muted = viewBool(node, "viewMuted", true);
  const trimIn = viewNumber(node, "viewTrimIn", 0);
  const trimOutRaw = viewNumber(node, "viewTrimOut", -1);
  const trimOut = trimOutRaw >= 0 ? trimOutRaw : null;
  const posterTime = viewNumber(node, "viewPosterTime", -1);
  const now = useRef(0);
  const id = useId();

  if (detail === "tiny" || !src) {
    return (
      <SheetShell kind={kind} title={title} detail={detail}>
        {poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg data-testid={`${kind}-sheet-poster`} src={poster} alt={title} className="min-h-0 w-full flex-1 rounded-grid object-cover" />
        ) : (
          <p className="text-muted-foreground">{src ? null : "No playable file."}</p>
        )}
      </SheetShell>
    );
  }

  const max = durationS ?? undefined;
  return (
    <SheetShell kind={kind} title={title} detail={detail}>
      <Player
        src={src}
        poster={poster}
        title={title}
        chapters={chapters}
        loop={loop}
        muted={muted}
        trimIn={trimIn || null}
        trimOut={trimOut}
        compact={detail === "compact"}
        testIdPrefix={`${kind}-sheet-player`}
        onLoopChange={(v) => set("viewLoop", v)}
        onMutedChange={(v) => set("viewMuted", v)}
        onTime={(t) => {
          now.current = t;
        }}
      />
      {detail === "full" ? (
        <div className="grid grid-cols-2 gap-2 text-xs">
          <label htmlFor={`${id}-in`} className="space-y-1 text-muted-foreground">
            <span>Trim in (s)</span>
            <input
              id={`${id}-in`}
              data-testid={`${kind}-trim-in`}
              type="number"
              min={0}
              max={max}
              step={0.1}
              value={trimIn}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 0) set("viewTrimIn", v);
              }}
              className="block h-7 w-full rounded-md border border-input bg-gray-950 px-2 text-white"
            />
          </label>
          <label htmlFor={`${id}-out`} className="space-y-1 text-muted-foreground">
            <span>Trim out (s)</span>
            <input
              id={`${id}-out`}
              data-testid={`${kind}-trim-out`}
              type="number"
              min={0}
              max={max}
              step={0.1}
              value={trimOut ?? ""}
              placeholder={durationS != null ? String(durationS) : "end"}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (e.target.value !== "" && Number.isFinite(v) && v > trimIn) set("viewTrimOut", v);
              }}
              className="block h-7 w-full rounded-md border border-input bg-gray-950 px-2 text-white"
            />
          </label>
          <button
            type="button"
            data-testid={`${kind}-poster-time`}
            aria-label="Use the current frame as poster"
            onClick={() => set("viewPosterTime", Math.round(now.current * 10) / 10)}
            className="col-span-2 inline-flex h-7 items-center justify-center rounded-md border border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300 hover:text-white"
          >
            Set poster frame{posterTime >= 0 ? ` (now ${formatTime(posterTime)})` : ""}
          </button>
        </div>
      ) : null}
    </SheetShell>
  );
}
