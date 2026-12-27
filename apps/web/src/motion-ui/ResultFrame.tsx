import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { MotionStudioEdit } from "@stash/schema";
import { pathTo, pick, SANDBOX, type Preview } from "./preview";

interface Box { id: string; x: number; y: number; width: number; height: number }

// Work in pane pixels so the tag can use the space beside a fitted frame.
function PartTag({ box, width, name }: { box: Box; width: number; name: string }) {
  const tag = useRef<HTMLSpanElement>(null);
  const place = useEffectEvent(() => {
    const el = tag.current;
    if (!el) return;
    const frame = el.parentElement!.getBoundingClientRect();
    const pane = el.closest("figure")!.getBoundingClientRect();
    const { width: w, height: h } = el.getBoundingClientRect();
    const scale = frame.width / width;
    const x = frame.left + box.x * scale, y = frame.top + box.y * scale;
    const right = x + box.width * scale, bottom = y + box.height * scale;
    const left = Math.max(pane.left + 2, Math.min(x, pane.right - w - 2));
    const top = Math.max(pane.top + 2, Math.min(y, pane.bottom - h - 2));
    const candidates: [number, number][] = [
      [left, y - h - 4], [left, bottom + 4], [right + 4, top], [x - w - 4, top],
    ];
    const spot = candidates.find(([a, b]) => a >= pane.left + 2 && a + w <= pane.right - 2 &&
      b >= pane.top + 2 && b + h <= pane.bottom - 2);
    // A full-pane part may leave no free space. Keep the panel name in that case.
    el.style.visibility = spot ? "visible" : "hidden";
    if (spot) {
      el.style.left = `${spot[0] - frame.left}px`;
      el.style.top = `${spot[1] - frame.top}px`;
    }
  });
  useLayoutEffect(() => { place(); }, [box, width, name]);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = tag.current!;
    const observer = new ResizeObserver(() => place());
    observer.observe(el);
    observer.observe(el.parentElement!);
    observer.observe(el.closest("figure")!);
    return () => observer.disconnect();
  }, []);
  return <span ref={tag} aria-hidden data-part-tag={box.id}
    className="pointer-events-none absolute w-max max-w-24 truncate rounded-row bg-white px-2 py-0.5 text-xs font-medium text-black ring-1 ring-black">
    {name}
  </span>;
}

/** Keeps a frame of the piece's own size as wide as its parent. */
export function useScaled(frame: RefObject<HTMLIFrameElement | null>, width: number, resized?: () => void) {
  const after = useEffectEvent(() => resized?.());
  useLayoutEffect(() => {
    const el = frame.current!;
    const resize = () => {
      el.style.transform = `scale(${el.parentElement!.getBoundingClientRect().width / width})`;
      after();
    };
    resize();
    const watch = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(resize);
    watch?.observe(el.parentElement!);
    return () => watch?.disconnect();
  }, [width]);
}

interface Gesture {
  ticket: number; pointer: number; x: number; y: number; dx: number; dy: number;
  touch: boolean; shift: boolean; released: boolean; dragging: boolean; hit?: string | null;
}

interface Props {
  preview: Preview;
  time: number;
  selection: string[];
  select(ids: string[]): void;
  pause(): void;
  capture(active: boolean): void;
  move?: (edit: MotionStudioEdit) => Promise<boolean>;
  inactive?: boolean;
  pending?: boolean;
  /** Kept running, out of sight, while the piece is being tried. */
  hidden?: boolean;
  ready(value: boolean): void;
  settled(t: number): void;
  fail(message: string): void;
}

function target(preview: Preview, leaf: string, selected: string[], deeper: boolean) {
  const path = pathTo(preview, leaf);
  const index = path.findLastIndex(id => selected.includes(id));
  if (index >= 0) return path[index + Number(deeper)] ?? leaf;
  // Prefer an editable part over an enclosing scene or layout wrapper.
  return path.find(id => {
    const info = preview.markup.parts.get(id);
    return info?.text || info?.el.slot || info?.el.group || info?.el.tag === "button";
  }) ?? leaf;
}

