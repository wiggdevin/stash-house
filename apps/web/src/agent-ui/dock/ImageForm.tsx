"use client";
/**
 * The dock's explicit image form (brief 2026-12-08, decision 1): opened only by the tray's image button, with its own
 * field and its own Generate (and, with remixable nodes selected, Remix N). Free text in the chat composer never
 * becomes an image prompt. Enter runs the form's main action (Remix when there is a selection, else Generate); both
 * still go through the cost confirm.
 */
import { Loader2, Shuffle } from "lucide-react";
import { useId, type KeyboardEvent } from "react";
import { cn } from "@/lib/cn";
import { GenOptionsControls } from "../GenOptionsControls";
import { storeChoice, useGenOptions, useStoredChoice, type GenChoice } from "../genOptions";
import { rowsOf } from "./Composer";

export interface MakeConfig {
  value: string;
  setValue: (v: string) => void;
  canRemix: boolean;
  remixCount: number;
  /** An estimate or start is in flight, and for which mode. */
  busyMode: "generate" | "remix" | null;
  onGenerate: () => void;
  onRemix: () => void;
  /** A deliberate close of the form (toggle, Esc, dock closed): drops an estimate not yet approved. */
  onClose?: () => void;
  /** The model or level changed in the form (an open cost confirm prices the new choice). */
  onChoice?: (c: GenChoice) => void;
}

const action =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] disabled:bg-gray-800 disabled:text-gray-400 max-sm:h-11";

export function ImageForm({ make, autoFocus }: { make: MakeConfig; autoFocus?: boolean }) {
  const id = useId();
  const empty = !make.value.trim();
  // G1: the model and level for the next Generate or Remix (remembered; the cost confirm can still change them).
  const options = useGenOptions();
  const mode = make.canRemix ? "remix" : "generate";
  const choice = useStoredChoice(options, mode);
  const submit = () => {
    if (make.busyMode || empty) return;
    if (make.canRemix) make.onRemix();
    else make.onGenerate();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  return (
    <form
      aria-label="Generate on canvas"
      data-testid="prompt-bar"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex min-w-0 flex-col gap-1 rounded-2xl bg-gray-800/60 py-1 pr-1 pl-3"
    >
      <div className="flex min-w-0 items-end gap-1.5">
      <label htmlFor={`${id}-image`} className="sr-only">
        Describe an image
      </label>
      <textarea
        id={`${id}-image`}
        data-testid="prompt-input"
        aria-label={make.canRemix ? "Describe the image, or how to remix the selection" : "Describe an image to generate"}
        rows={Math.min(3, rowsOf(make.value))}
        value={make.value}
        maxLength={4000}
        autoFocus={autoFocus}
        placeholder={make.canRemix ? "Image prompt: a remix of the selection…" : "Image prompt…"}
        onChange={(e) => make.setValue(e.target.value)}
        onKeyDown={onKeyDown}
        className="max-h-20 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-xs leading-5 text-white outline-none placeholder:text-gray-400 max-sm:min-h-11 max-sm:py-3"
      />
      {make.canRemix ? (
        <button
          type="button"
          data-testid="remix-button"
          aria-label={`Remix ${make.remixCount} selected ${make.remixCount === 1 ? "image" : "images"}`}
          title="Remix the selected images with this prompt"
          disabled={!!make.busyMode || empty}
          onClick={make.onRemix}
          className={cn(action, "bg-white text-black hover:bg-gray-200")}
        >
          {make.busyMode === "remix" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : <Shuffle className="size-3.5" aria-hidden />}
          <span className="max-sm:sr-only">Remix</span>
          {make.remixCount > 1 ? <span className="tabular-nums">{make.remixCount}</span> : null}
        </button>
      ) : null}
      <button
        type="button"
        data-testid="prompt-generate"
        aria-label="Generate image"
        title="Generate a new image from this prompt"
        disabled={!!make.busyMode || empty}
        onClick={make.onGenerate}
        className={cn(action, make.canRemix ? "bg-gray-700 text-white hover:bg-gray-600" : "bg-white text-black hover:bg-gray-200")}
      >
        {make.busyMode === "generate" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : null}
        Generate
      </button>
      </div>
      {options && choice ? (
        <GenOptionsControls options={options} mode={mode} value={choice} disabled={!!make.busyMode} onChange={(c) => {
            storeChoice(c);
            make.onChoice?.(c);
          }}
          className="pr-2 pb-1"
        />
      ) : null}
    </form>
  );
}
