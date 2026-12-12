"use client";
/**
 * The maker inspector, docked right (about 280px) when a frame or a frame layer is selected: the selected layer's
 * box and style, arrange, the frame's size, preset and background, and the frame's layers list (select, hide, lock).
 * Every write is one @stash/doc op with origin local-user, so Cmd+Z undoes it. Under 640px it starts collapsed to a
 * chip, and opens as a bottom sheet the host keeps the frame clear of. Panel look: DESIGN "Maker layer patterns".
 */
import { layerLabel } from "./layer-label";
import { duplicate, LOCAL, rename, reorderInFrame, resizeFrame, setBounds, setLocked, setStyle, setVisible, toWorld, remove } from "@stash/doc";
import { FRAME_EDGE_MAX, FRAME_PRESETS, type FrameNode, type NativeNode, type StylePatch } from "@stash/schema";
import { frameLocalBox } from "@/maker/node-css";
import { readShots } from "@/maker/storyboard/model";
import { useBoardView } from "@/maker/storyboard/store";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Lock,
  LockOpen,
  Shapes,
  SlidersHorizontal,
  Square,
  Trash2,
  Type,
} from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { bottomFadeMask, useMoreBelow } from "@/canvas/useEdgeFade";
import { useCallback, useState, useSyncExternalStore, type ReactNode } from "react";
import type * as Y from "yjs";
import { ColorField, IconButton, NumField, Section, Segments, SelectField, TextField } from "./fields";
import { NODE_LABEL } from "./FrameLayer";
import { useActionsRef, useFootRef, useSlotRef } from "./panel-slot";
import type { FontChoice } from "./useLibraryFonts";

export const INSPECTOR_WIDTH = 280;
export const NARROW_PX = 640;

export interface InspectorProps {
  doc: Y.Doc;
  frame: FrameNode;
  kids: NativeNode[];
  /** The one selected frame layer, or null when the frame itself (or several layers) is selected. */
  node: NativeNode | null;
  selectedIds: string[];
  fonts: { choices: FontChoice[]; loading: boolean; error: string | null };
  narrow: boolean;
  /** Phones: the Inspect chip's left edge, right of the canvas's left rail (review rail WARN 3). Default 12. */
  phoneLeft?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Wide screens: where the host docks the inspector (it yields to the chat and the bottom chrome). Default: top-right, full height. */
  dock?: { right: number; bottom: number; width: number };
  /** Wide screens: the right slot is taken (pinned agent dock) or too short; show the Inspect chip instead. */
  yielded?: boolean;
  act: (what: string, fn: () => void) => void;
  /**
   * The host's guarded path for the layer Arrange buttons and the row Lock only (N2a fix 2): one undo step each, and
   * ignored while a move, resize, group resize or pinch owns the undo capture. Every other edit uses `act`.
   */
  guarded: (what: string, fn: () => void) => void;
  onSelect: (ids: string[]) => void;
  /** Stack order and lock for the selected frame (N2a): the host's actions, one undo step each. */
  onArrange?: (where: "front" | "forward" | "backward" | "back") => void;
  onLock?: () => void;
}

