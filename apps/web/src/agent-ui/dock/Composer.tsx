"use client";
import { AGENT_MESSAGE_MAX, LOOP_BRIEF_MAX } from "@stash/schema";
import { ArrowUp, Square } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useId, type KeyboardEvent, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { PromptLimit } from "../shared";
import { Attach, PictureStrip, type Pictures } from "./Pictures";
import { EO, REDUCED } from "./motion";

export const rowsOf = (text: string) => Math.min(6, Math.max(1, text.split("\n").length + Math.floor(text.length / 52)));
export const codePointLength = (text: string) => [...text].length;
export function promptLimitText(text: string, limit: number, count = codePointLength(text)): { count: number; over: boolean; near: boolean; text: string | null } {
  if (count > limit) { const extra = count - limit; return { count, over: true, near: false, text: `${extra.toLocaleString("en-US")} ${extra === 1 ? "character" : "characters"} over the ${limit.toLocaleString("en-US")}-character limit` }; }
  return count >= Math.floor(limit * 0.9) ? { count, over: false, near: true, text: `${count.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} characters` } : { count, over: false, near: false, text: null };
}
const round = "grid size-9 shrink-0 place-items-center rounded-full transition-colors duration-over focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] active:scale-[.97] max-sm:size-11 pointer-coarse:size-11";

export function Composer({ pictures, value, setValue, busy, loop = false, stopping, sending = false, blocked = false, placeholder, inputRef, onSend, onStop, onEmptyBackspace, onRecall, reduced }: {
  pictures?: Pictures; value: string; setValue: (v: string) => void; busy: boolean; loop?: boolean; stopping?: boolean; sending?: boolean; blocked?: boolean; placeholder: string; inputRef: RefObject<HTMLTextAreaElement | null>; onSend: () => void; onStop: () => void; onEmptyBackspace: () => void; onRecall: () => void; reduced: boolean;
}) {
  const id = useId(), limit = loop ? promptLimitText(value, LOOP_BRIEF_MAX, codePointLength(value.trim())) : promptLimitText(value, AGENT_MESSAGE_MAX);
  const submit = () => { if (!pictures?.blocked && !blocked && !limit.over) onSend(); }, swap = reduced ? REDUCED : { duration: 0.14, ease: EO };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
    else if (e.key === "Backspace" && !value) onEmptyBackspace();
    else if (e.key === "ArrowUp" && !value) { e.preventDefault(); onRecall(); }
  };
  return (
    <form onDragOver={e => { if (pictures && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={e => { if (pictures && e.dataTransfer.files.length) { e.preventDefault(); e.stopPropagation(); pictures.add(Array.from(e.dataTransfer.files)); } }}
      onPaste={e => { if (pictures && e.clipboardData.files.length) { e.preventDefault(); e.stopPropagation(); pictures.add(Array.from(e.clipboardData.files)); } }}
      aria-label="Ask Stash House" data-testid="agent-form" onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex min-w-0 flex-1 flex-col py-[7px] pr-[7px]">
      {pictures && <PictureStrip pictures={pictures} />}
      <div className="flex min-w-0 items-end gap-2">
        <label htmlFor={`${id}-input`} className="sr-only">{loop ? "Design brief" : "Message the agent"}</label>
        <textarea ref={inputRef} id={`${id}-input`} data-testid="agent-composer" data-pill-ring data-state={sending ? "sending" : busy ? "running" : "idle"}
          aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `${id}-limit` : undefined} rows={rowsOf(value)} readOnly={loop && busy} value={value} placeholder={pictures?.entries.length ? "Add a message" : placeholder}
          onChange={(e) => setValue(e.target.value)} onKeyDown={onKeyDown}
          className="max-h-36 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent py-[11px] text-sm leading-5 text-white outline-none placeholder:text-gray-400 max-sm:min-h-11 max-sm:py-3 pointer-coarse:min-h-11" />
        <motion.div layout={reduced ? false : "position"} className="flex shrink-0 items-end gap-2">
          {pictures && <Attach pictures={pictures} />}
          {busy ? (
            <button type="button" data-testid="agent-stop" aria-label="Stop" title="Stop (⌘.)" disabled={stopping} onClick={onStop} className={cn(round, "bg-white text-black hover:bg-gray-200 disabled:opacity-50")}>
              <AnimatePresence initial={false}><motion.span key="stop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={swap} className="grid place-items-center"><Square className="size-3 fill-current" aria-hidden /></motion.span></AnimatePresence>
            </button>
          ) : (
            <button type="submit" data-testid="agent-send" aria-label={loop ? "Run" : "Send"} title={loop ? "Run (Enter)" : "Send (Enter)"} disabled={blocked || pictures?.blocked || limit.over || (!value.trim() && !pictures?.ready.length)} className={cn(round, "bg-white text-black hover:bg-gray-200 disabled:cursor-not-allowed disabled:bg-gray-800 disabled:text-gray-400 disabled:opacity-60", loop && "w-auto px-4")}>
              <motion.span key="send" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={swap} className="grid place-items-center">{loop ? <span className="text-xs font-medium">Run</span> : <ArrowUp className="size-4" aria-hidden />}</motion.span>
            </button>
          )}
        </motion.div>
      </div>
      <PromptLimit limit={limit} id={`${id}-limit`} testId="agent-composer-limit" className="pr-2 pb-1" />
    </form>
  );
}
