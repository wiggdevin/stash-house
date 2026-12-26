"use client";
import { ImagePlus, X } from "lucide-react";
import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode, type Ref, type TextareaHTMLAttributes } from "react";
import { PreviewImg } from "@/lib/preview-img";
import { cn } from "@/lib/cn";
import { CONVERT_ACCEPT } from "@/library/convert-picture";
import { Button, focusRing, IconButton, SectionHeader } from "@/ui";
import { readLocalMedia, releasePreview } from "../_lib/client";
import { withArticle, type LocalMedia } from "../_lib/draft";

const fieldClass = cn("min-h-control w-full min-w-0 rounded-row border border-white/10 bg-field px-3 text-base text-white placeholder:text-muted-foreground max-sm:min-h-11 pointer-coarse:min-h-11", focusRing);
const ACCEPT = { image: `image/jpeg,image/png,image/webp,image/gif,image/avif,${CONVERT_ACCEPT}`, video: "video/mp4,video/webm,video/quicktime", any: `image/jpeg,image/png,image/webp,image/gif,image/avif,${CONVERT_ACCEPT},video/mp4,video/webm,video/quicktime` } as const;

export const TextInput = ({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) => <input {...rest} className={cn(fieldClass, className)} />;
export const TextArea = ({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...rest} className={cn(fieldClass, "resize-y py-2", className)} />;
export const Group = ({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) => (
  <section className="space-y-3 border-t border-border pt-5"><SectionHeader action={action}>{title}</SectionHeader>{children}</section>
);
export const RemoveButton = ({ label, ...props }: { label: string; onClick: () => void; ref?: Ref<HTMLButtonElement> }) => <IconButton {...props} label={label} icon={X} />;

export function MediaPicker({ value, onChange, accept, label, testId, compact = false }: { value: LocalMedia | null; onChange: (m: LocalMedia | null) => void; accept: "image" | "video" | "any"; label: string; testId: string; compact?: boolean }) {
  const input = useRef<HTMLInputElement>(null), seq = useRef(0);
  const [error, setError] = useState<string | null>(null), [reading, setReading] = useState(false);
  useEffect(() => () => { seq.current++; }, []);
  // Choosing and removing swap the focused control. Pass focus on unless the user has moved.
  const control = useRef<HTMLButtonElement>(null), filled = !!value, was = useRef(filled);
  useEffect(() => {
    if (was.current === filled) return;
    was.current = filled;
    if (document.activeElement === document.body) control.current?.focus({ preventScroll: true });
  }, [filled]);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    const mine = ++seq.current;
    setReading(true);
    try {
      const m = await readLocalMedia(file);
      if (mine !== seq.current) return releasePreview(m);
      if (accept !== "any" && m.kind !== accept) { releasePreview(m); throw new Error(`Pick ${withArticle[accept]} file.`); }
      setError(null); onChange(m);
    } catch (e) { if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not read that file."); }
    finally { if (mine === seq.current) setReading(false); }
  };
  const thumb = value ? (value.kind === "video" ? (value.poster?.previewUrl ?? null) : value.previewUrl) : null;
  return (
    <div className="space-y-1.5" data-reading={reading || undefined}>
      <input ref={input} type="file" tabIndex={-1} accept={ACCEPT[accept]} data-testid={testId} aria-label={label} className="sr-only" onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
      {value ? (
        <div className="flex items-center gap-3 rounded-row bg-raised p-2">
          {thumb ? <PreviewImg src={thumb} sizes={compact ? "40px" : "56px"} fallbackWidth={160} alt="" className={cn("rounded-media object-cover", compact ? "size-10" : "size-14")} /> : <div className={cn("rounded-media bg-gray-800", compact ? "size-10" : "size-14")} />}
          <div className="min-w-0 flex-1 text-xs">
            <p className="truncate text-white">{value.file.name}</p>
            <p className="text-muted-foreground">{value.kind}{value.width && value.height ? ` · ${value.width}×${value.height}` : ""}{value.durationS ? ` · ${value.durationS.toFixed(1)} s` : ""}</p>
          </div>
          <RemoveButton ref={control} onClick={() => { seq.current++; setReading(false); onChange(null); }} label={`Remove ${label}`} />
        </div>
      ) : (
        <Button ref={control} variant="secondary" icon={ImagePlus} busy={reading} onClick={() => input.current?.click()} className={cn("w-full rounded-row", !compact && "h-24")}>{reading ? "Reading the file…" : label}</Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