export function Inspector(p: InspectorProps) {
  const { frame, node } = p;
  // Make-first (3z WARN 6): a motion, storyboard or app frame opens on its make panel; the generic frame fields wait
  // behind a collapsed "Frame settings" below it.
  const slotFirst = MAKE_FIRST.has(frame.makeType);
  const slotRef = useSlotRef(p.doc);
  const actionsRef = useActionsRef(p.doc);
  const footRef = useFootRef(p.doc);
  const reduce = useReducedMotion();
  const body = useMoreBelow<HTMLDivElement>();
  if ((p.narrow && !p.open) || (!p.narrow && p.yielded)) {
    return (
      <>
        {/* The make panel stays mounted (and hidden) while the inspector is collapsed. */}
        <div ref={slotRef} hidden data-testid="maker-panel-slot" />
        <div ref={actionsRef} hidden data-testid="maker-actions-slot" />
        <button
          type="button"
          data-testid="maker-inspector-open"
          aria-label={`Open inspector for ${node ? NODE_LABEL[node.type].toLowerCase() : "frame"} ${node ? layerLabel(node.name) : frame.name}`}
          aria-expanded={false}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => p.onOpenChange(true)}
          // Narrow: top left, right of the rail. Wide (yielded): top right, left of the pinned agent dock.
          style={p.narrow ? { left: p.phoneLeft ?? 12 } : { right: p.dock?.right ?? 12 }}
          className="absolute top-3 z-30 flex h-9 items-center gap-1.5 rounded-full bg-gray-950 px-3 text-[13px] font-medium text-foreground shadow-xl max-sm:h-11"
        >
          <SlidersHorizontal className="size-4" aria-hidden />
          Inspect
        </button>
      </>
    );
  }
  const dock = p.dock ?? { right: 12, bottom: 12, width: INSPECTOR_WIDTH };
  return (
    <motion.aside
      data-testid="maker-inspector"
      data-hotkey-boundary
      data-canvas-undo
      aria-label="Inspector"
      onPointerDown={(e) => e.stopPropagation()}
      className={
        "absolute z-40 flex flex-col overflow-hidden bg-gray-950 shadow-2xl motion-safe:animate-[chip-in_180ms_cubic-bezier(.25,.25,0,1)] " +
        (p.narrow ? "inset-x-2 bottom-2 max-h-[46dvh] rounded-[20px]" : "top-3 rounded-2xl")
      }
      // The dock slides when the chat opens or the bottom chrome needs room: duration-slide, ease-out-expo (DESIGN.md).
      initial={false}
      animate={p.narrow ? undefined : { right: dock.right, bottom: dock.bottom, width: dock.width }}
      transition={{ duration: reduce ? 0 : 0.35, ease: [0.16, 1, 0.3, 1] }}
      style={p.narrow ? undefined : { right: dock.right, bottom: dock.bottom, width: dock.width }}
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-gray-900 pr-1.5 pl-3">
        {node ? <NodeIcon type={node.type} /> : <Square className="size-4 text-muted-foreground" aria-hidden />}
        <h2 className="min-w-0 flex-1 truncate text-[14px] font-medium" data-testid="maker-inspector-title">
          {node ? layerLabel(node.name) : frame.makeType === "storyboard" && frame.makeId ? <ShotTitle doc={p.doc} frame={frame} makeId={frame.makeId} /> : frame.name}
        </h2>
        {p.narrow ? (
          <IconButton testid="maker-inspector-close" label="Close inspector" onClick={() => p.onOpenChange(false)}>
            <ChevronDown className="size-4" aria-hidden />
          </IconButton>
        ) : null}
      </header>
      {/* A bottom fade while more sections sit below (review design/1d NIT 22). */}
      <div ref={body.ref} data-testid="maker-inspector-body" data-more={body.more || undefined} style={bottomFadeMask(body.more)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {/* A motion layer is edited in its motion panel first: its steps sit above the generic layer fields (3x m). */}
        {slotFirst ? (
          <>
            <div ref={slotRef} data-testid="maker-panel-slot" />
            <div ref={actionsRef} data-testid="maker-actions-slot" />
          </>
        ) : null}
        {node ? <NodeSections {...p} node={node} /> : null}
        {!node && p.selectedIds.length > 1 ? (
          <p className="px-3 py-2 text-[13px] text-muted-foreground" data-testid="maker-inspector-multi">
            {p.selectedIds.length} layers selected. Drag to move them together, or pick one to edit its style.
          </p>
        ) : null}
        {!node ? slotFirst ? <FrameSettings key={frame.id} {...p} /> : <FrameSections {...p} /> : null}
        {!node && p.selectedIds.length === 1 && p.selectedIds[0] === frame.id ? <FrameArrange {...p} /> : null}
        {slotFirst ? null : (
          <>
            <div ref={slotRef} data-testid="maker-panel-slot" />
            <div ref={actionsRef} data-testid="maker-actions-slot" />
          </>
        )}
        <LayersList {...p} />
      </div>
      {/* The make panel's export or render bar draws here, outside the faded scroller, fully opaque (3z BLOCK 3). */}
      <div ref={footRef} data-testid="maker-inspector-foot" className="shrink-0 empty:hidden" />
    </motion.aside>
  );
}

