"use client";
import { ChevronDown, Ellipsis, Shapes } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/library/focus-trap";
import { Popover } from "@/library/Popover";
import { PanelHeader } from "@/maker-canvas/panel-slot";
import { Button as UIButton, EmptyState as UIEmptyState, Field, IconButton, Row, Tooltip } from "@/ui";

export const DROP_ZONE = "flex min-h-11 flex-wrap items-center justify-center gap-1 rounded-row border border-dashed border-gray-700 p-2 text-xs text-muted-foreground";
/** The bar under a panel: one main action, then the rest in an ActionMenu. */
export const FOOT = { inPlace: "sticky -bottom-4 -mx-4 -mb-4", className: "flex flex-wrap items-center gap-2 border-t border-white/10 bg-surface p-3" };

export function PanelShell({ testId, title, subtitle, collapsed, onCollapsedChange, children }: {
  testId: string; title: string; subtitle?: string; collapsed: boolean; onCollapsedChange: (v: boolean) => void; children: ReactNode;
}) {
  const header = useContext(PanelHeader), toggle = useRef<HTMLButtonElement>(null), ref = useRef<HTMLElement>(null), bodyId = useId();
  const [shown, setShown] = useState(false);
  useEffect(() => { const raf = requestAnimationFrame(() => setShown(true)); return () => cancelAnimationFrame(raf); }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !collapsed) { e.stopPropagation(); onCollapsedChange(true); toggle.current?.focus(); } };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, [collapsed, onCollapsedChange]);
  return (
    <section ref={ref} data-testid={testId} aria-label={title} data-hotkey-boundary="" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}
      className={cn("flex flex-col text-foreground transition-[opacity,translate] duration-over motion-reduce:transition-none", !header && "mx-2 my-2 overflow-clip rounded-card bg-surface", shown ? "translate-x-0 opacity-100" : "translate-x-2 opacity-0")}>
      {header ? createPortal(
        <IconButton ref={toggle} icon={ChevronDown} data-testid={`${testId}-toggle`} label={`${collapsed ? "Show" : "Hide"} ${title} tools`} aria-expanded={!collapsed} aria-controls={bodyId} onClick={() => onCollapsedChange(!collapsed)} className={cn(collapsed && "[&>svg]:-rotate-90")} />,
        header,
      ) : (
        <Row ref={toggle} data-panel-toggle data-testid={`${testId}-toggle`} aria-expanded={!collapsed} aria-controls={bodyId} onClick={() => onCollapsedChange(!collapsed)} className="px-4">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-white">{title}</span>
            {subtitle && <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>}
          </span>
          <ChevronDown aria-hidden className={cn("size-4 text-muted-foreground transition-transform duration-over", collapsed && "-rotate-90")} />
        </Row>
      )}
      <div id={bodyId} hidden={collapsed} className={header ? "px-3" : "px-4 pb-4"}>{children}</div>
    </section>
  );
}

/** `bare` drops the visible heading when the controls inside already say the same. */
export const Group = ({ label, children, aside, bare }: { label: string; children: ReactNode; aside?: ReactNode; bare?: boolean }) => (
  <div role="group" aria-label={label} className="border-t border-white/10 py-3 first:border-t-0">
    {!bare && <div className="mb-2 flex min-h-5 items-center justify-between"><h3 className="text-xs font-medium text-muted-foreground">{label}</h3>{aside}</div>}
    {children}
  </div>
);

export function TextField({ testId, label, value, onChange, placeholder, maxLength, multiline = false, onEnter }: {
  testId: string; label: string; value: string; onChange: (v: string) => void; placeholder?: string; maxLength: number; multiline?: boolean; onEnter?: () => void;
}) {
  const shared = { label, "data-testid": testId, value, maxLength, placeholder };
  return multiline
    ? <Field {...shared} as="textarea" rows={2} onChange={(e) => onChange(e.target.value)} className="resize-none" />
    : <Field {...shared} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && onEnter) { e.preventDefault(); onEnter(); } }} />;
}

export function NumberField({ testId, label, value, onChange, min, max, step, suffix }: {
  testId: string; label: string; value: number; onChange: (v: number) => void; min: number; max: number; step: number; suffix?: string;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex min-h-control-sm items-center justify-between gap-stack text-sm max-sm:min-h-11 pointer-coarse:min-h-11">
      <span className="text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center gap-2">
        <input id={id} type="range" data-testid={testId} min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="h-6 w-28 min-w-0 cursor-pointer accent-white max-sm:h-11 pointer-coarse:h-11" />
        <output htmlFor={id} className="w-12 text-right tabular-nums">{value}{suffix}</output>
      </span>
    </label>
  );
}

