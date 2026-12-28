"use client";
import { NearColorSchema } from "@stash/schema";
import { Pipette } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Field, IconButton } from "@/ui";
import { COLOR_BUCKETS } from "./color-filter";

export function ExactColour({ value, apply }: { value?: string; apply: (hex: string) => void }) {
  const [text, set] = useState(value ? "#" + value : ""), hex = NearColorSchema.safeParse(text.trim());
  const [error, fail] = useState(false), [sampling, enable] = useState(false);
  useEffect(() => enable("EyeDropper" in window), []);
  return <form onSubmit={e => { e.preventDefault(); if (hex.success) apply(hex.data); }}
    className="relative flex items-center gap-1 [&_label]:sr-only">
    <Field type="color" label="Pick a colour" value={hex.success ? "#"+hex.data : COLOR_BUCKETS.find(b => b.id === "gray")!.swatch}
      onChange={e => set(e.target.value)} className="size-11 cursor-pointer p-1" />
    <Field label="Colour code · closest first" placeholder={COLOR_BUCKETS[5].swatch} value={text}
      onChange={e => set(e.target.value)} aria-invalid={!!text && !hex.success} className="w-28 font-mono" />
    {sampling && <IconButton label="Sample a colour" icon={Pipette} onClick={async () => {
      fail(false);
      const { EyeDropper } = window as Window & { EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> } };
      if (!EyeDropper) return fail(true);
      try { set((await new EyeDropper().open()).sRGBHex); } catch (e) { if (!(e instanceof DOMException && e.name === "AbortError")) fail(true); }
    }} />}
    <Button size="sm" type="submit" disabled={!hex.success}>Find</Button>
    {text && !hex.success && <span role="status" className="text-xs">Enter six hex digits.</span>}
    {error && <span role="alert">Can’t sample here. Use the picker.</span>}
  </form>;
}