function NodeIcon({ type }: { type: NativeNode["type"] }) {
  const c = "size-4 text-muted-foreground";
  return type === "text" ? (
    <Type className={c} aria-hidden />
  ) : type === "layer" ? (
    <ImageIcon className={c} aria-hidden />
  ) : (
    <Shapes className={c} aria-hidden />
  );
}

// ---------- the frame ----------

const MAKE_FIRST = new Set<FrameNode["makeType"]>(["motion", "storyboard", "app-screen"]);

/** The frame fields behind one disclosure, for make-first frames (3z WARN 6). Closed each time a frame is selected. */
/** A storyboard's heading names the shot being edited, which the strip can move off the canvas selection (3z WARN 9). */
function ShotTitle({ doc, frame, makeId }: { doc: Y.Doc; frame: FrameNode; makeId: string }) {
  const sub = useCallback((l: () => void) => (doc.on("update", l), () => doc.off("update", l)), [doc]);
  const order = useSyncExternalStore(sub, () => readShots(doc, makeId).map((s) => s.id).join(" "), () => "");
  const ids = order ? order.split(" ") : [];
  const view = useBoardView(makeId);
  const i = view.current && ids.includes(view.current) ? ids.indexOf(view.current) : ids.indexOf(frame.id);
  return i < 0 ? frame.name : `Shot ${i + 1} of ${ids.length}`;
}

function FrameSettings(p: InspectorProps) {
  const [open, setOpen] = useState(false);
  const id = `maker-frame-settings-${p.frame.id}`;
  return (
    <section data-testid="maker-frame-settings" aria-label="Frame settings" className="border-t border-gray-900">
      <button
        type="button"
        data-testid="maker-frame-settings-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
        className="flex h-9 w-full items-center justify-between px-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-[rgb(var(--brand))] pointer-coarse:h-11"
      >
        Frame settings
        <ChevronDown className={"size-3.5 transition-transform duration-150" + (open ? " rotate-180" : "")} aria-hidden />
      </button>
      {open ? (
        <div id={id}>
          <FrameSections {...p} />
        </div>
      ) : null}
    </section>
  );
}

function FrameSections({ doc, frame, act }: InspectorProps) {
  const presets = FRAME_PRESETS.filter((x) => x.makeType === frame.makeType);
  const locked = frame.locked;
  return (
    <>
      <Section title="Frame" testid="maker-inspector-frame">
        <TextField
          id="maker-frame-name"
          label="Name"
          value={frame.name}
          max={120}
          disabled={locked}
          onCommit={(v) => v && act("Rename", () => rename(doc, frame.id, v, LOCAL))}
        />
        <SelectField
          id="maker-frame-preset"
          label="Size"
          value={frame.presetId}
          disabled={locked}
          options={[...presets.map((x) => ({ value: x.id, label: x.label })), { value: "custom", label: "Custom" }]}
          onCommit={(v) => v !== "custom" && act("Resize", () => resizeFrame(doc, frame.id, { presetId: v }, LOCAL))}
        />
        <div className="grid grid-cols-2 gap-x-2">
          <NumField
            id="maker-frame-w"
            tight
            label="W"
            value={frame.width}
            min={16}
            max={FRAME_EDGE_MAX}
            disabled={locked}
            onCommit={(v) => act("Resize", () => resizeFrame(doc, frame.id, { width: v }, LOCAL))}
          />
          <NumField
            id="maker-frame-h"
            tight
            label="H"
            value={frame.height}
            min={16}
            max={FRAME_EDGE_MAX}
            disabled={locked}
            onCommit={(v) => act("Resize", () => resizeFrame(doc, frame.id, { height: v }, LOCAL))}
          />
        </div>
        <ColorField
          id="maker-frame-bg"
          label="Fill"
          value={frame.background}
          allowNone
          disabled={locked}
          onCommit={(v) => act("Fill", () => setStyle(doc, [frame.id], { background: v }, LOCAL))}
        />
      </Section>
    </>
  );
}

