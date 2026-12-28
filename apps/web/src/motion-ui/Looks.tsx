"use client";

import { ImagePlus, X } from "lucide-react";
import { useRef } from "react";
import { Button, IconButton } from "@/ui";

export const LOOKS_MAX = 4;
export const PICTURES = "image/png,image/jpeg,image/webp,image/gif,image/avif";
/** Still pictures the maker takes the look from. The motion comes from the video. */
export function Looks({ pictures, add, remove, disabled }: {
  pictures: { id: string; name: string; url: string }[]; add: (files: File[]) => void; remove: (id: string) => void; disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <div className="flex flex-wrap items-center gap-2">
    {pictures.map(p => <span key={p.id} className="relative size-16 shrink-0">
      <img src={p.url} alt={p.name} className="size-full rounded-row object-cover" />
      <IconButton icon={X} label={`Remove ${p.name}`} size="sm" disabled={disabled} onClick={() => remove(p.id)} className="absolute -top-2 -right-2 bg-raised" />
    </span>)}
    <input ref={input} type="file" hidden multiple accept={PICTURES} aria-label="Pictures for the look" onChange={e => {
      const files = [...e.target.files ?? []];
      e.target.value = "";
      if (files.length) add(files);
    }} />
    {pictures.length < LOOKS_MAX && <Button size="lg" variant="quiet" icon={ImagePlus} disabled={disabled} className="px-3 text-sm" onClick={() => input.current?.click()}>
      {pictures.length ? "Add another" : "Add a picture for the look"}
    </Button>}
  </div>;
}
