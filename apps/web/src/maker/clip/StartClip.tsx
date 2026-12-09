"use client";
/** Empty clip: build the first timeline from the frame's library layers or from the tray picks. */
import type { FrameNode, LayerNode } from "@stash/schema";
import { Clapperboard, Layers, ListPlus } from "lucide-react";
import type { ClipController } from "./controller";
import { clipKindOf, type Picked } from "./picked";
import * as E from "./timeline-edit";
import { focusRing } from "./ui";

export function StartClip({ c, frame, layers, picked, notice }: { c: ClipController; frame: FrameNode; layers: LayerNode[]; picked: Picked[]; notice: string | null }) {
  const media = picked.filter((p) => clipKindOf(p));
  const btn = `flex h-10 w-full items-center gap-2.5 rounded-[10px] px-3 text-sm text-white bg-white/[0.06] hover:bg-white/[0.1] disabled:opacity-40 disabled:hover:bg-white/[0.06] ${focusRing}`;
  return (
    <div className="flex flex-col items-stretch gap-3 px-4 py-6" data-testid="clip-start">
      <div className="flex flex-col items-center gap-2 pb-2 text-center">
        <span className="grid size-11 place-items-center rounded-full bg-white/[0.06]">
          <Clapperboard className="size-5 text-gray-300" aria-hidden />
        </span>
        <p className="text-base font-medium text-white">Start the clip</p>
        <p className="max-w-[18rem] text-sm text-gray-400">Images hold for 2 s and videos play 3 s; change any of it after. Up to 60 s.</p>
      </div>
      <button
        type="button"
        data-testid="clip-start-frame"
        disabled={!layers.length}
        className={btn}
        onClick={() => c.edit(() => E.newTimeline(frame, E.segmentsFromLayers(layers)))}
      >
        <Layers className="size-4 text-gray-400" aria-hidden />
        <span className="flex-1 text-left">From this frame</span>
        <span className="text-xs text-gray-500">{layers.length ? `${layers.length} layer${layers.length === 1 ? "" : "s"}` : "no media layers"}</span>
      </button>
      <button
        type="button"
        data-testid="clip-start-picks"
        disabled={!media.length}
        className={btn}
        onClick={() => c.edit(() => E.newTimeline(frame, media.map((p) => ({ itemId: p.itemId, part: p.part, kind: clipKindOf(p) }))))}
      >
        <ListPlus className="size-4 text-gray-400" aria-hidden />
        <span className="flex-1 text-left">From tray picks</span>
        <span className="text-xs text-gray-500">{media.length ? `${media.length} image${media.length === 1 ? "" : "s"} or video${media.length === 1 ? "" : "s"}` : "pick images or videos"}</span>
      </button>
      {notice ? (
        <p role="alert" className="text-xs text-destructive">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
