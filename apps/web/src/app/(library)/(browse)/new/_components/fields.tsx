"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/** Form primitives for /new, on the Savee tokens: gray-900 fields, rounded-lg, muted labels, white pills. */
import { ImagePlus, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/cn";
import { readLocalMedia, releasePreview } from "../_lib/client";
import type { LocalMedia } from "../_lib/draft";

export const fieldClass =
  "w-full rounded-lg border border-input bg-gray-900 px-3 text-sm text-white placeholder:text-muted-foreground transition-colors duration-over focus:border-gray-600 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export const pillClass =
  "inline-flex h-9 items-center gap-1.5 rounded-full bg-gray-900 px-3.5 text-sm text-gray-300 transition-colors duration-over hover:bg-gray-800 hover:text-white disabled:opacity-40";

export function Field({ label, hint, children, className }: { label: string; hint?: string; children: (id: string) => ReactNode; className?: string }) {
  const id = useId();
  return (
    <div className={cn("space-y-1.5", className)}>
      <label htmlFor={id} className="block text-xs font-medium text-muted-foreground">
        {label}
        {hint ? <span className="ml-1.5 font-normal text-gray-500">{hint}</span> : null}
      </label>
      {children(id)}
    </div>
  );
}

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={cn(fieldClass, "h-10", className)} />;
}

export function TextArea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...rest} className={cn(fieldClass, "min-h-24 resize-y py-2.5 leading-relaxed", className)} />;
}

export function Group({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="space-y-3 border-t border-border pt-5">
      <div className="flex items-center justify-between">
        <h2 className="text-sm2 font-medium text-white">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function RemoveButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors duration-over hover:bg-gray-800 hover:text-white">
      <X aria-hidden className="size-4" />
    </button>
  );
}

/** Pick an image or video. Reads size, duration and a poster frame in the browser; uploads happen on save. */
export function MediaPicker({
  value,
  onChange,
  accept,
  label,
  testId,
  compact = false,
}: {
  value: LocalMedia | null;
  onChange: (m: LocalMedia | null) => void;
  accept: "image" | "video" | "any";
  label: string;
  testId: string;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const types =
    accept === "image"
      ? "image/jpeg,image/png,image/webp,image/gif,image/avif"
      : accept === "video"
        ? "video/mp4,video/webm,video/quicktime"
        : "image/jpeg,image/png,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime";
  // Newest pick wins: a slow read (a stalled poster grab waits up to 10 s) never replaces a later pick or a remove.
  const seq = useRef(0);
  // Unmounted (the kind switched): a read still in flight belongs to a picker that is gone, so it is dropped too.
  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );
  const pick = async (file: File | undefined) => {
    if (!file) return;
    const mine = ++seq.current;
    try {
      const m = await readLocalMedia(file);
      if (mine !== seq.current) {
        releasePreview(m);
        return;
      }
      if (accept !== "any" && m.kind !== accept) {
        releasePreview(m);
        throw new Error(`Pick a ${accept} file.`);
      }
      setError(null);
      onChange(m);
    } catch (e) {
      if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not read that file.");
    }
  };
  const thumb = value ? (value.kind === "video" ? (value.poster?.previewUrl ?? null) : value.previewUrl) : null;
  return (
    <div className="space-y-1.5">
      <input
        ref={input}
        type="file"
        accept={types}
        data-testid={testId}
        aria-label={label}
        className="sr-only"
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {value ? (
        <div className="flex items-center gap-3 rounded-lg bg-gray-900 p-2">
          {thumb ? (
            <ScopedImg src={thumb} alt="" className={cn("rounded-md object-cover", compact ? "size-10" : "size-14")} />
          ) : (
            <div className={cn("rounded-md bg-gray-800", compact ? "size-10" : "size-14")} />
          )}
          <div className="min-w-0 flex-1 text-xs">
            <p className="truncate text-white">{value.file.name}</p>
            <p className="text-muted-foreground">
              {value.kind}
              {value.width && value.height ? ` · ${value.width}×${value.height}` : ""}
              {value.durationS ? ` · ${value.durationS.toFixed(1)} s` : ""}
            </p>
          </div>
          <RemoveButton
            onClick={() => {
              seq.current++;
              onChange(null);
            }}
            label={`Remove ${label}`}
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => input.current?.click()}
          className={cn(
            "flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-gray-700 text-sm text-muted-foreground transition-colors duration-over hover:border-gray-500 hover:text-white",
            compact ? "h-10" : "h-24",
          )}
        >
          <ImagePlus aria-hidden className="size-4" />
          {label}
        </button>
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