/** The frame's stack place among frames and its lock (N2a): the layer Arrange row's buttons, plus Lock. Never behind "Frame settings". */
function FrameArrange({ frame, onArrange, onLock }: InspectorProps) {
  const dis = frame.locked || !onArrange;
  const go = (where: "front" | "forward" | "backward" | "back") => () => onArrange?.(where);
  return (
    <Section title="Arrange" testid="maker-inspector-frame-arrange">
      <div className="flex flex-wrap items-center gap-0.5">
        <IconButton testid="maker-frame-arrange-front" label="Bring frame to front" disabled={dis} onClick={go("front")}>
          <ArrowUpToLine className="size-4" aria-hidden />
        </IconButton>
        <IconButton testid="maker-frame-arrange-forward" label="Bring frame forward" disabled={dis} onClick={go("forward")}>
          <ArrowUp className="size-4" aria-hidden />
        </IconButton>
        <IconButton testid="maker-frame-arrange-backward" label="Send frame backward" disabled={dis} onClick={go("backward")}>
          <ArrowDown className="size-4" aria-hidden />
        </IconButton>
        <IconButton testid="maker-frame-arrange-back" label="Send frame to back" disabled={dis} onClick={go("back")}>
          <ArrowDownToLine className="size-4" aria-hidden />
        </IconButton>
        <span className="mx-1 h-4 w-px bg-gray-900" aria-hidden />
        <IconButton
          testid="maker-frame-lock"
          label={frame.locked ? `Unlock ${frame.name}` : `Lock ${frame.name}`}
          pressed={frame.locked}
          disabled={!onLock}
          onClick={() => onLock?.()}
        >
          {frame.locked ? <Lock className="size-4" aria-hidden /> : <LockOpen className="size-4" aria-hidden />}
        </IconButton>
      </div>
    </Section>
  );
}

// ---------- the selected layer ----------

