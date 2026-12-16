"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * The storyboard surface's closed OpenUI library (S1; make-types spec section 2, "Generated panels"): StoryboardStrip,
 * BeatSheet, CoverageFlags and ShotStillPicker. The same look as the other generated panels: an 11px "what made this"
 * label, gray-950 rows, at most one off-white pill as the primary action, 44px targets at ≤640px. The strip reuses the
 * side panel's Strip (spring reorder) and ScrubBar (segments sized by clipLayout). Every write goes through the host
 * as one intent; without a host (no canvas) a panel says what it needs instead.
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { AlertTriangle, Check, Copy, Crosshair, ImageOff, Loader2, Plus } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useContext, useState, type ReactNode } from "react";
import { REDUCED, RISE } from "@/agent-ui/dock/motion";
import { cameraLabel, shotTypeLabel } from "@/maker/storyboard/labels";
import { boardLayout, formatS, shotAt, STILL_SLOT, sumDurations } from "@/maker/storyboard/model";
import { ScrubBar } from "@/maker/storyboard/Player";
import { ShotPicture } from "@/maker/storyboard/ShotPicture";
import { Strip } from "@/maker/storyboard/Strip";
import { STORYBOARD_LIMITS } from "@stash/schema";
import { PANEL_BUTTON, PANEL_LABEL } from "../panel-ui";
import { StoryboardContext, type StoryboardHost } from "./host";
import { beatSheetProps, coverageFlagsProps, shotStillPickerProps, storyboardLibraryId, storyboardStripProps } from "./source";

const SECONDARY =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-[#2f2f2f] px-3 text-xs font-medium text-[#d4d4d4] transition-colors duration-150 hover:bg-white/[.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-11";
const PRIMARY = PANEL_BUTTON + " inline-flex items-center justify-center gap-1.5";
const CHIP = "shrink-0 rounded-full border border-gray-800 px-2 py-0.5 text-[11px] leading-4 text-gray-300 tabular-nums";

/** The status line: rises 4px on the RISE spring; opacity only under reduced motion. */
export function statusMotion(reduced: boolean) {
  return reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: REDUCED }
    : { initial: { opacity: 0, y: 4 }, animate: { opacity: 1, y: 0 }, transition: { y: RISE, opacity: { duration: 0.12, ease: "linear" as const } } };
}

/** The chosen pick's ring: scales in on the RISE spring; opacity only under reduced motion. */
export function ringMotion(reduced: boolean) {
  return reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0, transition: REDUCED }, transition: REDUCED }
    : { initial: { opacity: 0, scale: 0.9 }, animate: { opacity: 1, scale: 1 }, exit: { opacity: 0, transition: { duration: 0.1, ease: "linear" as const } }, transition: { scale: RISE, opacity: { duration: 0.1, ease: "linear" as const } } };
}

function Head({ kind, title, chip }: { kind: string; title: string; chip?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <h3 data-testid="genui-made-by" className={PANEL_LABEL + " min-w-0 flex-1 truncate"}>
        {kind} · <span className="text-gray-200">{title}</span>
      </h3>
      {chip ? (
        <span data-testid="sbp-chip" className={CHIP}>
          {chip}
        </span>
      ) : null}
    </div>
  );
}

function Status({ host }: { host: StoryboardHost }) {
  const reduced = !!useReducedMotion();
  const s = host.status;
  return (
    <div className="min-h-4" aria-live="polite">
      {s ? (
        <motion.p
          key={s.seq}
          data-testid="sbp-status"
          data-tone={s.tone}
          role={s.tone === "error" ? "alert" : "status"}
          className={"text-xs " + (s.tone === "error" ? "text-[#fca5a5]" : "text-muted-foreground")}
          {...statusMotion(reduced)}
        >
          {s.text}
        </motion.p>
      ) : null}
    </div>
  );
}

/** A panel whose board is not here: says why, read only. */
function Away({ kind, title, text, children }: { kind: string; title: string; text: string; children?: ReactNode }) {
  return (
    <div data-testid="sbp-away" className="grid gap-2">
      <Head kind={kind} title={title} />
      {children}
      <p className="text-xs text-muted-foreground">{text}</p>
    </div>
  );
}

const NO_CANVAS = "Open the canvas this storyboard is on to see its shots.";
const shotsChip = (n: number, s: number) => `${n === 1 ? "1 shot" : `${n} shots`} · ${formatS(s)}`;