export function ResultFrame({ preview, time, selection, select, pause, capture, move, inactive, pending, hidden, ready, settled, fail }: Props) {
  const { spec } = preview;
  const frame = useRef<HTMLIFrameElement>(null);
  const channel = useRef("");
  const seq = useRef(0);
  const ticket = useRef(0);
  const gesture = useRef<Gesture | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const [drag, setDrag] = useState<string[]>();
  const held = useRef(new Map<string, { x: number; y: number }>());
  const last = useRef(0);
  function send(message: object) {
    frame.current?.contentWindow?.postMessage({ ...message, channel: channel.current }, "*");
  }

  useScaled(frame, spec.width, () => send({ type: "hover", point: null }));

  useLayoutEffect(() => {
    if (loaded) send({ type: "seek", t: time, seq: ++seq.current });
  }, [time, loaded]);
  useEffect(() => {
    if (loaded) send({ type: "watch", ids: selection });
  }, [selection, loaded]);

  function restore() {
    gesture.current = null;
    capture(false);
    setDrag(undefined);
    const prior = [...held.current.entries()].at(-1);
    if (prior) send({ type: "offset", ids: prior[0].split(","), ...prior[1] });
    else send({ type: "offset", ids: [], x: 0, y: 0 });
    send({ type: "watch", ids: selection });
  }
  const escape = useEffectEvent((e: KeyboardEvent) => {
    if (gesture.current && e.key === "Escape") { e.preventDefault(); restore(); }
  });
  useEffect(() => {
    const key = (e: KeyboardEvent) => escape(e);
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  function update(g: Gesture) {
    if (g.hit === undefined) return;
    if (g.released) { gesture.current = null; capture(false); }
    if (g.dragging) {
      if (!g.hit || !move) return;
      const part = target(preview, g.hit, selection, false);
      if (g.touch && !selection.includes(part)) return;
      const ids = selection.includes(part) ? selection : pick(selection, part, g.shift);
      const top = ids.filter(id => !pathTo(preview, id).slice(0, -1).some(p => ids.includes(p)));
      const scale = spec.width / frame.current!.parentElement!.getBoundingClientRect().width;
      const by = { x: g.dx * scale, y: g.dy * scale };
      const key = top.join(",");
      const before = held.current.get(key);
      const x = by.x + (before?.x ?? 0), y = by.y + (before?.y ?? 0);
      if (![x, y].every(n => Number.isFinite(n) && Math.abs(n) <= 16384)) { restore(); return; }
      send({ type: "watch", ids });
      send({ type: "offset", ids: top, x, y });
      setDrag(ids);
      if (!g.released) return;
      if (Math.hypot(g.dx, g.dy) < 3) { restore(); return; }
      select(ids);
      held.current.set(key, { x, y });
      const order = ++last.current;
      void move({ op: "offset", parts: ids, by }).then(ok => {
        if (!ok && last.current === order && frame.current) { held.current.clear(); restore(); }
      });
    } else if (g.released) {
      if (g.hit) select(pick(selection, target(preview, g.hit, selection, !g.shift), g.shift));
      else if (!g.shift) select([]);
    }
  }

  const receive = useEffectEvent((event: MessageEvent) => {
    const m = event.data;
    if (inactive || !channel.current || !event.source || event.source !== frame.current?.contentWindow ||
        !m || m.channel !== channel.current) return;
    const valid = (id: unknown) => id === null || (typeof id === "string" && preview.parents.has(id));
    if (m.type === "ready") {
      setLoaded(true);
      ready(true);
    } else if (m.type === "error" && typeof m.message === "string") {
      fail(m.message.slice(0, 500));
    } else if (m.type === "settled" && m.seq === seq.current) {
      settled(time);
    } else if (m.type === "bounds" && m.seq === seq.current && valid(m.hover) &&
      Array.isArray(m.boxes) && m.boxes.length <= preview.parents.size &&
      m.boxes.every((b: Box) => b && typeof b.id === "string" && valid(b.id) &&
        [b.x, b.y, b.width, b.height].every(n => Number.isFinite(n) && Math.abs(n) < 1e7) &&
        b.width >= 0 && b.height >= 0)) {
      setBoxes(m.boxes);
      setHover(m.hover && target(preview, m.hover, selection, true));
    } else if (m.type === "hit" && valid(m.id)) {
      const g = gesture.current;
      if (g && g.ticket === m.ticket && g.hit === undefined) { g.hit = m.id; update(g); }
    }
  });
  useLayoutEffect(() => {
    const listener = (e: MessageEvent) => receive(e);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  function point(e: PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - rect.left) * spec.width / rect.width, y: (e.clientY - rect.top) * spec.height / rect.height };
  }
  function pointer(e: PointerEvent<HTMLDivElement>, released: boolean) {
    const g = gesture.current;
    if (!g) { send({ type: "hover", point: point(e) }); return; }
    if (g.released || g.pointer !== e.pointerId) return;
    g.dx = e.clientX - g.x; g.dy = e.clientY - g.y;
    g.dragging ||= Math.hypot(g.dx, g.dy) >= 3;
    g.released = released;
    update(g);
  }

  return <>
    <div className={`absolute inset-0 touch-pan-y overflow-hidden ${move ? "cursor-crosshair" : "cursor-default"} ${pending ? "opacity-0" : ""} ${inactive ? "pointer-events-none" : ""} ${hidden ? "invisible" : ""}`}
      aria-hidden={inactive} data-testid={inactive ? undefined : "motion-surface"}
      onPointerDown={e => {
        if (e.button !== 0 || e.isPrimary === false) return;
        pause();
        capture(true);
        e.currentTarget.setPointerCapture?.(e.pointerId);
        gesture.current = { touch: e.pointerType === "touch", pointer: e.pointerId, ticket: ++ticket.current, x: e.clientX, y: e.clientY, dx: 0, dy: 0,
          dragging: false, released: false, shift: e.shiftKey };
        send({ type: "hit", point: point(e), ticket: ticket.current });
      }}
      onPointerMove={e => pointer(e, false)} onPointerUp={e => pointer(e, true)}
      onPointerCancel={restore}
      onPointerLeave={() => send({ type: "hover", point: null })}>
      <iframe ref={frame} aria-label={inactive ? undefined : "Running component"} sandbox={SANDBOX} tabIndex={-1}
        width={spec.width} height={spec.height} srcDoc={preview.html}
        className="pointer-events-none absolute left-0 top-0 max-w-none origin-top-left border-0 scheme-light"
        onLoad={() => {
          channel.current = crypto.getRandomValues(new Uint32Array(4)).join("-");
          if (gesture.current) capture(false);
          gesture.current = null;
          held.current.clear();
          setLoaded(false); ready(false); setBoxes([]); setDrag(undefined);
          send({ type: "init" });
        }} />
      {boxes.map(b => {
        const selected = (drag ?? selection).includes(b.id);
        if (!selected && (drag || b.id !== hover)) return null;
        return <div key={b.id} aria-hidden data-outline={b.id}
          className={`absolute ${selected && move ? "touch-none cursor-move" : "pointer-events-none"} ring-1 ring-paper outline-1 outline-offset-1 outline-pressed ${selected ? "" : "outline-dashed"}`}
          style={{ left: `${100 * b.x / spec.width}%`, top: `${100 * b.y / spec.height}%`,
            width: `${100 * b.width / spec.width}%`, height: `${100 * b.height / spec.height}%` }} />;
      })}
    </div>
    {!pending && boxes.filter(b => (drag ?? selection).includes(b.id)).map(b =>
      <PartTag key={b.id} box={b} width={spec.width} name={preview.names.get(b.id)!} />)}
  </>;
}
