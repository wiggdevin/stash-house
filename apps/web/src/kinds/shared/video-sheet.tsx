"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * Canvas sheet for playable kinds (video, motion). View keys: viewTrimIn, viewTrimOut, viewLoop, viewMuted,
 * viewPosterTime. Tiny sheets show the poster only; nothing downloads until the sheet is at least compact.
 */
import { useId, useRef, useState } from "react";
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
          <TrimField
            id={`${id}-in`}
            testId={`${kind}-trim-in`}
            label="Trim in (s)"
            max={max}
            stored={trimIn}
            // Empty means the start. Trim in must stay before trim out.
            commit={(text) => {
              const v = text === "" ? 0 : Number(text);
              if (Number.isFinite(v) && v >= 0 && (trimOut == null || v < trimOut)) set("viewTrimIn", v);
            }}
          />
          <TrimField
            id={`${id}-out`}
            testId={`${kind}-trim-out`}
            label="Trim out (s)"
            max={max}
            stored={trimOut}
            placeholder={durationS != null ? String(durationS) : "end"}
            // Empty clears the trim (play to the end). Trim out must stay after trim in.
            commit={(text) => {
              const v = Number(text);
              if (text === "") set("viewTrimOut", undefined);
              else if (Number.isFinite(v) && v > trimIn) set("viewTrimOut", v);
            }}
          />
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

/**
 * A trim field that keeps what the person types (a prefix such as "1" on the way to "12" may not be valid yet) and
 * writes only valid values. An empty field is written on blur. On blur it shows the stored value again, so script and
 * undo writes stay visible.
 */
function TrimField({ id, testId, label, max, stored, placeholder, commit }: {
  id: string;
  testId: string;
  label: string;
  max: number | undefined;
  stored: number | null;
  placeholder?: string;
  commit: (text: string) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  return (
    <label htmlFor={id} className="space-y-1 text-muted-foreground">
      <span>{label}</span>
      <input
        id={id}
        data-testid={testId}
        type="number"
        min={0}
        max={max}
        step={0.1}
        value={text ?? (stored ?? "")}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          // An empty field mid-edit (backspace, or a half-typed "3." some browsers report as "") is not a clear yet.
          if (e.target.value.trim() !== "") commit(e.target.value.trim());
        }}
        onBlur={() => {
          if (text !== null && text.trim() === "") commit("");
          setText(null);
        }}
        className="block h-7 w-full rounded-md border border-input bg-gray-950 px-2 text-white"
      />
    </label>
  );
}