function NodeSections(p: InspectorProps & { node: NativeNode }) {
  const { doc, frame, node: n, act } = p;
  const style = (s: StylePatch) => act("Style", () => setStyle(doc, [n.id], s, LOCAL));
  const b = frameLocalBox(frame, n);
  const box = (patch: Partial<typeof b>) => {
    const next = { ...b, ...patch };
    act("Move", () =>
      setBounds(
        doc,
        n.id,
        {
          ...toWorld(frame, next.left, next.top, next.width, next.height),
          width: next.width,
          height: next.height,
        },
        LOCAL,
      ),
    );
  };
  const dis = n.locked;
  return (
    <>
      <Section title="Position" testid="maker-inspector-node">
        <div className="grid grid-cols-2 gap-x-2">
          <NumField
            id="maker-node-x"
            tight
            label="X"
            value={Math.round(b.left)}
            min={-FRAME_EDGE_MAX}
            max={FRAME_EDGE_MAX}
            disabled={dis}
            onCommit={(v) => box({ left: v })}
          />
          <NumField
            id="maker-node-y"
            tight
            label="Y"
            value={Math.round(b.top)}
            min={-FRAME_EDGE_MAX}
            max={FRAME_EDGE_MAX}
            disabled={dis}
            onCommit={(v) => box({ top: v })}
          />
          <NumField
            id="maker-node-w"
            tight
            label="W"
            value={Math.round(b.width)}
            min={1}
            max={FRAME_EDGE_MAX}
            disabled={dis}
            onCommit={(v) => box({ width: v })}
          />
          <NumField
            id="maker-node-h"
            tight
            label="H"
            value={Math.round(b.height)}
            min={1}
            max={FRAME_EDGE_MAX}
            disabled={dis}
            onCommit={(v) => box({ height: v })}
          />
        </div>
        {n.type !== "swatch" ? (
          <NumField
            id="maker-node-opacity"
            label="Opacity %"
            value={Math.round((n.opacity ?? 1) * 100)}
            min={0}
            max={100}
            disabled={dis}
            onCommit={(v) => style({ opacity: v / 100 })}
          />
        ) : null}
      </Section>
      {n.type === "text" ? (
        <Section title="Type" testid="maker-inspector-type">
          <SelectField
            id="maker-text-font"
            label="Font"
            value={n.fontItemId ?? ""}
            disabled={dis}
            options={[
              {
                value: "",
                label: p.fonts.loading ? "Inter (loading library…)" : "Inter",
              },
              ...(n.fontItemId && !p.fonts.choices.some((c) => c.itemId === n.fontItemId) ? [{ value: n.fontItemId, label: n.fontFamily }] : []),
              ...p.fonts.choices.map((c) => ({
                value: c.itemId,
                label: c.name,
              })),
            ]}
            onCommit={(v) => {
              const c = p.fonts.choices.find((x) => x.itemId === v);
              style(c ? { fontItemId: c.itemId, fontFamily: c.name.slice(0, 120) } : { fontItemId: null, fontFamily: "Inter Variable" });
            }}
          />
          {p.fonts.error ? (
            <p role="status" className="pl-22 text-[12px] text-muted-foreground" data-testid="maker-fonts-error">
              {p.fonts.error}; Inter is used.
            </p>
          ) : null}
          <div className="flex flex-col gap-1">
            <NumField id="maker-text-size" label="Size" value={n.fontSize} min={4} max={800} disabled={dis} onCommit={(v) => style({ fontSize: v })} />
            <SelectField
              id="maker-text-weight"
              label="Weight"
              value={String(n.fontWeight)}
              disabled={dis}
              options={[100, 200, 300, 400, 500, 600, 700, 800, 900].map((w) => ({ value: String(w), label: String(w) }))}
              onCommit={(v) => style({ fontWeight: Number(v) })}
            />
            <NumField
              id="maker-text-leading"
              label="Leading"
              value={n.lineHeight}
              min={0.5}
              max={4}
              step={0.05}
              disabled={dis}
              onCommit={(v) => style({ lineHeight: v })}
            />
            <NumField
              id="maker-text-tracking"
              label="Tracking"
              value={n.letterSpacing}
              min={-0.5}
              max={2}
              step={0.01}
              disabled={dis}
              onCommit={(v) => style({ letterSpacing: v })}
            />
          </div>
          <ColorField id="maker-text-color" label="Colour" value={n.color} disabled={dis} onCommit={(v) => v && style({ color: v })} />
          <Segments
            id="maker-text-align"
            label="Align"
            value={n.align}
            disabled={dis}
            options={[
              {
                value: "left",
                label: "Align left",
                icon: <AlignLeft className="size-3.5" aria-hidden />,
              },
              {
                value: "center",
                label: "Align centre",
                icon: <AlignCenter className="size-3.5" aria-hidden />,
              },
              {
                value: "right",
                label: "Align right",
                icon: <AlignRight className="size-3.5" aria-hidden />,
              },
            ]}
            onCommit={(v) => style({ align: v })}
          />
          <Segments
            id="maker-text-style"
            label="Style"
            value={n.fontStyle}
            disabled={dis}
            options={[
              { value: "normal", label: "Roman" },
              { value: "italic", label: "Italic" },
            ]}
            onCommit={(v) => style({ fontStyle: v })}
          />
          <SelectField
            id="maker-text-case"
            label="Case"
            value={n.textTransform ?? "none"}
            disabled={dis}
            options={[
              { value: "none", label: "As typed" },
              { value: "uppercase", label: "UPPERCASE" },
              { value: "lowercase", label: "lowercase" },
            ]}
            onCommit={(v) => style({ textTransform: v })}
          />
        </Section>
      ) : null}
      {n.type === "layer" ? (
        <Section title="Media" testid="maker-inspector-media">
          <Segments
            id="maker-layer-fit"
            label="Fit"
            value={n.fit}
            disabled={dis}
            options={[
              { value: "cover", label: "Cover" },
              { value: "contain", label: "Contain" },
              { value: "fill", label: "Fill" },
            ]}
            onCommit={(v) => style({ fit: v })}
          />
          <Segments
            id="maker-layer-role"
            label="Role"
            value={n.role ?? "none"}
            disabled={dis}
            options={[
              { value: "none", label: "None" },
              { value: "background", label: "Background" },
              { value: "component", label: "Component" },
            ]}
            onCommit={(v) => style({ role: v === "none" ? null : v })}
          />
          <NumField id="maker-layer-radius" label="Radius" value={n.radius ?? 0} min={0} max={4096} disabled={dis} onCommit={(v) => style({ radius: v })} />
        </Section>
      ) : null}
      {n.type === "shape" ? (
        <Section title="Shape" testid="maker-inspector-shape">
          {n.shape !== "line" ? (
            <ColorField id="maker-shape-fill" label="Fill" value={n.fill} allowNone disabled={dis} onCommit={(v) => style({ fill: v })} />
          ) : null}
          <ColorField id="maker-shape-stroke" label="Stroke" value={n.stroke} allowNone disabled={dis} onCommit={(v) => style({ stroke: v })} />
          <NumField
            id="maker-shape-stroke-width"
            label="Stroke px"
            value={n.strokeWidth}
            min={0}
            max={200}
            disabled={dis}
            onCommit={(v) => style({ strokeWidth: v })}
          />
          {n.shape === "rect" ? (
            <NumField id="maker-shape-radius" label="Radius" value={n.radius} min={0} max={4096} disabled={dis} onCommit={(v) => style({ radius: v })} />
          ) : null}
        </Section>
      ) : null}
      {n.type === "swatch" ? (
        <Section title="Swatch" testid="maker-inspector-swatch">
          <ColorField
            id="maker-swatch-hex"
            label="Colour"
            value={n.hex}
            disabled={dis}
            onCommit={(v) =>
              v &&
              style({
                hex: v,
                label: n.label === n.hex || !n.label ? v : n.label,
              })
            }
          />
          <TextField id="maker-swatch-label" label="Label" value={n.label ?? ""} max={80} disabled={dis} onCommit={(v) => style({ label: v || null })} />
          <TextField
            id="maker-swatch-role"
            label="Role"
            value={n.swatchRole ?? ""}
            max={40}
            placeholder="primary, accent…"
            disabled={dis}
            onCommit={(v) => style({ swatchRole: v || null })}
          />
        </Section>
      ) : null}
      <Section title="Arrange" testid="maker-inspector-arrange">
        <div className="flex flex-wrap items-center gap-0.5">
          <IconButton
            testid="maker-arrange-front"
            label="Bring to front"
            disabled={dis}
            onClick={() => p.guarded("Arrange", () => reorderInFrame(doc, n.id, "front", LOCAL))}
          >
            <ArrowUpToLine className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            testid="maker-arrange-forward"
            label="Bring forward"
            disabled={dis}
            onClick={() => p.guarded("Arrange", () => reorderInFrame(doc, n.id, "forward", LOCAL))}
          >
            <ArrowUp className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            testid="maker-arrange-backward"
            label="Send backward"
            disabled={dis}
            onClick={() => p.guarded("Arrange", () => reorderInFrame(doc, n.id, "backward", LOCAL))}
          >
            <ArrowDown className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            testid="maker-arrange-back"
            label="Send to back"
            disabled={dis}
            onClick={() => p.guarded("Arrange", () => reorderInFrame(doc, n.id, "back", LOCAL))}
          >
            <ArrowDownToLine className="size-4" aria-hidden />
          </IconButton>
          <span className="mx-1 h-4 w-px bg-gray-900" aria-hidden />
          <IconButton testid="maker-node-duplicate" label="Duplicate layer" onClick={() => act("Duplicate", () => p.onSelect(duplicate(doc, [n.id], LOCAL)))}>
            <Copy className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            testid="maker-node-delete"
            label="Delete layer"
            disabled={dis}
            onClick={() =>
              act("Delete", () => {
                remove(doc, [n.id], LOCAL);
                p.onSelect([frame.id]);
              })
            }
          >
            <Trash2 className="size-4" aria-hidden />
          </IconButton>
        </div>
      </Section>
    </>
  );
}