const StoryboardStrip = defineComponent({
  name: "StoryboardStrip",
  description: "The board's shots in order: drag a thumbnail to reorder; + Add shot or Duplicate after the chosen shot.",
  props: storyboardStripProps,
  component: function StoryboardStripPanel({ props }) {
    const host = useContext(StoryboardContext);
    const [chosen, setChosen] = useState<string | null>(null);
    const board = host?.board;
    if (!host || !board) return <Away kind="Storyboard" title={props.title} text={host?.missing ?? NO_CANVAS} />;
    const { shots, kids } = board;
    const layout = boardLayout(shots);
    const current = shots.find((s) => s.id === chosen) ?? shots[shots.length - 1] ?? null;
    const at = current ? shots.indexOf(current) : -1;
    const seg = layout.segments[at];
    const full = shots.length >= STORYBOARD_LIMITS.maxShots;
    const over = (add: number) => sumDurations(shots) + add > STORYBOARD_LIMITS.maxDurationS + 1e-9;
    const off = host.busy || !current;
    return (
      <div data-testid="sbp-strip" className="grid min-w-0 gap-3">
        <Head kind="Storyboard" title={props.title} chip={shotsChip(shots.length, layout.totalS)} />
        <div className="min-w-0">
          <Strip shots={shots} kids={kids} current={current?.id ?? null} onSelect={setChosen} onReorder={(order) => host.act("storyboard.reorder", { order })} />
        </div>
        <ScrubBar
          shots={shots}
          layout={layout}
          time={seg ? seg.startS + seg.fadeS : 0}
          current={current?.id ?? null}
          onSeek={(t) => {
            const i = shotAt(layout, t).index;
            if (shots[i]) setChosen(shots[i]!.id);
          }}
        />
        <p className="text-[11px] leading-4 text-gray-400">
          {current ? (
            <>
              After shot {at + 1} · <span className="text-gray-200">{current.caption || "No caption"}</span>
            </>
          ) : (
            "No shots"
          )}
        </p>
        <div className="grid grid-cols-2 gap-2 border-t border-gray-800 pt-3">
          <button type="button" data-testid="sbp-add" className={PRIMARY} disabled={off || full || over(2)} onClick={() => current && host.act("storyboard.addShot", { afterId: current.id, mode: "blank" })}>
            {host.busy ? <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" /> : <Plus aria-hidden className="size-3.5" />} Add shot
          </button>
          <button type="button" data-testid="sbp-duplicate" className={SECONDARY} disabled={off || full || over(current?.durationS ?? 0)} onClick={() => current && host.act("storyboard.addShot", { afterId: current.id, mode: "duplicate" })}>
            <Copy aria-hidden className="size-3.5" /> Duplicate
          </button>
        </div>
        <Status host={host} />
      </div>
    );
  },
});

const BeatSheet = defineComponent({
  name: "BeatSheet",
  description: "A proposed shot list. Make storyboard sends it; the agent lays the shots out as frames on the canvas.",
  props: beatSheetProps,
  component: function BeatSheetPanel({ props }) {
    const host = useContext(StoryboardContext);
    const total = props.shots.reduce((s, x) => s + (x.durationS ?? 2), 0);
    return (
      <div data-testid="sbp-beats" className="grid min-w-0 gap-3">
        <Head kind="Beat sheet" title={props.title} chip={shotsChip(props.shots.length, total)} />
        <ol className="grid gap-1.5">
          {props.shots.map((s, i) => (
            <li key={i} data-testid={`sbp-beat-${i + 1}`} className="grid grid-cols-[1.5rem_1fr_auto] items-baseline gap-2 rounded-lg border border-gray-800 bg-gray-950 px-3 py-2">
              <span className="text-[11px] text-gray-400 tabular-nums">{i + 1}</span>
              <span className="min-w-0">
                <span className="block text-sm break-words text-white">{s.caption || "No caption"}</span>
                <span className="block text-[11px] leading-4 text-gray-400">
                  {shotTypeLabel(s.shotType ?? "wide")} · {cameraLabel(s.shotCamera ?? "static")}
                </span>
              </span>
              <span className="text-[11px] text-gray-300 tabular-nums">{formatS(s.durationS ?? 2)}</span>
            </li>
          ))}
        </ol>
        <div className="grid gap-2 border-t border-gray-800 pt-3">
          <button
            type="button"
            data-testid="sbp-create"
            className={PRIMARY}
            disabled={!host?.canAnswer || host.busy}
            aria-describedby={host && !host.canAnswer && host.answerWhy ? "sbp-create-why" : undefined}
            onClick={() => host?.act("storyboard.create", { title: props.title, presetId: props.presetId, shots: props.shots })}
          >
            Make storyboard
          </button>
          {/* A disabled send says why (3z WARN 10). */}
          {host && !host.canAnswer && host.answerWhy && !host.status ? (
            <p id="sbp-create-why" data-testid="sbp-create-why" className="text-xs text-[#a3a3a3]">
              {host.answerWhy}
            </p>
          ) : host ? (
            <Status host={host} />
          ) : (
            <p className="text-xs text-muted-foreground">Open a chat to send this beat sheet.</p>
          )}
        </div>
      </div>
    );
  },
});

const CoverageFlags = defineComponent({
  name: "CoverageFlags",
  description: "What the board lacks or repeats (wide, close, jump cuts, captions); each flag shows its shot on the canvas.",
  props: coverageFlagsProps,
  component: function CoverageFlagsPanel({ props }) {
    const host = useContext(StoryboardContext);
    const board = host?.board;
    if (!host || !board) return <Away kind="Coverage" title={props.title} text={host?.missing ?? NO_CANVAS} />;
    const index = new Map(board.shots.map((s, i) => [s.id, i + 1]));
    const n = host.flags.length;
    return (
      <div data-testid="sbp-coverage" className="grid min-w-0 gap-3">
        <Head kind="Coverage" title={props.title} chip={n ? `${n} ${n === 1 ? "flag" : "flags"}` : "Covered"} />
        {n ? (
          <ul className="grid gap-1.5">
            {host.flags.map((f) => (
              <li key={f.id} data-testid={`sbp-flag-${f.id}`} data-kind={f.kind} className="flex min-w-0 items-center gap-2 rounded-lg border border-gray-800 bg-gray-950 py-1.5 pr-1.5 pl-3">
                <AlertTriangle aria-hidden className={"size-3.5 shrink-0 " + (f.kind === "missing" ? "text-[#fcd34d]" : "text-gray-400")} />
                <span className="min-w-0 flex-1 text-xs leading-4 text-gray-200">{f.text}</span>
                {f.frameId && index.has(f.frameId) ? (
                  <button type="button" data-testid="sbp-flag-show" className={SECONDARY + " shrink-0"} disabled={host.busy} onClick={() => host.act("storyboard.focusShot", { frameId: f.frameId })}>
                    <Crosshair aria-hidden className="size-3.5" /> Shot {index.get(f.frameId)}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p data-testid="sbp-covered" className="flex items-center gap-1.5 text-xs text-gray-200">
            <Check aria-hidden className="size-3.5 text-gray-400" /> Wide and close shots are there; no jump cuts, every caption is its own.
          </p>
        )}
        <Status host={host} />
      </div>
    );
  },
});

const ShotStillPicker = defineComponent({
  name: "ShotStillPicker",
  description: "The canvas picks as a grid: choose one and Set as still replaces the shot's still image.",
  props: shotStillPickerProps,
  component: function ShotStillPickerPanel({ props }) {
    const host = useContext(StoryboardContext);
    const reduced = !!useReducedMotion();
    const [chosen, setChosen] = useState<string | null>(null);
    const board = host?.board;
    const at = board ? board.shots.findIndex((s) => s.id === props.frameId) : -1;
    const shot = board && at >= 0 ? board.shots[at]! : null;
    if (!host || !board || !shot) return <Away kind="Still" title={props.title} text={host?.missing ?? (board ? "That shot is no longer on the board." : NO_CANVAS)} />;
    const key = (c: { itemId: string; part: string | null }) => `${c.itemId}:${c.part ?? ""}`;
    // The shot's applied still, so its pick reads "Current still" and the rest read as the choice of another (3z WARN 10).
    const still = (board.kids.get(shot.id) ?? []).find((k) => k.name === STILL_SLOT) as { itemId?: string; part?: string | null } | undefined;
    const isCurrent = (c: { itemId: string; part: string | null }) => !!still?.itemId && still.itemId === c.itemId && (still.part ?? null) === c.part;
    const current = host.picks.find(isCurrent);
    // Once the chosen pick is the shot's still it is no longer a choice: no ring, and Set as still has nothing to do.
    const pick = host.picks.find((c) => key(c) === chosen && !c.why && !isCurrent(c)) ?? null;
    const w = 132;
    const h = Math.round((w * shot.frame.height) / shot.frame.width);
    return (
      <div data-testid="sbp-still" className="grid min-w-0 gap-3">
        <Head kind="Still" title={props.title} chip={`Shot ${at + 1}`} />
        <div className="flex min-w-0 items-start gap-3">
          <ShotPicture frame={shot.frame} kids={board.kids.get(shot.id) ?? []} width={w} height={Math.min(h, 236)} className="shrink-0 rounded-md" testId="sbp-still-shot" />
          <p className="min-w-0 text-xs leading-4 text-gray-300">{shot.caption || "No caption"}</p>
        </div>
        {still ? (
          <p data-testid="sbp-current-still" className="text-xs text-[#d4d4d4]">
            {current ? `Current still: ${current.title || "Untitled"}.` : "This shot has a still."} {host.picks.some((c) => !isCurrent(c) && !c.why) ? "Choose another to replace it." : null}
          </p>
        ) : null}
        {host.picks.length ? (
          <div role="radiogroup" aria-label="Canvas picks" className="grid grid-cols-3 gap-2">
            {host.picks.map((c) => {
              const now = isCurrent(c);
              const on = key(c) === chosen && !now;
              return (
                <button
                  key={key(c)}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-testid="sbp-pick"
                  data-item={c.itemId}
                  title={c.why ?? c.title}
                  aria-description={c.why ?? (now ? "Current still" : undefined)}
                  disabled={!!c.why || now || host.busy}
                  onClick={() => setChosen(key(c))}
                  className="relative grid min-h-11 content-start gap-1 rounded-lg p-1 text-left focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:cursor-not-allowed"
                >
                  <span className={"relative block aspect-square overflow-hidden rounded-md bg-gray-950" + (c.why ? " opacity-40" : "")}>
                    {c.thumb ? <ScopedImg src={c.thumb} alt="" draggable={false} className="size-full object-cover" /> : <ImageOff aria-hidden className="absolute inset-0 m-auto size-4 text-gray-500" />}
                  </span>
                  <span className="truncate text-[11px] leading-4 text-gray-300">{c.title || "Untitled"}</span>
                  {/* The reason a pick cannot be a still, visible on touch too (not only in a title). */}
                  {c.why ? (
                    <span data-testid="sbp-pick-why" className="line-clamp-2 text-[11px] leading-4 text-amber-200">
                      {c.why}
                    </span>
                  ) : now ? (
                    <span data-testid="sbp-pick-current" className="flex items-center gap-1 text-[11px] leading-4 font-medium text-[#fdfdfd]">
                      <Check aria-hidden className="size-3" /> Current still
                    </span>
                  ) : null}
                  <AnimatePresence>{on ? <motion.span aria-hidden data-testid="sbp-pick-ring" className="pointer-events-none absolute inset-0 rounded-lg ring-2 ring-[#fdfdfd]" {...ringMotion(reduced)} /> : null}</AnimatePresence>
                </button>
              );
            })}
          </div>
        ) : host.picksLoading ? (
          <p data-testid="sbp-picks-loading" className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 aria-hidden className="size-3 motion-safe:animate-spin" /> Loading your picks…
          </p>
        ) : (
          <p data-testid="sbp-no-picks" className="text-xs text-muted-foreground">
            No images selected. Pick images on the canvas first; they show here.
          </p>
        )}
        <div className="grid gap-2 border-t border-gray-800 pt-3">
          <button type="button" data-testid="sbp-set-still" className={PRIMARY} disabled={!pick || host.busy} aria-describedby={!pick && host.picks.some((c) => !c.why && !isCurrent(c)) ? "sbp-set-still-why" : undefined} onClick={() => pick && host.act("storyboard.setStill", { frameId: shot.id, itemId: pick.itemId, part: pick.part })}>
            Set as still
          </button>
          {!pick && host.picks.some((c) => !c.why && !isCurrent(c)) && !host.status ? (
            <p id="sbp-set-still-why" data-testid="sbp-set-still-why" className="text-xs text-[#a3a3a3]">
              Choose an image first.
            </p>
          ) : (
            <Status host={host} />
          )}
        </div>
      </div>
    );
  },
});

const library = createLibrary({ id: storyboardLibraryId, components: [StoryboardStrip, BeatSheet, CoverageFlags, ShotStillPicker] });

/** `program` must come from `storyboardProgram`. A storyboard panel is written whole, so it never streams. */
export default function StoryboardRenderer({ program }: { program: string }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
}
