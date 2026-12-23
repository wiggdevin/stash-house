"use client";
import { AGENT_MESSAGE_MAX, LOOP_BRIEF_MAX } from "@stash/schema";
import { ArrowUp, Square } from "lucide-react";
import { useId, useRef, useState, type FocusEventHandler, type TextareaHTMLAttributes, type ReactNode, type KeyboardEvent, type RefObject } from "react";
import { Button, IconButton } from "@/ui";
import { PromptLimit } from "../shared";
import { Attach, PictureStrip, type Pictures } from "./Pictures";

export const rowsOf = (text: string) => Math.min(6, Math.max(1, text.split("\n").length + Math.floor(text.length / 52)));
export const codePointLength = (text: string) => [...text].length;
export function promptLimitText(text: string, limit: number, count = codePointLength(text)): { count: number; over: boolean; near: boolean; text: string | null } {
  if (count > limit) { const extra = count - limit; return { count, over: true, near: false, text: `${extra.toLocaleString("en-US")} ${extra === 1 ? "character" : "characters"} over the ${limit.toLocaleString("en-US")}-character limit` }; }
  return count >= Math.floor(limit * 0.9) ? { count, over: false, near: true, text: `${count.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} characters` } : { count, over: false, near: false, text: null };
}
export interface ComposerProps {
  search?: {
    before: ReactNode; after: ReactNode; panel: ReactNode;
    field: TextareaHTMLAttributes<HTMLTextAreaElement>;
    onBlur: FocusEventHandler<HTMLFormElement>;
  };

  model?: ReactNode; pictures?: Pictures; value: string; setValue: (v: string) => void; busy: boolean; loop?: boolean; stopping?: boolean; sending?: boolean; blocked?: boolean; placeholder: string; inputRef: RefObject<HTMLTextAreaElement | null>; onSend: () => void; onStop: () => void; onEmptyBackspace: () => void; onRecall: () => void; reduced: boolean;
}
export function Composer({ search, model, pictures, value, setValue, busy, loop = false, stopping, sending = false, blocked = false, placeholder, inputRef, onSend, onStop, onEmptyBackspace, onRecall, reduced }: ComposerProps) {
  const id = useId(), limit = loop ? promptLimitText(value, LOOP_BRIEF_MAX, codePointLength(value.trim())) : promptLimitText(value, AGENT_MESSAGE_MAX);
  const composing = useRef(false);
  const submit = () => {
    if (composing.current) return;
    if (search || (!pictures?.blocked && !blocked && !limit.over)) onSend();
  };
  const [actionFocused, setActionFocused] = useState(false);
  const unavailable = busy ? !!stopping : blocked || pictures?.blocked || limit.over || (!value.trim() && !pictures?.ready.length);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (search) return search.field.onKeyDown?.(e);
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    else if (e.key === "Backspace" && !value) onEmptyBackspace();
    else if (e.key === "ArrowUp" && !value) { e.preventDefault(); onRecall(); }
  };
  return (
    <form onDragOver={e => { if (pictures && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={e => { if (pictures && e.dataTransfer.files.length) { e.preventDefault(); e.stopPropagation(); pictures.add(Array.from(e.dataTransfer.files)); } }}
      onPaste={e => { if (pictures && e.clipboardData.files.length) { e.preventDefault(); e.stopPropagation(); pictures.add(Array.from(e.clipboardData.files)); } }}
      role={search ? "search" : undefined} onBlur={search?.onBlur} aria-label={search ? "Search the library" : "Ask Stash House"} data-testid="agent-form" onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex min-w-0 flex-1 flex-col p-1">
      {pictures && <PictureStrip pictures={pictures} />}
      <div className="flex min-w-0 items-end gap-1">
        {search ? search.before : pictures && <Attach pictures={pictures} />}
        <label htmlFor={`${id}-input`} className="sr-only">{search ? "Search the library" : loop ? "Design brief" : "Message the agent"}</label>
        <textarea ref={inputRef} id={`${id}-input`} data-testid={search ? "nav-search" : "agent-composer"} data-pill-ring data-state={sending ? "sending" : busy ? "running" : "idle"}
          aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `${id}-limit` : undefined} rows={search ? 1 : rowsOf(value)} readOnly={loop && busy} value={value} placeholder={pictures?.entries.length ? "Add a message" : placeholder}
          {...search?.field}
          onCompositionStart={(e) => { composing.current = true; search?.field.onCompositionStart?.(e); }}
          onCompositionEnd={(e) => { composing.current = false; search?.field.onCompositionEnd?.(e); }}
          onChange={(e) => setValue(e.target.value)} onKeyDown={onKeyDown}
          className={search ? "h-11 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-3 text-base leading-5 whitespace-nowrap outline-none placeholder:text-gray-300" : "max-h-36 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-stack text-sm2 leading-5 text-white outline-none placeholder:text-muted-foreground max-sm:min-h-11 max-sm:py-3 pointer-coarse:min-h-11"} />
        {search ? search.after : model}
        {search ? null : loop && !busy ? <Button type="submit" data-testid="agent-send" disabled={unavailable}>Run</Button> : (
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
