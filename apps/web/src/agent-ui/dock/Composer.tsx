"use client";
/**
 * The composer pill's content (owner: Agent-B; dock.md §3 S1–S3, §6): a 1–6 line textarea and a round Send that
 * becomes Stop while a run goes on. Every message goes to the agent (brief 2026-12-08, decision 1): there is no Make
 * mode; images have their own form (ImageForm.tsx), opened from the tray. Enter sends, Shift+Enter adds a line, ↑ in an
 * empty field recalls the last message, Backspace in an empty field drops the last stub.
 */
import { ArrowUp, Square } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useId, type KeyboardEvent, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { EO, REDUCED } from "./motion";

export const rowsOf = (text: string) => Math.min(6, Math.max(1, text.split("\n").length + Math.floor(text.length / 52)));

const round =
  "grid size-9 shrink-0 place-items-center rounded-full transition-colors duration-over focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] active:scale-[.97] max-sm:size-11";

export function Composer({
  value,
  setValue,
  busy,
  blocked = false,
  placeholder,
  inputRef,
  onSend,
  onStop,
  onEmptyBackspace,
  onRecall,
  reduced,
}: {
  value: string;
  setValue: (v: string) => void;
  busy: boolean;
  /** A chat is loading, opening or failed to load: Enter and Send do nothing and the text stays (fix batch 1). */
  blocked?: boolean;
  placeholder: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onSend: () => void;
  onStop: () => void;
  onEmptyBackspace: () => void;
  onRecall: () => void;
  reduced: boolean;
}) {
  const id = useId();
  const text = value;
  const set = setValue;
  const submit = () => {
    if (!blocked) onSend();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    } else if (e.key === "Backspace" && !text) {
      onEmptyBackspace();
    } else if (e.key === "ArrowUp" && !text) {
      e.preventDefault();
      onRecall();
    }
  };
  const swap = reduced ? REDUCED : { duration: 0.14, ease: EO };
  return (
    <form
      aria-label="Ask Stash House"
      data-testid="agent-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex min-w-0 flex-1 items-end gap-2 py-[7px] pr-[7px]"
    >
      <label htmlFor={`${id}-input`} className="sr-only">
        Message the agent
      </label>
      <textarea
        ref={inputRef}
        id={`${id}-input`}
        data-testid="agent-composer"
        rows={rowsOf(text)}
        value={text}
        maxLength={4000}
        placeholder={placeholder}
        onChange={(e) => set(e.target.value)}
        onKeyDown={onKeyDown}
        className="max-h-36 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent py-[11px] max-sm:min-h-11 max-sm:py-3 text-sm leading-5 text-white outline-none placeholder:text-gray-400"
      />
      {/* Scale-corrected while the pill shell tweens its width, so Send and Stop stay round (§12 item 10). */}
      <motion.div layout={reduced ? false : "position"} className="flex shrink-0 items-end gap-2">
      {busy ? (
        <button type="button" data-testid="agent-stop" aria-label="Stop" title="Stop (⌘.)" onClick={onStop} className={cn(round, "bg-white text-black hover:bg-gray-200")}>
          <AnimatePresence initial={false}>
            <motion.span key="stop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={swap} className="grid place-items-center">
              <Square className="size-3 fill-current" aria-hidden />
            </motion.span>
          </AnimatePresence>
        </button>
      ) : (
        <button
          type="submit"
          data-testid="agent-send"
          aria-label="Send"
          title="Send (Enter)"
          disabled={blocked || !value.trim()}
          className={cn(round, "bg-white text-black hover:bg-gray-200 disabled:bg-gray-800 disabled:text-gray-400")}
        >
          <motion.span key="send" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={swap} className="grid place-items-center">
            <ArrowUp className="size-4" aria-hidden />
          </motion.span>
        </button>
      )}
      </motion.div>
    </form>
  );
}
