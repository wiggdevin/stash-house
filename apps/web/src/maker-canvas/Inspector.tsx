"use client";
import { useFocusTrap } from "@/library/focus-trap";
import { layerLabel } from "./layer-label";
import { duplicate, LOCAL, rename, reorderInFrame, resizeFrame, setBounds, setLocked, setStyle, setVisible, toWorld, remove } from "@stash/doc";
import { FRAME_EDGE_MAX, FRAME_PRESETS, TEXT_STROKE_PX, textStrokeAdjustment, WORLD_LIMIT, type FrameNode, type NativeNode, type StylePatch } from "@stash/schema";
import { frameLocalBox } from "@/maker/node-css";
import { readShots } from "@/maker/storyboard/model";
import { useBoardView } from "@/maker/storyboard/store";
import { AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, ChevronDown, Copy, Eye, EyeOff, Image as ImageIcon, Lock, LockOpen, PenLine, Shapes, SlidersHorizontal, Trash2, Type, X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { FLOAT, PANEL } from "@/canvas/chrome";
import { bottomFadeMask, useMoreBelow } from "@/canvas/useEdgeFade";
import { cn } from "@/lib/cn";
import { Button, focusRing, IconButton, Tooltip, transitionFor } from "@/ui";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type * as Y from "yjs";
import { ColorField, inputClass, NumField, Section, Segments, SelectField, TextField } from "./fields";
import { NODE_LABEL } from "./FrameLayer";
import { useInspectorDrops } from "./ItemDrop";
import { MAKE_LABEL } from "./insert";
import { useAdvancedRef, useHeaderRef, useActionsRef, useFootRef, useSlotRef } from "./panel-slot";
import type { FontChoice } from "./useLibraryFonts";

export const NARROW_PX = 640;
type ArrangeDir = "front" | "forward" | "backward" | "back";

interface InspectorProps {
  doc: Y.Doc; frame: FrameNode; kids: NativeNode[]; node: NativeNode | null; selectedIds: string[];
  fonts: { choices: FontChoice[]; loading: boolean; error: string | null };
  narrow: boolean; phoneLeft?: number; railHeight?: number; insertions?: ReactNode; review?: ReactNode;
  open: boolean; onOpenChange: (open: boolean) => void; dock?: { right: number; bottom: number; width: number }; yielded?: boolean;
  act: (what: string, fn: () => void) => void; guarded: (what: string, fn: () => void) => void;
  onSelect: (ids: string[]) => void; onArrange?: (where: ArrangeDir) => void; onLock?: () => void;
}

const MAKE_FIRST = new Set<FrameNode["makeType"]>(["motion", "storyboard", "app-screen"]), ADVANCED_KEY = "stash:inspector:advanced";
const ARRANGE_OPS: readonly [ArrangeDir, string, string, typeof ArrowUp][] = [["front", "Bring", "to front", ArrowUpToLine], ["forward", "Bring", "forward", ArrowUp], ["backward", "Send", "backward", ArrowDown], ["back", "Send", "to back", ArrowDownToLine]];
const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900].map((w) => ({ value: String(w), label: String(w) }));
const ALIGN_OPTS = [{ value: "left" as const, label: "Align left", icon: AlignLeft }, { value: "center" as const, label: "Align centre", icon: AlignCenter }, { value: "right" as const, label: "Align right", icon: AlignRight }];
const FILL_OPTS = [{ value: "on" as const, label: "On" }, { value: "off" as const, label: "Off" }];
const FIT_OPTS = [{ value: "cover" as const, label: "Cover" }, { value: "contain" as const, label: "Contain" }, { value: "fill" as const, label: "Fill" }];
const ROLE_OPTS = [{ value: "none" as const, label: "None" }, { value: "background" as const, label: "Background" }, { value: "component" as const, label: "Component" }];
const STYLE_OPTS = [{ value: "normal" as const, label: "Roman" }, { value: "italic" as const, label: "Italic" }];
const CASE_OPTS = [{ value: "none" as const, label: "As typed" }, { value: "uppercase" as const, label: "UPPERCASE" }, { value: "lowercase" as const, label: "lowercase" }];

