"use client";
/**
 * Panel primitives for the brand-kit and ad panels, in the DESIGN.md "Maker layer patterns" values: surface #151515,
 * r16-r20, rows 28-34px, 16/22px text; pill tabs 24px p4x14 13/16px 500 (active off-white 85%, dark text);
 * pick chips 32px p8x14 pill 14/20px 500; swatches about 29x29 r16. Panel 180ms out, rows 100ms standard.
 * Every control takes a test id and has an accessible name.
 */
import { ChevronDown, Loader2 } from "lucide-react";
import { createPortal } from "react-dom";
import { tabClass } from "@/tray/style";
import { PanelHeader } from "@/maker-canvas/panel-slot";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

const OUT = "ease-[cubic-bezier(.25,.25,0,1)]";
const STD = "ease-[cubic-bezier(.4,0,.2,1)]";
/** Rows that hold a control grow to the 44 px touch target on phones and coarse pointers (DESIGN.md). */
const COARSE_ROW = "max-sm:h-11 pointer-coarse:h-11";

export function PanelShell({
  testId,
  title,
  subtitle,
  collapsed,
  onCollapsedChange,
  children,
}: {
  testId: string;
  title: string;
  subtitle?: string;
  collapsed: boolean;
  onCollapsedChange: (v: boolean) => void;
  children: ReactNode;
}) {
  const header = useContext(PanelHeader);
  const toggle = useRef<HTMLButtonElement>(null);
  const ref = useRef<HTMLElement>(null);
  const bodyId = useId();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Escape inside the panel collapses it (focus stays on the header button); Escape elsewhere is not ours.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || collapsed) return;
      e.stopPropagation();
      onCollapsedChange(true);
      toggle.current?.focus();
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, [collapsed, onCollapsedChange]);
  return (
    <section
      ref={ref}
      data-testid={testId}
      aria-label={title}
      data-hotkey-boundary=""
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      className={cn(
        // A section of the canvas inspector (MakerPanelHost puts it in the inspector's panel slot), not a floating panel.
        "flex flex-col text-white",
        !header && "mx-2 my-2 overflow-clip rounded-[16px] bg-gray-950",
        "transition-[opacity,translate] duration-over motion-reduce:transition-none",
        OUT,
        shown ? "translate-x-0 opacity-100" : "translate-x-2 opacity-0",
      )}
    >
      {header ? createPortal(
        <button
          type="button"
          ref={toggle}
          data-testid={`${testId}-toggle`}
          aria-label={`${collapsed ? "Show" : "Hide"} ${title} tools`}
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onClick={() => onCollapsedChange(!collapsed)}
          className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-colors duration-150 hover:bg-white/[.06] hover:text-white focus-visible:ring-2 focus-visible:ring-gray-400 max-sm:size-11"
        >
          <ChevronDown aria-hidden className={cn("size-4 transition-transform duration-150", collapsed && "-rotate-90")} />
        </button>, header
      ) : <button
        type="button"
        ref={toggle}
        data-panel-toggle
        data-testid={`${testId}-toggle`}
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        onClick={() => onCollapsedChange(!collapsed)}
        className={cn("flex h-12 shrink-0 items-center gap-2 px-4 text-left transition-colors duration-100 hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40", STD)}
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[16px] leading-[22px] font-medium">{title}</span>
          {subtitle ? <span className="block truncate text-[13px] leading-[16px] text-[#a3a3a3]">{subtitle}</span> : null}
        </span>
        <ChevronDown aria-hidden className={cn("size-4 text-[#a3a3a3] transition-transform duration-over", OUT, collapsed && "-rotate-90")} />
      </button>}
      <div id={bodyId} hidden={collapsed} className={header ? "px-3" : "px-4 pb-4"}>
        {children}
      </div>
    </section>
  );
}

export function Group({ label, children, aside }: { label: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="border-t border-white/[.06] py-3 first:border-t-0">
      <div className="mb-2 flex min-h-5 items-center justify-between">
        <h3 className="text-xs font-medium text-white">{label}</h3>
        {aside}
      </div>
      {children}
    </div>
  );
}

export function TextField({
  testId,
  label,
  value,
  onChange,
  placeholder,
  maxLength,
  multiline = false,
  onEnter,
}: {
  testId: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  maxLength: number;
  multiline?: boolean;
  onEnter?: () => void;
}) {
  const id = useId();
  const cls =
    "w-full rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2.5 text-sm text-white placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-gray-400 transition-colors duration-100 focus:border-[#737373] focus:outline-none";
  return (
    <label htmlFor={id} className="mb-2 block last:mb-0">
      <span className="mb-1 block text-[13px] leading-4 text-[#a3a3a3]">{label}</span>
      {multiline ? (
        <textarea id={id} data-testid={testId} rows={2} value={value} maxLength={maxLength} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className={cn(cls, "resize-none py-1.5")} />
      ) : (
        <input
          id={id}
          data-testid={testId}
          value={value}
          maxLength={maxLength}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && onEnter) {
              e.preventDefault();
              onEnter();
            }
          }}
          className={cn(cls, "h-8", COARSE_ROW)}
        />
      )}
    </label>
  );
}

