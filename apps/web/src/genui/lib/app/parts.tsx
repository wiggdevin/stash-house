"use client";
import { control, Button, Field } from "@/ui";
import { PreviewImg } from "@/lib/preview-img";
import type { FrameNode, NativeNode, Pick } from "@stash/schema";
import { Check, Link2, Unlink } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { APP_STATES, STATE_LABEL, splitStateName, type AppState } from "@/maker/app/flow";
import { ScreenView } from "@/maker/app/screen";
import { frameDecor } from "@/maker-canvas/frame-decor";

export const SECONDARY = control("secondary", "sm");

export function flowColumns(screens: readonly FrameNode[]): FrameNode[][] {
  const cols: FrameNode[][] = [], byName = new Map<string, FrameNode[]>();
  for (const f of screens) {
    const { base, state } = splitStateName(f.name), col = state ? byName.get(base) : undefined;
    if (col) col.push(f);
    else { const c = [f]; cols.push(c); if (!state && !byName.has(f.name)) byName.set(f.name, c); }
  }
  return cols;
}

function useEdgeFade() {
  const ref = useRef<HTMLDivElement>(null), [edges, setEdges] = useState({ l: false, r: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const on = () => setEdges({ l: el.scrollLeft > 1, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 });
    on();
    el.addEventListener("scroll", on, { passive: true });
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => { el.removeEventListener("scroll", on); ro.disconnect(); };
  }, []);
  const mask = edges.l || edges.r ? `linear-gradient(to right, ${edges.l ? "transparent" : "currentColor"}, currentColor 24px, currentColor calc(100% - 24px), ${edges.r ? "transparent" : "currentColor"})` : undefined;
  return { ref, style: { maskImage: mask, WebkitMaskImage: mask } };
}

export function FlowMap({ screens, kids, current, links, targets, onFocus, tile = 56 }: {
  screens: readonly FrameNode[]; kids: ReadonlyMap<string, NativeNode[]>; current: string;
  links: ReadonlyMap<string, number>; targets?: ReadonlyMap<string, readonly string[]>; onFocus?: (frameId: string) => void; tile?: number;
}) {
  const label = (f: FrameNode) => { const s = splitStateName(f.name).state; return s ? STATE_LABEL[s] : f.name; };
  const fade = useEdgeFade(), captionWidth = Math.max(84, tile);
  return (
    <div ref={fade.ref} style={fade.style} data-testid="app-flow-map" className="-mx-1 flex gap-stack overflow-x-auto px-1 pt-1 pb-2 [scrollbar-width:none]">
      {flowColumns(screens).map((col) => (
        <div key={col[0]!.id} className="flex shrink-0 flex-col gap-stack">
          {col.map((f) => {
            const k = tile / f.width, n = screens.indexOf(f) + 1, out = links.get(f.id) ?? 0;
            const to = (targets?.get(f.id) ?? []).map((id) => screens.find((s) => s.id === id)).filter((s): s is FrameNode => !!s);
            const body = (
              <>
                <span className={cn("relative block overflow-hidden bg-black ring-1 ring-white/10 transition-shadow duration-150", f.id === current && "ring-2 ring-foreground")} style={{ width: tile, height: Math.round(f.height * k), borderRadius: Math.max(4, (frameDecor(f)?.radius ?? 0) * k) }}>
                  <span className="absolute top-0 left-0 block origin-top-left" style={{ transform: `scale(${k})` }}><ScreenView frame={f} kids={kids.get(f.id) ?? []} media={false} /></span>
                </span>
                <span style={{ width: captionWidth }} className="mt-1 flex items-start gap-1 text-xs leading-4 text-muted-foreground"><span className="tabular-nums text-gray-300">{n}</span><span className="min-w-0 break-words">{label(f)}</span></span>
                {to.length ? (
                  <span data-testid="app-flow-to" style={{ width: captionWidth }} className="text-xs leading-4 break-words text-gray-300"><span aria-hidden>→ </span><span className="sr-only">{`${out} ${out === 1 ? "link" : "links"} to `}</span>{to.map((s) => `${screens.indexOf(s) + 1} ${label(s)}`).join(", ")}</span>
                ) : out ? <span className="sr-only">{`${out} ${out === 1 ? "link" : "links"} out`}</span> : null}
              </>
            );
            return onFocus ? (
              <Button key={f.id} type="button" data-testid="app-flow-tile" data-current={f.id === current || undefined} aria-label={`Screen ${n}: ${f.name}`} aria-current={f.id === current || undefined} onClick={() => onFocus(f.id)} variant="quiet" className="flex min-h-11 flex-col items-start rounded-row p-0 text-left">{body}</Button>
            ) : <div key={f.id} data-testid="app-flow-tile" data-current={f.id === current || undefined} aria-label={`Screen ${n}: ${f.name}`} className="flex flex-col items-start">{body}</div>;
          })}
        </div>
      ))}
    </div>
  );
}

