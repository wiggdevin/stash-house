"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * App panel parts (A1): FlowMap, LinkPicker, ScreenStates, ReferenceShortlist and the broken-links note. Pure views:
 * each takes data and callbacks; the panel runs the app intents. Plain words, no ids in text, 44 px targets at ≤640 px.
 */
import type { FrameNode, NativeNode, Pick } from "@stash/schema";
import { Check, Link2, Unlink } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { APP_STATES, STATE_LABEL, splitStateName, type AppState } from "@/maker/app/flow";
import { ScreenView } from "@/maker/app/screen";
import { frameDecor } from "@/maker-canvas/frame-decor";

export const SECONDARY =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-[#2f2f2f] px-3 text-xs font-medium text-[#d4d4d4] transition-colors duration-150 hover:bg-white/[.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-11";
const TILE_W = 56;

/** Columns as on the canvas: a screen with its state variants under it. */
export function flowColumns(screens: readonly FrameNode[]): FrameNode[][] {
  const cols: FrameNode[][] = [];
  const byName = new Map<string, FrameNode[]>();
  for (const f of screens) {
    const { base, state } = splitStateName(f.name);
    const col = state ? byName.get(base) : undefined;
    if (col) col.push(f);
    else {
      const c = [f];
      cols.push(c);
      if (!state && !byName.has(f.name)) byName.set(f.name, c);
    }
  }
  return cols;
}

/** Fades the edge a row scrolls past (left, right or both). */
function useEdgeFade() {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ l: false, r: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const on = () =>
      setEdges({
        l: el.scrollLeft > 1,
        r: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
      });
    on();
    el.addEventListener("scroll", on, { passive: true });
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", on);
      ro.disconnect();
    };
  }, []);
  const mask = edges.l || edges.r ? `linear-gradient(to right, ${edges.l ? "transparent" : "#000"}, #000 24px, #000 calc(100% - 24px), ${edges.r ? "transparent" : "#000"})` : undefined;
  return { ref, style: { maskImage: mask, WebkitMaskImage: mask } };
}