export function Inspector(p: InspectorProps) {
  const { frame, node } = p, layerFirst = node && !MAKE_FIRST.has(frame.makeType);
  const headerRef = useHeaderRef(p.doc), advancedRef = useAdvancedRef(p.doc), slotRef = useSlotRef(p.doc), actionsRef = useActionsRef(p.doc), footRef = useFootRef(p.doc);
  const reduced = !!useReducedMotion(), body = useMoreBelow<HTMLDivElement>(), hidden = p.narrow ? !p.open : !!p.yielded;
  const drops = useInspectorDrops(p.doc, hidden ? "" : frame.id);
  useFocusTrap(drops.root, p.narrow && !hidden, drops.root);
  const chip = useRef<HTMLButtonElement>(null), restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    (hidden ? chip.current : drops.root.current?.querySelector<HTMLButtonElement>("header button"))?.focus({ preventScroll: true });
    restoreFocus.current = false;
  }, [hidden, drops.root]);
  useLayoutEffect(() => { if (body.el) body.el.scrollTop = 0; }, [body.el, frame.id, node?.id]);
  if (hidden) return (
    <>
      <div ref={slotRef} hidden data-testid="maker-panel-slot" />
      <div ref={actionsRef} hidden data-testid="maker-actions-slot" />
      <Button ref={chip} variant="quiet" size="sm" icon={SlidersHorizontal} data-testid="maker-inspector-open" aria-expanded={false} aria-label={`Open inspector for ${node ? NODE_LABEL[node.type].toLowerCase() : "frame"} ${node ? layerLabel(node.name) : frame.name}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => { restoreFocus.current = true; p.onOpenChange(true); }} style={p.narrow ? { left: p.phoneLeft ?? 12 } : { right: p.dock?.right ?? 12 }} className={cn(FLOAT, "absolute top-3 z-30 h-9")}>
        Inspect
      </Button>
    </>
  );
  const closeSheet = () => { restoreFocus.current = true; p.onOpenChange(false); };
  const actions = <div ref={actionsRef} data-testid="maker-actions-slot" />, dock = p.dock ?? { right: 12, bottom: 12, width: 280 };
  return (
    <motion.aside ref={drops.root} data-testid="maker-inspector" data-hotkey-boundary data-canvas-undo aria-label="Inspector" role={p.narrow ? "dialog" : undefined} aria-modal={p.narrow || undefined} tabIndex={p.narrow ? -1 : undefined} onKeyDown={(e) => { if (p.narrow && e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); closeSheet(); } }} onPointerDown={(e) => e.stopPropagation()} className={cn(PANEL, "absolute z-40 flex flex-col overflow-clip rounded-panel motion-safe:animate-chip-in [&_[data-drop-active]]:bg-white/10 [&_[data-drop-active]]:ring-2 [&_[data-drop-active]]:ring-foreground [&_[data-drop-active]]:ring-inset", p.narrow ? "inset-x-2 bottom-2 max-h-[46dvh]" : "top-3")} initial={false} animate={p.narrow ? undefined : { right: dock.right, bottom: dock.bottom, width: dock.width }} transition={transitionFor("open", reduced)} style={p.narrow ? { bottom: (p.railHeight ?? 0) + 8 } : { right: dock.right, bottom: dock.bottom, width: dock.width }}>
      <header className="flex shrink-0 items-center gap-1 pt-3 pr-2 pb-2 pl-3">
        <InspectorTitle key={node?.id ?? frame.id} {...p} />
        <div ref={headerRef} className="empty:hidden" />
        <IconButton icon={X} data-testid="maker-inspector-close" label={p.narrow ? "Close inspector" : "Close inspector and clear selection"} onClick={() => { if (p.narrow) closeSheet(); else { drops.root.current?.closest<HTMLElement>("[data-testid=canvas-host]")?.focus(); p.onSelect([]); } }} />
      </header>
      {drops.error && <p role="alert" className="px-3 py-2 text-xs text-destructive">{drops.error}</p>}
      <div ref={body.ref} data-testid="maker-inspector-body" data-more={body.more || undefined} style={bottomFadeMask(body.more)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11 max-sm:[&_select]:min-h-11 pointer-coarse:[&_select]:min-h-11">
        {p.review}{p.insertions}
        {layerFirst && <NodeSections key={node.id} {...p} node={node} />}
        <div ref={slotRef} data-testid="maker-panel-slot" />
        {node && !layerFirst && <NodeSections key={node.id} {...p} node={node} />}
        {!node && p.selectedIds.length > 1 && <p className="px-3 py-2 text-xs text-muted-foreground" data-testid="maker-inspector-multi">Pick one layer to edit its style.</p>}
        <Advanced actions={frame.makeType === "ad" && actions} extras={<div ref={advancedRef} className="px-3 empty:hidden" />}>
          {node ? <NodeSettings key={node.id} {...p} node={node} /> : <FrameSections key={frame.id} {...p} />}
          {!node && p.selectedIds.length === 1 && p.selectedIds[0] === frame.id && (
            <Section title="Arrange" bare testid="maker-inspector-frame-arrange">
              <div className={TOOLS}>
                <ArrangeButtons prefix="maker-frame-arrange" noun="frame " disabled={frame.locked || !p.onArrange} onArrange={(w) => p.onArrange?.(w)} />
                <IconButton data-testid="maker-frame-lock" className="ml-auto" label={frame.locked ? `Unlock ${frame.name}` : `Lock ${frame.name}`} icon={frame.locked ? Lock : LockOpen} pressed={frame.locked} disabled={!p.onLock} onClick={() => p.onLock?.()} />
              </div>
            </Section>
          )}
        </Advanced>
        {frame.makeType !== "ad" && actions}
        {p.kids.length > 0 && <LayersList {...p} />}
      </div>
      <div ref={footRef} data-testid="maker-inspector-foot" className="shrink-0 empty:hidden" />
    </motion.aside>
  );
}

const TOOLS = "-mx-2 flex flex-wrap items-center gap-0.5";
const ArrangeButtons = ({ prefix, noun, disabled, onArrange }: { prefix: string; noun: string; disabled: boolean; onArrange: (w: ArrangeDir) => void }) => (
  <>{ARRANGE_OPS.map(([dir, verb, rest, Icon]) => <IconButton key={dir} data-testid={`${prefix}-${dir}`} label={`${verb} ${noun}${rest}`} icon={Icon} disabled={disabled} onClick={() => onArrange(dir)} />)}</>
);

function InspectorTitle({ node, frame, selectedIds, act, doc }: InspectorProps) {
  const [editing, setEditing] = useState(false), button = useRef<HTMLButtonElement>(null), opened = useRef(frame.name);
  const multi = selectedIds.length > 1, kind = MAKE_LABEL[frame.makeType], box = node ? frameLocalBox(frame, node) : frame;
  const title = node ? layerLabel(node.name) : multi ? `${selectedIds.length} layers selected` : frame.name;
  const label = node ? NODE_LABEL[node.type] : title === kind || title.startsWith(kind + " · ") ? "Frame" : kind;
  const finish = (value: string, focus: boolean) => {
    const name = value.trim();
    if (value !== opened.current && name && name !== opened.current && name !== frame.name) act("Rename", () => rename(doc, frame.id, name, LOCAL));
    setEditing(false);
    if (focus) requestAnimationFrame(() => button.current?.focus());
  };
  return (
    <div className="min-w-0 flex-1">
      <h2 data-testid="maker-inspector-title" className="text-sm font-medium text-white">
        {node || multi || frame.locked ? <span className="block truncate">{title}</span> : editing ? (
          <input autoFocus aria-label="Frame name" data-testid="maker-frame-name" maxLength={120} defaultValue={frame.name} onFocus={(e) => e.currentTarget.select()} onBlur={(e) => finish(e.currentTarget.value, false)} onKeyDown={(e) => { if (!e.nativeEvent.isComposing && (e.key === "Enter" || e.key === "Escape")) { e.preventDefault(); finish(e.key === "Escape" ? "" : e.currentTarget.value, true); } }} className={cn(inputClass, "-ml-1 block w-full px-2 text-sm focus-visible:-outline-offset-2")} />
        ) : (
          <Tooltip label={title}>
            <Button ref={button} variant="quiet" size="sm" aria-label={`Rename frame ${title}`} onClick={() => { opened.current = frame.name; setEditing(true); }} className="-ml-2.5 max-w-full px-2.5 text-sm text-white focus-visible:-outline-offset-2">
              <span className="truncate">{title}</span><PenLine className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </Button>
          </Tooltip>
        )}
      </h2>
      <p className="truncate text-xs text-muted-foreground tabular-nums">
        {multi ? frame.name : frame.makeType === "storyboard" && frame.makeId && !node ? <span data-testid="maker-inspector-shot"><ShotTitle doc={doc} frame={frame} makeId={frame.makeId} /></span> : label} · {Math.round(box.width)} × {Math.round(box.height)} px
      </p>
    </div>
  );
}

function ShotTitle({ doc, frame, makeId }: { doc: Y.Doc; frame: FrameNode; makeId: string }) {
  const sub = useCallback((l: () => void) => (doc.on("update", l), () => doc.off("update", l)), [doc]);
  const order = useSyncExternalStore(sub, () => readShots(doc, makeId).map((s) => s.id).join(" "), () => "");
  const ids = order ? order.split(" ") : [], view = useBoardView(makeId);
  const i = view.current && ids.includes(view.current) ? ids.indexOf(view.current) : ids.indexOf(frame.id);
  return i < 0 ? "Storyboard" : `Shot ${i + 1} of ${ids.length}`;
}

function Advanced({ children, extras, actions }: { children: ReactNode; extras: ReactNode; actions: ReactNode }) {
  const [open, setOpen] = useState(() => { try { return sessionStorage.getItem(ADVANCED_KEY) === "open"; } catch { return false; } });
  const toggle = () => { setOpen(!open); try { sessionStorage.setItem(ADVANCED_KEY, open ? "closed" : "open"); } catch { /* optional */ } };
  return (
    <section data-testid="maker-frame-settings" aria-label="Advanced" className="py-1">
      <div className="px-1">
        <Button variant="quiet" size="sm" data-testid="maker-frame-settings-toggle" aria-expanded={open} aria-controls="maker-advanced" onClick={toggle} className="w-full justify-between px-2">
          Advanced<ChevronDown className={cn("size-4 transition-transform duration-over", open && "rotate-180")} aria-hidden />
        </Button>
      </div>
      <div id="maker-advanced" hidden={!open}>{extras}{open && children}{actions}</div>
    </section>
  );
}

function FrameSections({ doc, frame, act, selectedIds }: InspectorProps) {
  const presets = FRAME_PRESETS.filter((x) => x.makeType === frame.makeType), locked = frame.locked;
  return (
    <Section title="Frame" bare testid="maker-inspector-frame">
      {selectedIds.length > 1 && <TextField id="maker-frame-name" label="Name" value={frame.name} max={120} disabled={locked} onCommit={(v) => v && act("Rename", () => rename(doc, frame.id, v, LOCAL))} />}
      <SelectField id="maker-frame-preset" label="Size" value={frame.presetId} disabled={locked} options={[...presets.map((x) => ({ value: x.id, label: x.id === frame.presetId ? x.label.replace(/\s*\d+ × \d+$/, "") : x.label })), { value: "custom", label: "Custom" }]} onCommit={(v) => v !== "custom" && act("Resize", () => resizeFrame(doc, frame.id, { presetId: v }, LOCAL))} />
      <div className="grid grid-cols-2 gap-x-2 gap-y-1">
        <NumField id="maker-frame-w" tight label="W" value={frame.width} min={16} max={FRAME_EDGE_MAX} disabled={locked} onCommit={(v) => act("Resize", () => resizeFrame(doc, frame.id, { width: v }, LOCAL))} />
        <NumField id="maker-frame-h" tight label="H" value={frame.height} min={16} max={FRAME_EDGE_MAX} disabled={locked} onCommit={(v) => act("Resize", () => resizeFrame(doc, frame.id, { height: v }, LOCAL))} />
      </div>
      <ColorField id="maker-frame-bg" label="Fill" value={frame.background} allowNone disabled={locked} onCommit={(v) => act("Fill", () => setStyle(doc, [frame.id], { background: v }, LOCAL))} />
    </Section>
  );
}

function StrokeFields({ node, style }: { node: Extract<NativeNode, { type: "text" | "shape" }>; style: (s: StylePatch) => void }) {
  const id = `maker-${node.type}-stroke`, [draftKey, resetDraft] = useState(0);
  return (
    <>
      <ColorField id={id} label="Stroke" value={node.stroke ?? null} allowNone disabled={node.locked} onCommit={(v) => style({ stroke: v })} />
      <NumField key={draftKey} id={`${id}-width`} label="Stroke px" value={node.strokeWidth ?? 0} min={0} max={200} disabled={node.locked} onCommit={(v) => (node.type === "text" && node.noFill && node.strokeWidth === TEXT_STROKE_PX && v > 0 && v < TEXT_STROKE_PX ? resetDraft((k) => k + 1) : style({ strokeWidth: v }))} />
    </>
  );
}

function NodeSections(p: InspectorProps & { node: NativeNode }) {
  const { doc, node: n, act } = p, dis = n.locked, bare = !MAKE_FIRST.has(p.frame.makeType);
  const style = (s: StylePatch) => act("Style", () => setStyle(doc, [n.id], n.type === "text" ? { ...s, ...textStrokeAdjustment(n, s) } : s, LOCAL));
  if (n.type === "text") {
    const fontOpts = [{ value: "", label: p.fonts.loading ? "Inter (loading library…)" : "Inter" }, ...(n.fontItemId && !p.fonts.choices.some((c) => c.itemId === n.fontItemId) ? [{ value: n.fontItemId, label: n.fontFamily }] : []), ...p.fonts.choices.map((c) => ({ value: c.itemId, label: c.name }))];
    return (
      <Section title="Type" bare={bare} testid="maker-inspector-type">
        <SelectField id="maker-text-font" label="Font" value={n.fontItemId ?? ""} disabled={dis} options={fontOpts} onCommit={(v) => { const c = p.fonts.choices.find((x) => x.itemId === v); style(c ? { fontItemId: c.itemId, fontFamily: c.name.slice(0, 120) } : { fontItemId: null, fontFamily: "Inter Variable" }); }} />
        {p.fonts.error && <p role="status" className="pl-20 text-xs text-muted-foreground" data-testid="maker-fonts-error">{p.fonts.error}; Inter is used.</p>}
        <div className="flex flex-col gap-1">
          <NumField id="maker-text-size" label="Size" value={n.fontSize} min={4} max={800} disabled={dis} onCommit={(v) => style({ fontSize: v })} />
          <SelectField id="maker-text-weight" label="Weight" value={String(n.fontWeight)} disabled={dis} options={WEIGHTS} onCommit={(v) => style({ fontWeight: Number(v) })} />
        </div>
        <ColorField id="maker-text-color" label="Colour" value={n.color} disabled={dis} onCommit={(v) => v && style({ color: v })} />
        <StrokeFields node={n} style={style} />
        <Segments id="maker-text-fill" label="Fill" value={n.noFill ? "off" : "on"} disabled={dis} options={FILL_OPTS} onCommit={(v) => style({ noFill: v === "off" })} />
        <Segments id="maker-text-align" label="Align" value={n.align} disabled={dis} options={ALIGN_OPTS} onCommit={(v) => style({ align: v })} />
      </Section>
    );
  }
  if (n.type === "layer") return (
    <Section title="Media" bare={bare} testid="maker-inspector-media">
      <Segments id="maker-layer-fit" label="Fit" value={n.fit} disabled={dis} options={FIT_OPTS} onCommit={(v) => style({ fit: v })} />
      <Segments id="maker-layer-role" label="Role" value={n.role ?? "none"} disabled={dis} options={ROLE_OPTS} onCommit={(v) => style({ role: v === "none" ? null : v })} />
      <NumField id="maker-layer-radius" label="Radius" value={n.radius ?? 0} min={0} max={4096} disabled={dis} onCommit={(v) => style({ radius: v })} />
    </Section>
  );
  if (n.type === "shape") return (
    <Section title="Shape" bare={bare} testid="maker-inspector-shape">
      <StrokeFields node={n} style={style} />
      {n.shape === "rect" && <NumField id="maker-shape-radius" label="Radius" value={n.radius} min={0} max={4096} disabled={dis} onCommit={(v) => style({ radius: v })} />}
    </Section>
  );
  return (
    <Section title="Swatch" bare={bare} testid="maker-inspector-swatch">
      <ColorField id="maker-swatch-hex" label="Colour" value={n.hex} disabled={dis} onCommit={(v) => v && style({ hex: v, label: n.label === n.hex || !n.label ? v : n.label })} />
      <TextField id="maker-swatch-label" label="Label" value={n.label ?? ""} max={80} disabled={dis} onCommit={(v) => style({ label: v || null })} />
      <TextField id="maker-swatch-role" label="Role" value={n.swatchRole ?? ""} max={40} placeholder="primary, accent…" disabled={dis} onCommit={(v) => style({ swatchRole: v || null })} />
    </Section>
  );
}

function NodeSettings(p: InspectorProps & { node: NativeNode }) {
  const { doc, frame, node: n, act } = p, dis = n.locked, b = frameLocalBox(frame, n);
  const style = (s: StylePatch) => act("Style", () => setStyle(doc, [n.id], s, LOCAL));
  // the fields show the size on screen; the layer stores it before its scale, at least 1, and a move leaves it alone
  const box = (patch: Partial<typeof b>) => {
    const next = { ...b, ...patch }, size: { width?: number; height?: number } = {};
    for (const [k, scale] of [["width", Math.abs(n.scaleX || 1)], ["height", Math.abs(n.scaleY || 1)]] as const) if (patch[k] !== undefined) { size[k] = Math.min(WORLD_LIMIT, Math.max(1, patch[k] / scale)); next[k] = size[k] * scale; }
    act("Move", () => setBounds(doc, n.id, { ...toWorld(frame, next.left, next.top, next.width, next.height), ...size }, LOCAL));
  };
  // a layer is stored from 1 to WORLD_LIMIT wide, so its scale decides how small and how large it can look
  const sizes = (scale: number) => {
    const smallest = Math.max(1, Math.round(Math.abs(scale || 1))), largest = Math.round(WORLD_LIMIT * Math.abs(scale || 1));
    return [Math.min(smallest, largest), Math.min(largest, Math.max(smallest, FRAME_EDGE_MAX))] as const;
  };
  const posFields: readonly [string, string, number, readonly [number, number], keyof typeof b][] = [["x", "X", b.left, [-FRAME_EDGE_MAX, FRAME_EDGE_MAX], "left"], ["y", "Y", b.top, [-FRAME_EDGE_MAX, FRAME_EDGE_MAX], "top"], ["w", "W", b.width, sizes(n.scaleX), "width"], ["h", "H", b.height, sizes(n.scaleY), "height"]];
  return (
    <>
      {n.type === "text" && (
        <Section title="Typography" bare>
          <NumField id="maker-text-leading" label="Leading" value={n.lineHeight} min={0.5} max={4} step={0.05} disabled={dis} onCommit={(v) => style({ lineHeight: v })} />
          <NumField id="maker-text-tracking" label="Tracking" value={n.letterSpacing} min={-0.5} max={2} step={0.01} disabled={dis} onCommit={(v) => style({ letterSpacing: v })} />
          <Segments id="maker-text-style" label="Style" value={n.fontStyle} disabled={dis} options={STYLE_OPTS} onCommit={(v) => style({ fontStyle: v })} />
          <SelectField id="maker-text-case" label="Case" value={n.textTransform ?? "none"} disabled={dis} options={CASE_OPTS} onCommit={(v) => style({ textTransform: v })} />
        </Section>
      )}
      <Section title="Position" bare testid="maker-inspector-node">
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {posFields.map(([id, label, val, [min, max], key]) => <NumField key={id} id={`maker-node-${id}`} tight label={label} whole value={Math.round(val)} min={min} max={max} disabled={dis} onCommit={(v) => box({ [key]: v })} />)}
        </div>
      </Section>
      {n.type !== "swatch" && (
        <Section title="Appearance" bare>
          <NumField id="maker-node-opacity" label="Opacity %" value={Math.round((n.opacity ?? 1) * 100)} min={0} max={100} disabled={dis} onCommit={(v) => style({ opacity: v / 100 })} />
          {n.type === "shape" && n.shape !== "line" && <ColorField id="maker-shape-fill" label="Fill" value={n.fill} allowNone disabled={dis} onCommit={(v) => style({ fill: v })} />}
        </Section>
      )}
      <Section title="Arrange" bare testid="maker-inspector-arrange">
        <div className={TOOLS}>
          <ArrangeButtons prefix="maker-arrange" noun="" disabled={dis} onArrange={(w) => p.guarded("Arrange", () => reorderInFrame(doc, n.id, w, LOCAL))} />
          <IconButton data-testid="maker-node-duplicate" className="ml-auto" label="Duplicate layer" icon={Copy} onClick={() => act("Duplicate", () => p.onSelect(duplicate(doc, [n.id], LOCAL)))} />
          <IconButton data-testid="maker-node-delete" label="Delete layer" icon={Trash2} disabled={dis} onClick={() => act("Delete", () => { remove(doc, [n.id], LOCAL); p.onSelect([frame.id]); })} />
        </div>
      </Section>
    </>
  );
}

// The icon already changes with the state, so a list of locked layers needs no filled pill on each row.
const ROW_TOGGLE = "text-muted-foreground aria-pressed:bg-transparent aria-pressed:text-white aria-pressed:ring-0";

function LayersList({ doc, frame, kids, selectedIds, act, guarded, onSelect }: InspectorProps) {
  return (
    <Section title={`Layers · ${kids.length}`} testid="maker-layers">
      <ul aria-label={`Layers in ${frame.name}`} className="-mx-1 flex flex-col gap-0.5">
        {[...kids].reverse().map((k) => {
          const name = layerLabel(k.name), label = k.type === "text" ? k.text.slice(0, 40) || name : name, selected = selectedIds.includes(k.id);
          const pick = (add: boolean) => onSelect(add ? (selected ? selectedIds.filter((x) => x !== k.id) : [...selectedIds, k.id]) : [k.id]);
          const Icon = k.type === "text" ? Type : k.type === "layer" ? ImageIcon : Shapes;
          return (
            <li key={k.id} aria-current={selected ? "true" : undefined} data-testid={`maker-layer-row-${k.id}`} tabIndex={0} onClick={(e) => !(e.target as HTMLElement).closest("button") && pick(e.shiftKey || e.metaKey)} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pick(e.shiftKey); } }} className={cn("flex h-9 cursor-default select-none items-center gap-2 rounded-row pr-0.5 pl-2 text-xs transition-colors duration-over max-sm:h-11 pointer-coarse:h-11", focusRing, "focus-visible:-outline-offset-2", selected ? "bg-gray-800 text-white" : "text-gray-300 hover:bg-white/5 hover:text-white")}>
              {k.type === "swatch" ? <span className="mx-0.5 size-3 shrink-0 rounded-control" style={{ background: k.hex }} aria-hidden /> : <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
              <span className="min-w-0 flex-1 truncate">{label}</span><span className="sr-only">{NODE_LABEL[k.type]}</span>
              <IconButton data-testid={`maker-layer-visible-${k.id}`} className={ROW_TOGGLE} icon={k.visible === false ? EyeOff : Eye} label={`${k.visible === false ? "Show" : "Hide"} ${name}`} pressed={k.visible === false} onClick={() => act("Visibility", () => setVisible(doc, [k.id], k.visible === false, LOCAL))} />
              <IconButton data-testid={`maker-layer-lock-${k.id}`} className={ROW_TOGGLE} icon={k.locked ? Lock : LockOpen} label={`${k.locked ? "Unlock" : "Lock"} ${name}`} pressed={k.locked} onClick={() => guarded("Lock", () => setLocked(doc, [k.id], !k.locked, LOCAL))} />
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