export function LinkPicker({ node, screens, from, onLink }: { node: NativeNode | null; screens: readonly FrameNode[]; from: FrameNode; onLink: (toFrameId: string | null) => void }) {
  if (!node) return <p data-testid="app-link-hint" className="text-sm leading-[18px] text-muted-foreground">Select a layer on this screen to link it, or drag its blue handle onto a screen.</p>;
  const options = screens.filter((s) => s.id !== from.id);
  const name = node.type === "text" ? node.text.trim().split("\n")[0]!.slice(0, 32) || node.name : node.name;
  return (
    <div className="flex items-center gap-stack">
      <Link2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <Field as="select" label={name} data-testid="app-link-select" aria-label={`Link ${name} to`} value={node.linkTo && options.some((o) => o.id === node.linkTo) ? node.linkTo : ""} onChange={(e) => onLink(e.target.value || null)} className="truncate">
          <option value="">No link</option>
          {options.map((s) => <option key={s.id} value={s.id}>{`Link to ${s.name}`}</option>)}
      </Field>
    </div>
  );
}

export const ScreenStates = ({ have, onAdd, disabled }: { have: ReadonlySet<AppState>; onAdd: (s: AppState) => void; disabled?: boolean }) => (
  <div className="flex flex-wrap gap-stack" data-testid="app-states">
    {APP_STATES.map((s) => { const done = have.has(s); return <Button key={s} type="button" data-testid={`app-state-${s}`} disabled={disabled || done} aria-label={done ? `${STATE_LABEL[s]} state added` : `Add ${STATE_LABEL[s].toLowerCase()} state`} variant="secondary" onClick={() => onAdd(s)}>{done && <Check aria-hidden className="size-3.5" />}{STATE_LABEL[s]}</Button>; })}
  </div>
);

export type RefItem = { id: string; kind: string; title: string; cover: string | null; width: number | null; height: number | null };

export function ReferenceShortlist({ picks, items, onPlace, busy }: { picks: readonly Pick[]; items: ReadonlyMap<string, RefItem>; onPlace: (item: RefItem) => void; busy: string | null }) {
  if (!picks.length) return <p data-testid="app-refs-empty" className="text-sm leading-[18px] text-muted-foreground">Pick references in the tray to place them beside this screen.</p>;
  return (
    <ul className="grid grid-cols-2 gap-stack" data-testid="app-refs">
      {picks.slice(0, 6).map((p) => {
        const it = items.get(p.itemId);
        return (
          <li key={`${p.itemId}:${p.part ?? ""}`}>
            <Button type="button" data-testid="app-ref" disabled={!it || busy === p.itemId} aria-label={it ? `Place ${it.title || "reference"} beside the screen` : "Loading reference"} onClick={() => it && onPlace(it)} variant="quiet" className="block p-0 aspect-[3/4] w-full overflow-hidden rounded-row bg-black ring-1 ring-white/10 transition-shadow duration-150 hover:ring-white/30 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:opacity-50 max-sm:min-h-11">
              {it?.cover && <PreviewImg src={it.cover} sizes="auto, 314px" loading="lazy" fallbackWidth={320} alt="" className="size-full object-cover" draggable={false} />}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export const BrokenLinks = ({ count, onClear }: { count: number; onClear: () => void }) => count ? (
  <div role="status" data-testid="app-broken" className="mt-2 flex items-center justify-between gap-stack rounded-row bg-destructive/10 px-3 py-2 text-sm text-destructive">
    <span className="flex items-center gap-1.5"><Unlink aria-hidden className="size-3.5" />{count === 1 ? "1 broken link" : `${count} broken links`}</span>
    <Button type="button" data-testid="app-broken-clear" variant="quiet" className="min-h-9 rounded-control px-2 text-xs font-medium text-white hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none max-sm:min-h-11" onClick={onClear}>Clear</Button>
  </div>
) : null;
