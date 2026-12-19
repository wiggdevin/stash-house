"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { AD_TEMPLATES, type AdLayout } from "@stash/maker/ad";
import { mediaUrl, type AdTemplateId, type NodePlan } from "@stash/schema";
import { Check, Loader2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useContext, type CSSProperties } from "react";
import { cardMotion, motionProps } from "@/agent-ui/dock/motion";
import { cssFamily, fontFamilyFor } from "@/maker/node-css";
import { PanelHead, PanelRenderer, scaleMotion } from "../panel-ui";
import { AdSheetContext } from "./host";
import { adLibraryId, contactSheetProps } from "./source";

const LABEL = Object.fromEntries(AD_TEMPLATES.map((t) => [t.id, t.label])) as Record<AdTemplateId, string>;
export const appliedMotion = (reduced: boolean) => scaleMotion(reduced, 0.6, false);

function thumbNode(n: NodePlan, W: number, H: number, i: number) {
  const box: CSSProperties = { position: "absolute", left: `${(n.x / W) * 100}%`, top: `${(n.y / H) * 100}%`, width: `${(n.width / W) * 100}%`, height: `${(n.height / H) * 100}%` };
  if (n.type === "shape") return <span key={i} style={{ ...box, background: n.style.fill ?? "transparent", borderRadius: `${(n.style.radius / W) * 100}cqw`, opacity: n.style.opacity ?? 1 }} />;
  if (n.type === "layer") return <ScopedImg key={i} alt="" draggable={false} src={mediaUrl(n.asset.media)} style={{ ...box, objectFit: n.fit, borderRadius: `${(n.radius / W) * 100}cqw` }} />;
  if (n.type === "text") {
    const s = n.style, fontFamily = s.fontItemId ? `"${fontFamilyFor(s.fontItemId)}", ${cssFamily(s.fontFamily)}` : cssFamily(s.fontFamily);
    return <span key={i} style={{ ...box, overflow: "hidden", color: s.color, fontFamily, fontSize: `${(s.fontSize / W) * 100}cqw`, fontWeight: s.fontWeight, lineHeight: s.lineHeight, letterSpacing: `${s.letterSpacing}em`, textAlign: s.align, textTransform: s.textTransform ?? "none", overflowWrap: "break-word" }}>{n.text}</span>;
  }
  return <span key={i} style={{ ...box, background: n.hex }} />;
}

const AdThumb = ({ layout, width, height, label }: { layout: AdLayout; width: number; height: number; label: string }) => (
  <div role="img" aria-label={label} data-testid="ad-sheet-thumb" className="relative w-full overflow-hidden rounded-md shadow-[inset_0_0_0_1px_rgb(255_255_255/.12)] select-none" style={{ aspectRatio: `${width} / ${height}`, background: layout.background, containerType: "inline-size" }}>
    {layout.plan.map((n, i) => thumbNode(n, width, height, i))}
  </div>
);

const AdContactSheet = defineComponent({
  name: "AdContactSheet", description: "Show one headline in three ad layouts for the selected ad frame; a click applies one layout.", props: contactSheetProps,
  component: function ContactSheet({ props }) {
    const host = useContext(AdSheetContext), reduced = !!useReducedMotion(), target = host.target;
    return (
      <>
        <PanelHead kind="Contact sheet" title={props.headline} chip={target?.name} chipTestId="ad-sheet-target" chipTitle={target ? `Made for ${target.name}` : undefined} chipClassName="max-w-[45%] truncate" />
        <ul aria-label="Ad layouts" className="my-3 grid grid-cols-3 gap-2">
          {props.templates.map((t, i) => {
            const tile = host.tiles.get(t) ?? { status: "loading" as const }, applied = host.applied === t, busy = host.busy === t, name = LABEL[t] ?? t;
            return (
              <motion.li key={t} className="min-w-0" {...motionProps(cardMotion(reduced, i))} data-testid={`ad-sheet-tile-${t}`}>
                <button type="button" data-testid={`ad-sheet-apply-${t}`} aria-label={target ? `Use the ${name} layout on ${target.name}` : `Use the ${name} layout`} aria-pressed={applied} disabled={!!host.blocked || !!host.busy || tile.status !== "ready"} onClick={() => host.apply(t)} className="group flex w-full min-w-0 flex-col gap-1.5 rounded-lg p-1 text-left transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-white/[.04] focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent max-sm:min-h-11">
                  <span className={`relative block rounded-md transition-shadow duration-150 ${applied ? "shadow-[0_0_0_1.5px_#fdfdfd]" : ""}`}>
                    {tile.status === "ready" && target ? <AdThumb layout={tile.layout} width={target.width} height={target.height} label={`${name} layout preview`} /> : (
                      <span className="grid w-full place-items-center rounded-md bg-gray-950 px-1 text-center text-[10px] leading-3 text-gray-400 shadow-[inset_0_0_0_1px_rgb(255_255_255/.12)]" style={{ aspectRatio: target ? `${target.width} / ${target.height}` : "1 / 1" }}>{tile.status === "error" ? tile.message : "Preparing…"}</span>
                    )}
                    <AnimatePresence>{applied && <motion.span key="applied" data-testid="ad-sheet-applied" {...appliedMotion(reduced)} className="absolute top-1 right-1 grid size-5 place-items-center rounded-full bg-[#fdfdfd] text-[#0e0e0e]"><Check aria-hidden className="size-3" strokeWidth={3} /></motion.span>}</AnimatePresence>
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
        <p data-testid="ad-sheet-status" role="status" className="text-xs text-muted-foreground">{host.blocked ?? host.status}</p>
      </>
    );
  },
});

const library = createLibrary({ id: adLibraryId, components: [AdContactSheet] });
export default function AdRenderer({ program }: { program: string }) { return <PanelRenderer library={library} program={program} />; }
