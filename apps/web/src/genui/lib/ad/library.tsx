"use client";
/**
 * The ad surface's closed OpenUI library (slice 2B): one component, `AdContactSheet(headline, templates)`, that shows
 * the same headline in three ad layouts for one frame. A tile click asks the host to apply that layout; the host
 * decides whether it may (the sheet's frame must be the selected one). Same look as the chat library's panels:
 * gray-900 card, an 11px "what made this" label, off-white primary, 44px targets at ≤640px.
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { AD_TEMPLATES } from "@stash/maker/ad";
import type { AdTemplateId } from "@stash/schema";
import { Check, Loader2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useContext } from "react";
import { cardMotion, motionProps, REDUCED, RISE } from "@/agent-ui/dock/motion";
import { PANEL_LABEL } from "../panel-ui";
import { AdSheetContext } from "./host";
import { adLibraryId, contactSheetProps } from "./source";
import { AdThumb } from "./thumb";

const LABEL: Record<AdTemplateId, string> = Object.fromEntries(AD_TEMPLATES.map((t) => [t.id, t.label])) as Record<AdTemplateId, string>;

/** The applied check: pops in on the RISE spring; opacity only under reduced motion. */
export function appliedMotion(reduced: boolean) {
  return reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: REDUCED }
    : { initial: { opacity: 0, scale: 0.6 }, animate: { opacity: 1, scale: 1 }, transition: { scale: RISE, opacity: { duration: 0.12, ease: "linear" as const } } };
}

const AdContactSheet = defineComponent({
  name: "AdContactSheet",
  description: "Show one headline in three ad layouts for the selected ad frame; a click applies one layout.",
  props: contactSheetProps,
  component: function ContactSheet({ props }) {
    const host = useContext(AdSheetContext);
    const reduced = !!useReducedMotion();
    const target = host.target;
    return (
      <>
        <div className="flex min-w-0 items-center gap-2">
          <h3 data-testid="genui-made-by" className={`min-w-0 flex-1 truncate ${PANEL_LABEL}`}>
            Contact sheet · <span className="text-gray-200">{props.headline}</span>
          </h3>
          {target ? (
            <span data-testid="ad-sheet-target" title={`Made for ${target.name}`} className="max-w-[45%] shrink-0 truncate rounded-full border border-gray-800 px-2 py-0.5 text-[11px] leading-4 text-gray-300">
              {target.name}
            </span>
          ) : null}
        </div>
        <ul aria-label="Ad layouts" className="my-3 grid grid-cols-3 gap-2">
          {props.templates.map((t, i) => {
            const tile = host.tiles.get(t) ?? { status: "loading" as const };
            const applied = host.applied === t;
            const busy = host.busy === t;
            const name = LABEL[t] ?? t;
            return (
              <motion.li key={t} className="min-w-0" {...motionProps(cardMotion(reduced, i))} data-testid={`ad-sheet-tile-${t}`}>
                <button
                  type="button"
                  data-testid={`ad-sheet-apply-${t}`}
                  aria-label={target ? `Use the ${name} layout on ${target.name}` : `Use the ${name} layout`}
                  aria-pressed={applied}
                  disabled={!!host.blocked || !!host.busy || tile.status !== "ready"}
                  onClick={() => host.apply(t)}
                  className="group flex w-full min-w-0 flex-col gap-1.5 rounded-lg p-1 text-left transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-white/[.04] focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent max-sm:min-h-11"
                >
                  <span className={"relative block rounded-md transition-shadow duration-150 " + (applied ? "shadow-[0_0_0_1.5px_#fdfdfd]" : "")}>
                    {tile.status === "ready" && target ? (
                      <AdThumb layout={tile.layout} width={target.width} height={target.height} label={`${name} layout preview`} />
                    ) : (
                      <span
                        className="grid w-full place-items-center rounded-md bg-gray-950 px-1 text-center text-[10px] leading-3 text-gray-400 shadow-[inset_0_0_0_1px_rgb(255_255_255/.12)]"
                        style={{ aspectRatio: target ? `${target.width} / ${target.height}` : "1 / 1" }}
                      >
                        {tile.status === "error" ? tile.message : "Preparing…"}
                      </span>
                    )}
                    <AnimatePresence>
                      {applied ? (
                        <motion.span
                          key="applied"
                          data-testid="ad-sheet-applied"
                          {...appliedMotion(reduced)}
                          className="absolute top-1 right-1 grid size-5 place-items-center rounded-full bg-[#fdfdfd] text-[#0e0e0e]"
                        >
                          <Check aria-hidden className="size-3" strokeWidth={3} />
                        </motion.span>
                      ) : null}
                    </AnimatePresence>
                  </span>
                  <span className="flex min-w-0 items-center justify-between gap-1 px-0.5 text-[11px] leading-4">
                    <span className="truncate text-gray-200">{name}</span>
                    <span className="shrink-0 text-gray-400">{busy ? <Loader2 aria-hidden className="size-3 animate-spin motion-reduce:animate-none" /> : applied ? "Applied" : "Use"}</span>
                  </span>
                </button>
              </motion.li>
            );
          })}
        </ul>
        <p data-testid="ad-sheet-status" role="status" className="text-xs text-muted-foreground">
          {host.blocked ?? host.status}
        </p>
      </>
    );
  },
});

const library = createLibrary({ id: adLibraryId, components: [AdContactSheet] });

/** `program` must come from `adProgram`. A sheet never streams: the host writes it whole. */
export default function AdRenderer({ program }: { program: string }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
}
