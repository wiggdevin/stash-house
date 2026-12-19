import { Download, Loader2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject } from "react";
import type * as Y from "yjs";
import type { z } from "zod";
import { ScopedAnchor, ScopedVideo } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";

export const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/70";
export const mb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
export const isTypingTarget = (t: EventTarget | null) => t instanceof HTMLElement && !!t.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
export const JSON_HEADERS = { "content-type": "application/json" } as const;

export function useDocTick(doc: Y.Doc): number {
  const [tick, setTick] = useState(0);
  useEffect(() => { const bump = () => setTick((n) => n + 1); doc.on("update", bump); return () => doc.off("update", bump); }, [doc]);
  return tick;
}

export function useResizeWidth(ref: RefObject<HTMLElement | null>, initial = 0): number {
  const [w, setW] = useState(initial);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setW(Math.round(e!.contentRect.width)));
    ro.observe(el); return () => ro.disconnect();
  }, [ref]);
  return w;
}

export function useViewport(): { w: number; h: number } {
  const read = () => (typeof window === "undefined" ? { w: 1440, h: 900 } : { w: window.innerWidth, h: window.innerHeight });
  const [vp, setVp] = useState(read);
  useEffect(() => { const on = () => setVp(read()); window.addEventListener("resize", on); return () => window.removeEventListener("resize", on); }, []);
  return vp;
}

export async function fetchJsonSchema<T, E extends Error>(url: string, schema: z.ZodType<T>, mkError: (status: number, msg: string, body: Record<string, unknown>) => E, msg501: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try { res = await fetch(url, { cache: "no-store", ...init }); }
  catch { throw mkError(0, "Stash House is not reachable. Check that the app is running.", {}); }
  const body: unknown = await res.json().catch(() => null), o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (!res.ok) throw mkError(res.status, typeof o.error === "string" && o.error ? o.error : res.status === 501 ? msg501 : `Request failed (HTTP ${res.status}).`, o);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw mkError(res.status, "The server answered in an unexpected shape.", o);
  return parsed.data;
}

export const IconButton = ({ label, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: ReactNode }) => (
  <button type="button" aria-label={label} title={label} {...rest} className={cn("grid size-8 shrink-0 place-items-center rounded-full max-sm:size-11 pointer-coarse:size-11 text-gray-300 transition-colors duration-150 hover:bg-white/10 hover:text-white disabled:pointer-events-none disabled:opacity-35", focusRing, className)}>{children}</button>
);

export const Segmented = <T extends string | number>({ label, value, options, onChange, testId }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void; testId: string }) => (
  <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1" data-testid={testId}>
    {options.map((o) => <button key={String(o.value)} type="button" role="radio" aria-checked={o.value === value} data-testid={`${testId}-${o.value}`} onClick={() => onChange(o.value)} className={cn("h-6 rounded-full px-3.5 text-xs font-medium transition-colors duration-150 max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11", o.value === value ? "bg-white/85 text-[#0e0e0e]" : "text-gray-300 hover:bg-white/10", focusRing)}>{o.label}</button>)}
  </div>
);

export function NumberField({ label, value, step = 0.1, min, max, unit, onCommit, testId }: { label: string; value: number; step?: number; min?: number; max?: number; unit?: string; onCommit: (v: number) => void; testId: string }) {
  const shown = Math.round(value * 100) / 100;
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-gray-400">
      <span>{label}</span>
      <span className="flex h-8 items-center gap-1 rounded-[10px] bg-white/[0.06] px-2.5 focus-within:ring-1 focus-within:ring-white/40 max-sm:h-11 pointer-coarse:h-11">
        <input key={value} type="number" inputMode="decimal" defaultValue={shown} step={step} min={min} max={max} aria-label={label} data-testid={testId} className="h-full w-full min-w-0 bg-transparent text-sm text-white tabular-nums outline-none" onBlur={(e) => { const text = e.currentTarget.value.trim(), v = Number(text); if (text === "" || e.currentTarget.validity.badInput || !Number.isFinite(v)) e.currentTarget.value = String(shown); else if (v !== shown) onCommit(v); }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
        {unit && <span className="text-gray-500">{unit}</span>}
      </span>
    </label>
  );
}

export const Section = ({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) => (
  <section className="flex flex-col gap-2.5 border-t border-white/[0.06] px-4 py-3.5" aria-label={title}>
    <div className="flex h-6 items-center justify-between"><h3 className="text-xs font-medium text-white">{title}</h3>{action}</div>{children}
  </section>
);

export const RenderProgress = ({ status, pct, progressId, cancelId, onCancel }: { status?: string; pct: number; progressId: string; cancelId: string; onCancel: () => void }) => (
  <>
    <div role="progressbar" aria-label="Render progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} data-testid={progressId} className="relative flex h-8 max-sm:h-11 flex-1 items-center overflow-hidden rounded-full bg-white/10 px-3.5 text-sm font-medium text-white">
      <span className="absolute inset-y-0 left-0 bg-[#fdfdfd] transition-[width] duration-300 ease-out" style={{ width: `${Math.max(4, pct)}%` }} />
      <span className="relative flex items-center gap-1.5 mix-blend-difference"><Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />{status === "queued" ? "Starting render" : `Rendering ${pct}%`}</span>
    </div>
    <IconButton label="Cancel render" data-testid={cancelId} onClick={onCancel}><X className="size-4" aria-hidden /></IconButton>
  </>
);

export const OutputMedia = ({ prefix, out, label, loop, staleText, staleClass, downloadLabel = "Download", extra }: { prefix: string; out: { url: string; width: number | null; height: number | null; bytes: number }; label: string; loop?: boolean; staleText?: string; staleClass?: string; downloadLabel?: string; extra?: ReactNode }) => (
  <div className="flex flex-col gap-2" data-testid={`${prefix}-output`}>
    <ScopedVideo src={out.url} controls loop={loop} playsInline preload="metadata" className="max-h-48 w-full rounded-[10px] bg-black" aria-label={label} data-testid={`${prefix}-output-video`} />
    <div className="flex items-center justify-between text-xs text-gray-400">
      <span className="tabular-nums">{out.width}×{out.height} · {mb(out.bytes)}{staleText && <span className={cn("ml-1.5", staleClass)} data-testid={`${prefix}-output-stale`}>{staleText}</span>}</span>
      {extra}
      <ScopedAnchor href={out.url} download className={cn("flex items-center gap-1 rounded-full px-2 py-1 text-gray-200 hover:bg-white/10 max-sm:min-h-11", focusRing)} data-testid={`${prefix}-output-download`}><Download className="size-3.5" aria-hidden /> {downloadLabel}</ScopedAnchor>
    </div>
  </div>
);