export function SelectField({ testId, label, value, options, onChange }: {
  testId: string; label: string; value: string; options: readonly { value: string; label: string }[]; onChange: (v: string) => void;
}) {
  return (
    <Field as="select" label={label} data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} className="truncate">
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Field>
  );
}

export const PillChoice = <T extends string>({ testId, label, value, options, onChange }: {
  testId: string; label: string; value: T; options: readonly { id: T; label: string; hint?: string; disabled?: boolean }[]; onChange: (v: T) => void;
}) => (
  <div role="radiogroup" aria-label={label} data-testid={testId} className="flex flex-wrap gap-1">
    {options.map((o) => {
      const pill = <UIButton role="radio" size="sm" variant={o.id === value ? "primary" : "secondary"} aria-checked={o.id === value} aria-description={o.hint} disabled={o.disabled} data-testid={`${testId}-${o.id}`} onClick={() => onChange(o.id)} className="max-sm:h-11 disabled:pointer-events-none">{o.label}</UIButton>;
      // A disabled button takes no pointer events, so its wrapper carries the hint that says why.
      return o.hint ? <Tooltip key={o.id} label={o.hint}>{o.disabled ? <span className="inline-flex">{pill}</span> : pill}</Tooltip> : <span key={o.id} className="inline-flex">{pill}</span>;
    })}
  </div>
);

export const Button = ({ testId, children, onClick, disabled, busy, variant = "primary", label, ref }: {
  testId: string; children: ReactNode; onClick: () => void; disabled?: boolean; busy?: boolean; variant?: "primary" | "ghost"; label?: string; ref?: Ref<HTMLButtonElement>;
}) => (
  <UIButton ref={ref} size="sm" variant={variant === "primary" ? "primary" : "secondary"} data-testid={testId} aria-label={label} busy={busy || undefined} disabled={disabled && !busy} onClick={onClick}>{children}</UIButton>
);

/** The panel's other actions behind one button. Rows stay mounted, and picking one closes the menu. */
export function ActionMenu({ testId, label, children }: { testId: string; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false), [room, setRoom] = useState<number>(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null);
  useFocusTrap(rows, open, trigger);
  // The inspector clips its overflow, so a menu taller than the space above its button scrolls instead.
  const show = () => {
    const el = trigger.current!, top = el.closest("[data-testid=maker-inspector]")?.getBoundingClientRect().top ?? 0;
    setRoom(Math.max(48, el.getBoundingClientRect().top - top - 24)); setOpen(true);
  };
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!open) return;
    rows.current?.querySelector<HTMLElement>("button:enabled, a[href]")?.focus({ preventScroll: true });
    // Panels stop pointer events before they reach the document, so listen on the way down.
    const onDown = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);
  return (
    <div ref={root} className="relative ml-auto flex">
      <IconButton ref={trigger} icon={Ellipsis} label={label} data-testid={testId} aria-haspopup="dialog" aria-expanded={open} onClick={() => (open ? close() : show())} />
      <Popover keepMounted open={open} trigger={trigger} onClose={close} label={label} className="top-auto bottom-full mt-0 mb-2 w-56 rounded-card border-0 bg-raised p-1 inner-rim">
        <div ref={rows} tabIndex={-1} style={{ maxHeight: room }} className="overflow-y-auto overscroll-contain outline-none" onClick={(e) => { if ((e.target as Element).closest("button:enabled, a[href]")) close(); }}>{children}</div>
      </Popover>
    </div>
  );
}

export const PickChip = ({ testId, title, role, onClick, pressed }: {
  testId: string; title: string; role: "background" | "component"; onClick: () => void; pressed: boolean;
}) => {
  const hint = `${title} (${role === "background" ? "Background" : "Component"})`;
  return (
    <Tooltip label={hint}>
      <UIButton size="sm" variant={pressed ? "primary" : "secondary"} aria-pressed={pressed} aria-label={hint} data-testid={testId} data-role={role} onClick={onClick} className="max-w-full shrink">
        {role === "component" && <Shapes aria-hidden className="size-4 shrink-0" />}<span className="truncate">{title}</span>
      </UIButton>
    </Tooltip>
  );
};

export const Notes = ({ testId, notes, tone = "muted" }: { testId: string; notes: readonly string[]; tone?: "muted" | "error" }) =>
  notes.length ? (
    <ul role={tone === "error" ? "alert" : "status"} data-testid={testId} className={cn("mt-2 space-y-1 text-xs", tone === "error" ? "text-destructive" : "text-muted-foreground")}>
      {notes.map((n, i) => <li key={i}>{n}</li>)}
    </ul>
  ) : null;

export const EmptyState = ({ testId, children }: { testId: string; children: ReactNode }) => (
  <div data-testid={testId}><UIEmptyState>{children}</UIEmptyState></div>
);