/** Every screen as a small thumbnail in flow order; the current one is ringed. A tile frames its screen when `onFocus` is given. */
export function FlowMap({
  screens,
  kids,
  current,
  links,
  targets,
  onFocus,
}: {
  screens: readonly FrameNode[];
  kids: ReadonlyMap<string, NativeNode[]>;
  current: string;
  links: ReadonlyMap<string, number>;
  targets?: ReadonlyMap<string, readonly string[]>;
  onFocus?: (frameId: string) => void;
}) {
  const label = (f: FrameNode) => (splitStateName(f.name).state ? STATE_LABEL[splitStateName(f.name).state!] : f.name);
  const fade = useEdgeFade();
  const cols = flowColumns(screens);
  return (
    <div ref={fade.ref} style={fade.style} data-testid="app-flow-map" className="-mx-1 flex gap-3 overflow-x-auto px-1 pt-1 pb-2 [scrollbar-width:none]">
      {cols.map((col) => (
        <div key={col[0]!.id} className="flex shrink-0 flex-col gap-2">
          {col.map((f) => {
            const k = TILE_W / f.width;
            const d = frameDecor(f);
            const n = screens.indexOf(f) + 1;
            const out = links.get(f.id) ?? 0;
            const to = (targets?.get(f.id) ?? []).map((id) => screens.find((s) => s.id === id)).filter((s): s is FrameNode => !!s);
            const body = (
              <>
                <span
                  className={cn("relative block overflow-hidden bg-[#0e0e0e] ring-1 ring-white/10 transition-shadow duration-150", f.id === current && "ring-2 ring-[rgb(var(--brand))]")}
                  style={{
                    width: TILE_W,
                    height: Math.round(f.height * k),
                    borderRadius: Math.max(4, (d?.radius ?? 0) * k),
                  }}
                >
                  <span className="absolute top-0 left-0 block origin-top-left" style={{ transform: `scale(${k})` }}>
                    <ScreenView frame={f} kids={kids.get(f.id) ?? []} media={false} />
                  </span>
                </span>
                {/* Titles wrap, and each screen names where its links go (3z WARN 5). */}
                <span className="mt-1 flex w-[84px] items-start gap-1 text-[11px] leading-4 text-[#a3a3a3]">
                  <span className="tabular-nums text-[#d4d4d4]">{n}</span>
                  <span className="min-w-0 break-words">{label(f)}</span>
                </span>
                {to.length ? (
                  <span data-testid="app-flow-to" className="w-[84px] text-[11px] leading-4 break-words text-[#d4d4d4]">
                    <span aria-hidden>→ </span>
                    <span className="sr-only">{`${out} ${out === 1 ? "link" : "links"} to `}</span>
                    {to.map((s) => `${screens.indexOf(s) + 1} ${label(s)}`).join(", ")}
                  </span>
                ) : out ? (
                  <span className="sr-only">{`${out} ${out === 1 ? "link" : "links"} out`}</span>
                ) : null}
              </>
            );
            return onFocus ? (
              <button
                key={f.id}
                type="button"
                data-testid="app-flow-tile"
                data-current={f.id === current || undefined}
                aria-label={`Screen ${n}: ${f.name}`}
                aria-current={f.id === current || undefined}
                onClick={() => onFocus(f.id)}
                className="flex min-h-11 flex-col items-start rounded-md text-left focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none"
              >
                {body}
              </button>
            ) : (
              <div key={f.id} data-testid="app-flow-tile" data-current={f.id === current || undefined} aria-label={`Screen ${n}: ${f.name}`} className="flex flex-col items-start">
                {body}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** "Link to" for the one selected layer: another screen of the flow, or none. */
export function LinkPicker({ node, screens, from, onLink }: { node: NativeNode | null; screens: readonly FrameNode[]; from: FrameNode; onLink: (toFrameId: string | null) => void }) {
  if (!node)
    return (
      <p data-testid="app-link-hint" className="text-[13px] leading-[18px] text-[#a3a3a3]">
        Select a layer on this screen to link it, or drag its blue handle onto a screen.
      </p>
    );
  const options = screens.filter((s) => s.id !== from.id);
  const name = node.type === "text" ? node.text.trim().split("\n")[0]!.slice(0, 32) || node.name : node.name;
  return (
    <div className="flex items-center gap-2">
      <Link2 aria-hidden className="size-4 shrink-0 text-[#a3a3a3]" />
      <label className="flex min-w-0 flex-1 items-center gap-2 text-[14px] text-[#d4d4d4]">
        <span className="max-w-[88px] shrink-0 truncate" title={name}>
          {name}
        </span>
        <select
          data-testid="app-link-select"
          aria-label={`Link ${name} to`}
          value={node.linkTo && options.some((o) => o.id === node.linkTo) ? node.linkTo : ""}
          onChange={(e) => onLink(e.target.value || null)}
          className="h-[30px] min-w-0 flex-1 truncate rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none max-sm:h-11"
        >
          <option value="">No link</option>
          {options.map((s) => (
            <option key={s.id} value={s.id}>
              {`Link to ${s.name}`}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** One button per state; a state the screen already has shows a check and is off. */
export function ScreenStates({ have, onAdd, disabled }: { have: ReadonlySet<AppState>; onAdd: (s: AppState) => void; disabled?: boolean }) {
  return (
    <div className="flex flex-wrap gap-2" data-testid="app-states">
      {APP_STATES.map((s) => {
        const done = have.has(s);
        return (
          <button
            key={s}
            type="button"
            data-testid={`app-state-${s}`}
            disabled={disabled || done}
            aria-label={done ? `${STATE_LABEL[s]} state added` : `Add ${STATE_LABEL[s].toLowerCase()} state`}
            className={SECONDARY}
            onClick={() => onAdd(s)}
          >
            {done ? <Check aria-hidden className="size-3.5" /> : null}
            {STATE_LABEL[s]}
          </button>
        );
      })}
    </div>
  );
}

export type RefItem = {
  id: string;
  kind: string;
  title: string;
  cover: string | null;
  width: number | null;
  height: number | null;
};

/** The tray picks as references to place beside the screen. */
export function ReferenceShortlist({ picks, items, onPlace, busy }: { picks: readonly Pick[]; items: ReadonlyMap<string, RefItem>; onPlace: (item: RefItem) => void; busy: string | null }) {
  if (!picks.length)
    return (
      <p data-testid="app-refs-empty" className="text-[13px] leading-[18px] text-[#a3a3a3]">
        Pick references in the tray to place them beside this screen.
      </p>
    );
  return (
    <ul className="grid grid-cols-3 gap-2" data-testid="app-refs">
      {picks.slice(0, 6).map((p) => {
        const it = items.get(p.itemId);
        return (
          <li key={`${p.itemId}:${p.part ?? ""}`}>
            <button
              type="button"
              data-testid="app-ref"
              disabled={!it || busy === p.itemId}
              aria-label={it ? `Place ${it.title || "reference"} beside the screen` : "Loading reference"}
              onClick={() => it && onPlace(it)}
              className="block aspect-[3/4] w-full overflow-hidden rounded-[8px] bg-[#0e0e0e] ring-1 ring-white/10 transition-shadow duration-150 hover:ring-white/30 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none disabled:opacity-50 max-sm:min-h-11"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {it?.cover ? <ScopedImg src={it.cover} alt="" className="size-full object-cover" draggable={false} /> : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** "2 broken links" and one Clear: links whose screen was deleted. */
export function BrokenLinks({ count, onClear }: { count: number; onClear: () => void }) {
  if (!count) return null;
  return (
    <div role="status" data-testid="app-broken" className="mt-2 flex items-center justify-between gap-2 rounded-[10px] bg-[#2a1616] px-3 py-2 text-[13px] text-[#fca5a5]">
      <span className="flex items-center gap-1.5">
        <Unlink aria-hidden className="size-3.5" />
        {count === 1 ? "1 broken link" : `${count} broken links`}
      </span>
      <button
        type="button"
        data-testid="app-broken-clear"
        className="min-h-9 rounded-full px-2 text-xs font-medium text-[#fdfdfd] hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none max-sm:min-h-11"
        onClick={onClear}
      >
        Clear
      </button>
    </div>
  );
}