// ---------- layers ----------

function LayersList({ doc, frame, kids, selectedIds, act, guarded, onSelect }: InspectorProps) {
  const rows = [...kids].reverse(); // front-most first, as in every design tool
  return (
    <Section title={`Layers · ${kids.length}`} testid="maker-layers">
      {rows.length ? (
        <ul aria-label={`Layers in ${frame.name}`} className="-mx-1 flex flex-col">
          {rows.map((k) => (
            <LayerRow key={k.id} n={k} selected={selectedIds.includes(k.id)} onSelect={(add) => onSelect(add ? toggle(selectedIds, k.id) : [k.id])}>
              <IconButton
                testid={`maker-layer-visible-${k.id}`}
                label={k.visible === false ? `Show ${layerLabel(k.name)}` : `Hide ${layerLabel(k.name)}`}
                pressed={k.visible === false}
                onClick={() => act("Visibility", () => setVisible(doc, [k.id], k.visible === false, LOCAL))}
              >
                {k.visible === false ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
              </IconButton>
              <IconButton
                testid={`maker-layer-lock-${k.id}`}
                label={k.locked ? `Unlock ${layerLabel(k.name)}` : `Lock ${layerLabel(k.name)}`}
                pressed={k.locked}
                onClick={() => guarded("Lock", () => setLocked(doc, [k.id], !k.locked, LOCAL))}
              >
                {k.locked ? <Lock className="size-3.5" aria-hidden /> : <LockOpen className="size-3.5" aria-hidden />}
              </IconButton>
            </LayerRow>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground" data-testid="maker-layers-empty">
          No layers yet. Drag an item from the library into the frame, or add text or a shape.
        </p>
      )}
    </Section>
  );
}

const toggle = (ids: string[], id: string) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

function LayerRow({ n, selected, onSelect, children }: { n: NativeNode; selected: boolean; onSelect: (add: boolean) => void; children: ReactNode }) {
  const label = n.type === "text" ? n.text.slice(0, 40) || layerLabel(n.name) : layerLabel(n.name);
  return (
    <li
      aria-current={selected ? "true" : undefined}
      data-testid={`maker-layer-row-${n.id}`}
      tabIndex={0}
      onClick={(e) => !(e.target as HTMLElement).closest("button") && onSelect(e.shiftKey || e.metaKey)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect(e.shiftKey);
        }
      }}
      className={
        "flex h-8 cursor-default items-center gap-2 rounded-[10px] pr-0.5 pl-2 text-[13px] transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] outline-none focus-visible:ring-1 focus-visible:ring-[rgb(var(--brand))] " +
        (selected ? "bg-gray-900 text-foreground" : "text-muted-foreground hover:bg-gray-900/60 hover:text-foreground") +
        (n.visible === false ? " opacity-50" : "")
      }
    >
      {n.type === "swatch" ? <span className="size-3.5 shrink-0 rounded-full" style={{ background: n.hex }} aria-hidden /> : <NodeIcon type={n.type} />}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="sr-only">{NODE_LABEL[n.type]}</span>
      {children}
    </li>
  );
}
