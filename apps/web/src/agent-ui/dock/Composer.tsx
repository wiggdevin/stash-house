"use client";
import { AGENT_MESSAGE_MAX, LOOP_BRIEF_MAX } from "@stash/schema";
import { ArrowUp, Paperclip, Plus, Square, type LucideIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useId, useRef, useState, type FocusEventHandler, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/cn";
import { Button, IconButton } from "@/ui";
import { PromptLimit } from "../shared";
import { Attach, PictureStrip, type Pictures } from "./Pictures";
import { CONVERT_ACCEPT } from "@/library/convert-picture";

export const rowsOf = (text: string) => Math.min(6, Math.max(1, text.split("\n").length + Math.floor(text.length / 52)));
export const codePointLength = (text: string) => [...text].length;
export function promptLimitText(text: string, limit: number, count = codePointLength(text)): { count: number; over: boolean; near: boolean; text: string | null } {
  if (count > limit) { const extra = count - limit; return { count, over: true, near: false, text: `${extra.toLocaleString("en-US")} ${extra === 1 ? "character" : "characters"} over the ${limit.toLocaleString("en-US")}-character limit` }; }
  return count >= Math.floor(limit * 0.9) ? { count, over: false, near: true, text: `${count.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} characters` } : { count, over: false, near: false, text: null };
}

export interface ComposerTool {
  id: string;
  testId: string;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
  expanded?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface ComposerProps {
  search?: {
    before: ReactNode; after: ReactNode; panel: ReactNode;
    field: TextareaHTMLAttributes<HTMLTextAreaElement>;
    onBlur: FocusEventHandler<HTMLFormElement>;
  };

  model?: ReactNode; pictures?: Pictures; tools?: readonly ComposerTool[]; canSendEmpty?: boolean; value: string; setValue: (v: string) => void; busy: boolean; loop?: boolean; stopping?: boolean; sending?: boolean; blocked?: boolean; placeholder: string; inputRef: RefObject<HTMLTextAreaElement | null>; onSend: () => void; onStop: () => void; onEmptyBackspace: () => void; onRecall: () => void; reduced: boolean;
}

function ComposerAccordion({ open, setOpen, pictures, tools, reduced }: { open: boolean; setOpen: (v: boolean | ((cur: boolean) => boolean)) => void; pictures?: Pictures; tools: readonly ComposerTool[]; reduced: boolean }) {
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const scrub = useRef<{ id: number; sx: number; sy: number; active: boolean; idx: number | null } | null>(null);
  const justScrubbed = useRef(false);

  const items: ComposerTool[] = [
    ...(pictures ? [{
      id: "attach",
      testId: "agent-attach",
      label: "Attach pictures",
      shortLabel: "Attach",
      icon: Paperclip,
      disabled: pictures.entries.length >= 4,
      onSelect: () => fileRef.current?.click(),
    }] : []),
    ...tools,
  ];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const hitItem = (clientX: number, clientY: number): number | null => {
    for (let i = 0; i < items.length; i++) {
      const el = itemRefs.current[i];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (clientX >= r.left - 4 && clientX <= r.right + 4 && clientY >= r.top - 16 && clientY <= r.bottom + 16) return i;
    }
    return null;
  };

  const onPlusDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    scrub.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, active: false, idx: null };
  };
  const onPlusMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const s = scrub.current;
    if (!s || s.id !== e.pointerId) return;
    if (!s.active) {
      if (Math.hypot(e.clientX - s.sx, e.clientY - s.sy) < 6) return;
      s.active = true;
      setOpen(true);
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    }
    const idx = hitItem(e.clientX, e.clientY);
    s.idx = idx;
    setScrubIndex(idx);
  };
  const onPlusUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const s = scrub.current;
    if (!s || s.id !== e.pointerId) return;
    scrub.current = null;
    if (s.active) {
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
      justScrubbed.current = true;
      window.setTimeout(() => { justScrubbed.current = false; }, 0);
      const picked = s.idx !== null ? items[s.idx] : null;
      setScrubIndex(null);
      setOpen(false);
      if (picked && !picked.disabled) picked.onSelect();
    }
  };

  return (
    <div ref={wrapRef} className={cn("flex items-center gap-0.5", open ? "min-w-0 flex-1" : "shrink-0")} data-testid="agent-tools-accordion">
      {pictures && (
        <input
          data-testid="agent-attachment-file"
          aria-label="Choose pictures"
          className="hidden"
          hidden
          type="file"
          accept={`image/*,${CONVERT_ACCEPT}`}
          multiple
          ref={fileRef}
          onChange={(e) => { pictures.add(Array.from(e.target.files ?? [])); e.target.value = ""; }}
        />
      )}
      <IconButton
        icon={Plus}
        type="button"
        size="lg"
        data-testid="agent-tools-toggle"
        label={open ? "Close tools" : "Add or switch mode (click or drag right)"}
        aria-expanded={open}
        onPointerDown={onPlusDown}
        onPointerMove={onPlusMove}
        onPointerUp={onPlusUp}
        onPointerCancel={onPlusUp}
        onClick={() => { if (!justScrubbed.current) setOpen((v) => !v); }}
        className={cn("[&>svg]:transition-transform [&>svg]:duration-over", open && "bg-gray-800 text-white [&>svg]:rotate-45")}
      />
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="accordion"
            role="group"
            aria-label="Composer actions"
            initial={reduced ? { opacity: 1 } : { width: 0, opacity: 0 }}
            animate={{ width: "auto", opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { width: 0, opacity: 0 }}
            transition={reduced ? { duration: 0 } : { duration: 0.2, ease: [0.3, 0, 0, 1] }}
            className="flex items-center gap-1 overflow-hidden pr-1"
          >
            {items.map((item, idx) => (
              <Button
                key={item.id}
                ref={(el) => { itemRefs.current[idx] = el; }}
                type="button"
                size="sm"
                variant={scrubIndex === idx ? "primary" : "secondary"}
                icon={item.icon}
                disabled={item.disabled}
                aria-label={item.label}
                aria-expanded={item.expanded}
                data-testid={item.testId}
                onClick={() => { setOpen(false); item.onSelect(); }}
                className="whitespace-nowrap"
              >
                {item.shortLabel}
              </Button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function Composer({ search, model, pictures, tools, canSendEmpty = false, value, setValue, busy, loop = false, stopping, sending = false, blocked = false, placeholder, inputRef, onSend, onStop, onEmptyBackspace, onRecall, reduced }: ComposerProps) {
  const id = useId(), limit = loop ? promptLimitText(value, LOOP_BRIEF_MAX, codePointLength(value.trim())) : promptLimitText(value, AGENT_MESSAGE_MAX);
  const composing = useRef(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const submit = () => {
    if (composing.current) return;
    if (search || (!pictures?.blocked && !blocked && !limit.over)) onSend();
  };
  const [actionFocused, setActionFocused] = useState(false);
  const unavailable = busy ? !!stopping : blocked || pictures?.blocked || limit.over || (!value.trim() && !pictures?.ready.length && !canSendEmpty);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (search) return search.field.onKeyDown?.(e);
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    else if (e.key === "Backspace" && !value) onEmptyBackspace();
    else if (e.key === "ArrowUp" && !value) { e.preventDefault(); onRecall(); }
  };
  const hasTools = !search && !!tools && tools.length > 0;
  return (
    <form onDragOver={e => { if (pictures && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={e => { if (pictures && e.dataTransfer.files.length) { e.preventDefault(); e.stopPropagation(); pictures.add(Array.from(e.dataTransfer.files)); } }}
      onPaste={e => { if (pictures && e.clipboardData.files.length) { e.preventDefault(); e.stopPropagation(); pictures.add(Array.from(e.clipboardData.files)); } }}
      role={search ? "search" : undefined} onBlur={search?.onBlur} aria-label={search ? "Search the library" : "Ask Stash House"} data-testid="agent-form" onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex min-w-0 flex-1 flex-col p-1">
      {pictures && <PictureStrip pictures={pictures} />}
      <div className="flex min-w-0 items-end gap-1">
        {search ? search.before : hasTools ? <ComposerAccordion open={toolsOpen} setOpen={setToolsOpen} pictures={pictures} tools={tools!} reduced={reduced} /> : pictures && <Attach pictures={pictures} />}
        <label htmlFor={`${id}-input`} className="sr-only">{search ? "Search the library" : loop ? "Design brief" : "Message the agent"}</label>
        <textarea ref={inputRef} id={`${id}-input`} data-testid={search ? "nav-search" : "agent-composer"} data-pill-ring data-state={sending ? "sending" : busy ? "running" : "idle"}
          aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `${id}-limit` : undefined} rows={search ? 1 : rowsOf(value)} readOnly={loop && busy} value={value} placeholder={pictures?.entries.length ? "Add a message" : placeholder}
          {...search?.field}
          onCompositionStart={(e) => { composing.current = true; search?.field.onCompositionStart?.(e); }}
          onCompositionEnd={(e) => { composing.current = false; search?.field.onCompositionEnd?.(e); }}
          onChange={(e) => setValue(e.target.value)} onKeyDown={onKeyDown}
          className={cn(
            search ? "h-11 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-3 text-base leading-5 whitespace-nowrap outline-none placeholder:text-gray-300" : "max-h-36 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-stack text-sm2 leading-5 text-white outline-none placeholder:text-muted-foreground placeholder-shown:truncate max-sm:min-h-11 max-sm:py-3 pointer-coarse:min-h-11",
            hasTools && toolsOpen && "hidden",
          )} />
        {search ? search.after : !(hasTools && toolsOpen) && model}
        {search ? null : hasTools && toolsOpen ? null : loop && !busy ? <Button type="submit" data-testid="agent-send" disabled={unavailable}>Run</Button> : (
          // Native disabled would blur Stop when the reply ends with an empty draft.
          <IconButton data-composer-action size="lg" variant="primary" icon={busy ? Square : ArrowUp} type={busy ? "button" : "submit"}
            data-testid={busy ? "agent-stop" : "agent-send"} label={busy ? "Stop" : "Send"} shortcut={busy ? "Meta+." : "Enter"}
            className={reduced ? undefined : "ui-dock-action"}
            onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
            disabled={unavailable && !actionFocused} aria-disabled={unavailable || undefined}
            onClick={unavailable ? e => e.preventDefault() : busy ? onStop : undefined} />
        )}
      </div>
      {search ? search.panel : <PromptLimit limit={limit} id={`${id}-limit`} testId="agent-composer-limit" className="pr-2 pb-1" />}
    </form>
  );
}
