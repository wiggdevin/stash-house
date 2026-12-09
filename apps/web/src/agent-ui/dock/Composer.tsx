"use client";
/**
 * The composer pill's content (owner: Agent-B; dock.md §3 S1–S3, §6): a 1–6 line textarea and a round Send that
 * becomes Stop while a run goes on. In Make mode (the canvas prompt bar merged in, finding 1) the same pill is the
 * `prompt-bar` form: the textarea is `prompt-input` and the buttons are Generate and, with remixable nodes selected,
 * Remix N. Enter sends, Shift+Enter adds a line, ↑ in an empty field recalls the last message, Backspace in an empty
 * field drops the last stub.
 */
import { ArrowUp, Loader2, Shuffle, Square } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useId, type KeyboardEvent, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { EO, REDUCED } from "./motion";

export interface MakeConfig {
  value: string;
  setValue: (v: string) => void;
  canRemix: boolean;
  remixCount: number;
  /** An estimate or start is in flight, and for which mode. */
  busyMode: "generate" | "remix" | null;
  onGenerate: () => void;
  onRemix: () => void;
}

export const rowsOf = (text: string) => Math.min(6, Math.max(1, text.split("\n").length + Math.floor(text.length / 52)));

const round =
  "grid size-9 shrink-0 place-items-center rounded-full transition-colors duration-over focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] active:scale-[.97] max-sm:size-11";

export function Composer({
  mode,
  value,
  setValue,
  busy,
  placeholder,
  inputRef,
  onSend,
  onStop,
  onEmptyBackspace,
  onRecall,
  make,
  reduced,
}: {
  mode: "ask" | "make";
  value: string;
  setValue: (v: string) => void;
  busy: boolean;
  placeholder: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onSend: () => void;
  onStop: () => void;
  onEmptyBackspace: () => void;
  onRecall: () => void;
  make?: MakeConfig;
  reduced: boolean;
}) {
  const id = useId();
  const making = mode === "make" && !!make;
  const text = making ? make.value : value;
  const set = making ? make.setValue : setValue;
  const submit = () => (making ? (make.canRemix ? make.onRemix() : make.onGenerate()) : onSend());
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    } else if (e.key === "Backspace" && !text) {
      onEmptyBackspace();
    } else if (e.key === "ArrowUp" && !text && !making) {
      e.preventDefault();
      onRecall();
    }
  };
  const swap = reduced ? REDUCED : { duration: 0.14, ease: EO };
  return (
    <form
      aria-label={making ? "Generate on canvas" : "Ask Stash House"}
      data-testid={making ? "prompt-bar" : "agent-form"}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex min-w-0 flex-1 items-end gap-2 py-[7px] pr-[7px]"
    >
      <label htmlFor={`${id}-input`} className="sr-only">
        {making ? "Describe an image" : "Message the agent"}
      </label>
      <textarea
        ref={inputRef}
        id={`${id}-input`}
        data-testid={making ? "prompt-input" : "agent-composer"}
        aria-label={making ? (make.canRemix ? "Describe the image, or how to remix the selection" : "Describe an image to generate") : undefined}
        rows={rowsOf(text)}
        value={text}
        maxLength={4000}
        placeholder={making ? (make.canRemix ? "Describe a remix of the selection…" : "Describe an image…") : placeholder}
        onChange={(e) => set(e.target.value)}
        onKeyDown={onKeyDown}
        className="max-h-36 min-h-[42px] min-w-0 flex-1 resize-none bg-transparent py-[11px] max-sm:min-h-11 max-sm:py-3 text-sm leading-5 text-white outline-none placeholder:text-gray-400"
      />
      {/* Scale-corrected while the pill shell tweens its width, so Send and Stop stay round (§12 item 10). */}
      <motion.div layout={reduced ? false : "position"} className="flex shrink-0 items-end gap-2">
      {making ? (
        <>
          {make.canRemix ? (
            <button
              type="button"
              data-testid="remix-button"
              aria-label={`Remix ${make.remixCount} selected ${make.remixCount === 1 ? "image" : "images"}`}
              title="Remix the selected images with this prompt"
              disabled={!!make.busyMode || !make.value.trim()}
              onClick={make.onRemix}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-white px-3.5 text-sm font-medium text-black hover:bg-gray-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] disabled:bg-gray-800 disabled:text-gray-400 max-sm:h-11"
            >
              {make.busyMode === "remix" ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> : <Shuffle className="size-4" aria-hidden />}
              <span className="max-sm:sr-only">Remix</span>
              {make.remixCount > 1 ? <span className="tabular-nums">{make.remixCount}</span> : null}
            </button>
          ) : null}
          <button
            type="button"
            data-testid="prompt-generate"
            aria-label="Generate image"
            title="Generate a new image from this prompt"
            disabled={!!make.busyMode || !make.value.trim()}
            onClick={make.onGenerate}
            className={cn(
              "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] disabled:bg-gray-800 disabled:text-gray-400 max-sm:h-11",
              make.canRemix ? "bg-gray-800 text-white hover:bg-gray-700" : "bg-white text-black hover:bg-gray-200",
            )}
          >
            {make.busyMode === "generate" ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> : null}
            Generate
          </button>
        </>
      ) : busy ? (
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
          disabled={!value.trim()}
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
