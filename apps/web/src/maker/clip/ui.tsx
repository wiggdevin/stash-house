import { Download, Ellipsis, Loader2, X, type LucideIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type * as Y from "yjs";
import type { z } from "zod";
import { ScopedVideo } from "@/lib/auth/scoped-tags";
import { Button, Field, IconButton, Row, SectionHeader } from "@/ui";

export { focusRing } from "@/ui";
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

export const Segmented = <T extends string | number>({ label, value, options, onChange, testId }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void; testId: string }) => (
  <div role="radiogroup" aria-label={label} className="flex gap-1" data-testid={testId}>
    {options.map((o) => (
      <Button key={String(o.value)} size="sm" variant={o.value === value ? "primary" : "quiet"} role="radio" aria-checked={o.value === value} data-testid={`${testId}-${o.value}`} onClick={() => onChange(o.value)}>{o.label}</Button>
    ))}
  </div>
);

export function NumberField({ label, value, step = 0.1, min, max, unit, onCommit, testId }: { label: string; value: number; step?: number; min?: number; max?: number; unit?: string; onCommit: (v: number) => void; testId: string }) {
  const shown = Math.round(value * 100) / 100;
  return (
    <div className="min-w-0 flex-1">
      <Field
        key={value} label={unit ? `${label} (${unit})` : label} aria-label={label} type="number" inputMode="decimal"
        defaultValue={shown} step={step} min={min} max={max} data-testid={testId} className="w-full tabular-nums sm:text-sm"
        onBlur={(e) => {
          const text = e.currentTarget.value.trim(), v = Number(text);
          if (text === "" || e.currentTarget.validity.badInput || !Number.isFinite(v)) e.currentTarget.value = String(shown);
          else if (v !== shown) onCommit(v);
        }}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      />
    </div>
  );
}

export const Section = ({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) => (
  <section className="flex flex-col gap-stack border-t border-white/10 px-4 py-4" aria-label={title}>
    <SectionHeader action={action}>{title}</SectionHeader>
    {children}
  </section>
);

export interface MenuAction { label: string; icon: LucideIcon; testId: string; onSelect: () => void; disabled?: boolean; keepOpen?: boolean }

/** One menu for the actions that do not need their own button. `keepOpen` suits actions people repeat. */
export function ActionMenu({ label, testId, actions }: { label: string; testId: string; actions: readonly MenuAction[] }) {
  const [open, setOpen] = useState(false), trigger = useRef<HTMLButtonElement>(null), content = useRef<HTMLDivElement>(null), pressedOutside = useRef(false);
  useEffect(() => {
    if (!open) return;
    pressedOutside.current = false;
    // Panels stop pointerdown before it reaches the document, so catch an outside press on the way down.
    const press = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!trigger.current?.contains(at) && !content.current?.contains(at)) { pressedOutside.current = true; setOpen(false); }
    };
    window.addEventListener("pointerdown", press, true);
    return () => window.removeEventListener("pointerdown", press, true);
  }, [open]);
  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild><IconButton ref={trigger} label={label} icon={Ellipsis} data-testid={testId} /></DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          ref={content} align="end" sideOffset={8} collisionPadding={8} data-hotkey-boundary=""
          onPointerDown={(e) => e.stopPropagation()}
          // Undo and redo still reach the editor. Delete, Space and Escape belong to the menu.
          onKeyDown={(e) => { if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z")) e.stopPropagation(); }}
          // An outside press keeps its own focus. Escape and choosing an action return to the button.
          onCloseAutoFocus={(e) => { if (pressedOutside.current) e.preventDefault(); }}
          className="inner-rim z-50 w-56 rounded-card bg-raised p-2 shadow-lg outline-none"
        >
          {actions.map(({ label: name, icon: Icon, testId: id, onSelect, disabled, keepOpen }) => (
            <DropdownMenu.Item key={id} asChild disabled={disabled} onSelect={(e) => { if (keepOpen) e.preventDefault(); onSelect(); }}>
              <Row data-testid={id} className="data-highlighted:bg-white/10"><Icon className="size-4 shrink-0" aria-hidden />{name}</Row>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export const RenderProgress = ({ status, pct, progressId, cancelId, onCancel }: { status?: string; pct: number; progressId: string; cancelId: string; onCancel: () => void }) => (
  <>
    <div role="progressbar" aria-label="Render progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} data-testid={progressId} className="relative flex h-control min-w-0 flex-1 items-center overflow-hidden rounded-control bg-gray-800 px-4 text-sm font-medium max-sm:h-11 pointer-coarse:h-11">
      <span className="absolute inset-y-0 left-0 bg-white transition-[width] duration-300 ease-out" style={{ width: `${Math.max(4, pct)}%` }} />
      <span className="relative flex items-center gap-2 text-paper mix-blend-difference"><Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />{status === "queued" ? "Starting render" : `Rendering ${pct}%`}</span>
    </div>
    <IconButton label="Cancel render" icon={X} size="md" data-testid={cancelId} onClick={onCancel} />
  </>
);

export const OutputMedia = ({ prefix, out, label, loop, staleText, downloadLabel = "Download", extra }: { prefix: string; out: { url: string; width: number | null; height: number | null; bytes: number }; label: string; loop?: boolean; staleText?: string; downloadLabel?: string; extra?: ReactNode }) => (
  <div className="flex flex-col gap-2" data-testid={`${prefix}-output`}>
    <ScopedVideo src={out.url} controls loop={loop} playsInline preload="metadata" className="max-h-48 w-full rounded-row bg-black" aria-label={label} data-testid={`${prefix}-output-video`} />
    <div className="flex items-center gap-1 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1 tabular-nums">{out.width}×{out.height} · {mb(out.bytes)}{staleText && <span className="ml-1.5 text-white" data-testid={`${prefix}-output-stale`}>{staleText}</span>}</span>
      {extra}
      <IconButton href={out.url} download label={downloadLabel} icon={Download} data-testid={`${prefix}-output-download`} />
    </div>
  </div>
);