export function NumberField({
  testId,
  label,
  value,
  onChange,
  min,
  max,
  step,
  suffix,
}: {
  testId: string;
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step: number;
  suffix?: string;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex h-[34px] items-center justify-between gap-3">
      <span className="text-[14px] leading-5 text-[#d4d4d4]">{label}</span>
      <span className="flex items-center gap-2">
        <input
          id={id}
          type="range"
          data-testid={testId}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="h-1 w-28 cursor-pointer accent-[#fdfdfd]"
        />
        <output htmlFor={id} className="w-12 text-right text-[13px] tabular-nums text-[#a3a3a3]">
          {value}
          {suffix}
        </output>
      </span>
    </label>
  );
}

export function SelectField({
  testId,
  label,
  value,
  options,
  onChange,
}: {
  testId: string;
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (v: string) => void;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className={cn("flex h-[34px] items-center justify-between gap-3", COARSE_ROW)}>
      <span className="w-16 shrink-0 text-xs text-muted-foreground">{label}</span>
      <select
        id={id}
        data-testid={testId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 min-w-0 focus-visible:ring-2 focus-visible:ring-gray-400 flex-1 truncate rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none max-sm:h-11 pointer-coarse:h-11"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Pill tabs used as a single choice (radio group). */
export function PillChoice<T extends string>({
  testId,
  label,
  value,
  options,
  onChange,
}: {
  testId: string;
  label: string;
  value: T;
  options: readonly { id: T; label: string; hint?: string; disabled?: boolean }[];
  onChange: (v: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} data-testid={testId} className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={o.disabled}
            title={o.hint}
            data-testid={`${testId}-${o.id}`}
            onClick={() => onChange(o.id)}
            className={cn(
              tabClass(on),
              "justify-center max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11 disabled:cursor-not-allowed disabled:opacity-40",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Button({
  testId,
  children,
  onClick,
  disabled,
  busy,
  variant = "primary",
  label,
}: {
  testId: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  variant?: "primary" | "ghost";
  label?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      onClick={onClick}
      className={cn(
        "inline-flex h-[34px] items-center justify-center gap-1.5 rounded-full px-4 max-sm:h-11 pointer-coarse:h-11 text-[14px] leading-5 font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed disabled:opacity-40",
        STD,
        variant === "primary" ? "bg-[#fdfdfd] text-[#0e0e0e] hover:bg-[#e5e5e5]" : "border border-[#2f2f2f] text-[#d4d4d4] hover:bg-white/[.06]",
      )}
    >
      {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : null}
      {children}
    </button>
  );
}

/** A pick as a chip (32px in panels): Background = off-white fill, Component = transparent with #2f2f2f stroke. */
export function PickChip({ testId, title, role, onClick, pressed }: { testId: string; title: string; role: "background" | "component"; onClick?: () => void; pressed?: boolean }) {
  const Tag = onClick ? "button" : "span";
  return (
    <Tag
      {...(onClick ? { type: "button" as const, onClick, "aria-pressed": pressed } : {})}
      data-testid={testId}
      data-role={role}
      title={`${title} (${role === "background" ? "Background" : "Component"})`}
      className={cn(
        "inline-flex h-8 max-sm:h-11 max-w-full items-center gap-1.5 rounded-full px-3.5 text-[14px] leading-5 font-medium transition-colors duration-over",
        OUT,
        role === "background" ? "bg-[#fdfdfd] text-[#0e0e0e]" : "border border-[#2f2f2f] text-[#d4d4d4]",
        onClick && "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40",
        pressed === false && "opacity-45",
      )}
    >
      <span className="truncate">{title}</span>
    </Tag>
  );
}

export function Notes({ testId, notes, tone = "muted" }: { testId: string; notes: readonly string[]; tone?: "muted" | "error" }) {
  if (!notes.length) return null;
  return (
    <ul role={tone === "error" ? "alert" : "status"} data-testid={testId} className={cn("mt-2 space-y-1 text-[13px] leading-[18px]", tone === "error" ? "text-[#fca5a5]" : "text-[#a3a3a3]")}>
      {notes.map((n, i) => (
        <li key={i}>{n}</li>
      ))}
    </ul>
  );
}

export function EmptyState({ testId, title, children }: { testId: string; title: string; children: ReactNode }) {
  return (
    <div data-testid={testId} className="rounded-[16px] border border-dashed border-[#2f2f2f] p-4 text-center">
      <p className="text-[16px] leading-[22px] font-medium">{title}</p>
      <p className="mt-1 text-[14px] leading-5 text-[#a3a3a3]">{children}</p>
    </div>
  );
}
