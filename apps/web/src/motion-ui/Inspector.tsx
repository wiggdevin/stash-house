import { useEffect, useMemo, useRef, type MouseEvent } from "react";
import { ChevronDown, Square } from "lucide-react";
import { MOTION_STUDIO_EASES, MotionStudioEditSchema, type MotionStudioEdit, type MotionStudioSpec, type MediaRef } from "@stash/schema";
import { brandOf } from "@stash/maker/motion-studio";
import { Field, Row } from "@/ui";
import { inputClass } from "@/maker-canvas/fields";
import { cn } from "@/lib/cn";
import { pathTo, pick, type Preview } from "./preview";
import { linkedCopy, properties, type Property } from "./properties";

export type Save = (make: (upload: (file: File) => Promise<MediaRef>, preview: Preview) => Promise<MotionStudioEdit | undefined>) => Promise<boolean>;
/** What was typed, with the saved value it was typed over. */
export interface Draft { value: string | File; from: string }
interface FormProps {
  /** The draft of a field that shows `saved` now. One from an earlier visit counts only on the value it was typed over. */
  draft(key: string, saved: string): string | File | undefined;
  /** Lets a draft go that no longer counts on `saved`. */
  settle(key: string, saved: string): void;
  set(key: string, value: string | File, from: string): void;
  clear(keys: string[], expected?: string | File): void;
  save: Save;
  busy: boolean;
}
const imageTypes = "image/png,image/jpeg,image/webp,image/avif";

export function Parts({ preview, selection, select }: {
  preview: Preview; selection: string[]; select(ids: string[]): void;
}) {
  return <div role="group" aria-label="Parts" className="grid grid-cols-1 sm:max-lg:grid-cols-3" onKeyDown={e => {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll("button")];
    const i = buttons.indexOf(e.target as HTMLButtonElement);
    buttons[(i + (/Up|Left/.test(e.key) ? -1 : 1) + buttons.length) % buttons.length]?.focus();
  }}>
    {[...preview.names].map(([id, name]) =>
      <Row key={id} aria-pressed={selection.includes(id)} onClick={(e: MouseEvent) => select(pick(selection, id, e.shiftKey))}>
        <span className="truncate" style={{ paddingLeft: Math.min(6, pathTo(preview, id).length - 1) * 12 }}>{name}</span>
      </Row>)}
  </div>;
}

function easeName(value: string) {
  if (!value) return "Mixed";
  const ease = JSON.parse(value);
  if (typeof ease === "string") return ease.charAt(0).toUpperCase() + ease.slice(1).replaceAll("-", " ");
  return Array.isArray(ease) ? `Curve · ${ease.join(", ")}` : `Spring · ${ease.spring.bounce}`;
}

function display(f: Property["fields"][number]) {
  if (f.type === "number" && f.value) return String(Math.round(Number(f.value) * 10) / 10);
  if (f.type === "color") {
    const rgb = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*1(?:\.0+)?)?\)$/i.exec(f.value);
    if (rgb) return "#" + rgb.slice(1).map(c => Number(c).toString(16).padStart(2, "0")).join("");
    return f.value.replace(/^(#[\da-f]{6})ff$/i, "$1");
  }
  return f.value;
}

function PropertyField({ row, index, id, resolve, draft: kept, settle, save, set, clear, disabled }: FormProps & {
  row: Property; index: number; id: string; resolve(preview: Preview): Property | undefined; disabled: boolean;
}) {
  const f = row.fields[index]!;
  const original = display(f);
  const draft = kept(id, original);
  const value = String(draft ?? original);
  const pending = useRef<string | File | undefined>(undefined);
  useEffect(() => settle(id, original));
  const control = cn(inputClass, "h-11 w-full bg-page text-sm max-sm:text-base");
  const media = f.type === "image" || f.type === "video";
  async function commit(next = draft) {
    if (disabled || next === undefined || next === pending.current) return;
    pending.current = next;
    const ok = await save(async (upload, preview) => {
      // Compare and compute deltas only after earlier writes have loaded.
      const current = resolve(preview);
      const field = current?.fields[index];
      if (!current || !field || field.label !== f.label || field.type !== f.type)
        throw new Error("This property is no longer available. Select the part again.");
      const shown = display(field);
      if (next === shown || next === field.value ||
          (field.type === "number" && (next === "" || (shown !== "" && Number(next) === Number(shown))))) return;
      const values = current.fields.map((item, i) => i === index ? String(next) : item.value);
      return current.edit(values, next instanceof File ? await upload(next) : undefined);
    });
    if (pending.current === next) pending.current = undefined;
    if (ok) clear([id], next);
  }
  function immediate(next: string | File) { set(id, next, original); void commit(next); }
  const cancel = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && draft !== undefined) { e.preventDefault(); clear([id]); }
  };
  const props = {
    "aria-label": f.label, disabled, value,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(id, e.target.value, original),
    onBlur: () => void commit(),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.nativeEvent.isComposing) return;
      cancel(e);
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void commit(); }
    },
  };
  return <label className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-center gap-2 text-sm text-muted-foreground">
    <span className="truncate">{media ? f.label.replace("Replace media · ", "").replace("Replace media", "Media") : f.label}</span>
    <span className="relative flex min-w-0 items-center">
      {f.type === "ease" ? <>
        <select aria-label={f.label} disabled={disabled} onKeyDown={cancel} value={value} className={cn(control, "appearance-none pr-7")}
          onChange={e => immediate(e.target.value)}>
          {[...new Set([f.value, ...MOTION_STUDIO_EASES.map(e => JSON.stringify(e))])].map(v =>
            <option key={v} value={v} disabled={!v}>{easeName(v)}</option>)}
        </select>
        <ChevronDown aria-hidden className="pointer-events-none absolute right-3 size-4" />
      </> : media ? <span className={cn(control, "flex items-center focus-within:outline-2")}>
        <span className={cn("min-w-0 flex-1", f.note && !(draft instanceof File) ? "text-xs leading-4" : "truncate")}>{draft instanceof File ? draft.name : f.note || f.value || "Choose file"}</span>
        {f.value && <span aria-hidden className="shrink-0 pl-2 text-xs text-foreground">Replace</span>}
        <input aria-label={f.label} disabled={disabled} className="absolute inset-0 size-full cursor-pointer opacity-0"
          type="file" onKeyDown={cancel} accept={f.type === "image" ? imageTypes : "video/mp4,video/webm"}
          onChange={e => { const file = e.target.files?.[0]; if (file) immediate(file); e.target.value = ""; }} />
      </span> : !f.type ? <textarea {...props} rows={1} className={cn(control, "resize-none py-3")} /> : <>
        <input {...props} className={cn(control, (f.unit || f.type === "color") && "pr-9")}
          type={f.type === "number" ? "number" : "text"} step="any" placeholder={f.value ? undefined : "Mixed"} />
        {f.unit && <span aria-hidden className="pointer-events-none absolute right-3 text-xs">{f.unit}</span>}
        {f.type === "color" && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/i.test(value) &&
          <Square aria-hidden className="pointer-events-none absolute right-3 size-4 stroke-foreground/30" fill={value} />}
      </>}
    </span>
  </label>;
}

export function Inspector({ preview, selection, time, disabled, ...form }: FormProps & {
  preview: Preview; selection: string[]; time: number; disabled: boolean;
}) {
  const rows = useMemo(() => properties(preview, selection, time), [preview, selection, time]);
  return <div className="grid grid-cols-1 gap-x-panel gap-y-2 md:max-lg:grid-cols-2">
    {rows.flatMap(row => row.fields.map((_, i) => {
      const id = selection.join(",") + ":" + row.id + ":" + i;
      return <PropertyField key={id} id={id} row={row} index={i} disabled={disabled} {...form}
        resolve={latest => latest === preview ? row : selection.every(part => latest.parents.has(part))
          ? properties(latest, selection, time).find(r => r.id === row.id) : undefined} />;
    }))}
  </div>;
}

export function brandFields(spec: MotionStudioSpec, draft: FormProps["draft"]) {
  const brand = brandOf(spec);
  const logo = spec.slots.find(s => s.id === brand.logo);
  const copy = spec.slots.filter(s => s.kind === "text");
  const fields = [
    ["name", "Name", brand.name],
    ...Object.entries(brand.colors).map(([id, c]) => [`color-${id}`, `Colour · ${c.role ?? id}`, c.value]),
    ...Object.entries(brand.fonts).map(([id, f]) => [`font-${id}`, `Font · ${f.role ?? id}`, f.stack]),
    ...copy.map(s => [`copy-${s.id}`, `Copy · ${s.label ?? s.id}`, s.value.replaceAll("{brand.name}", () => brand.name)]),
  ] as [string, string, string][];
  const changed = fields.map(([k,, v]) => [k, draft("brand:" + k, v) ?? v, v] as const).filter(([, next, v]) => next !== v);
  const file = logo?.kind === "image" ? draft("brand:logo", "") : undefined;
  const dirty = !!changed.length || !!file;
  return { logo, fields, changed, file, dirty };
}

export function Brand({ spec, save, draft, settle, set, clear, busy }: FormProps & { spec: MotionStudioSpec }) {
  const { logo, fields, changed, file, dirty } = brandFields(spec, draft);
  useEffect(() => fields.forEach(([k,, value]) => settle("brand:" + k, value)));
  return <form id="motion-brand" className="grid grid-cols-1 gap-stack sm:max-lg:grid-cols-2" onSubmit={async e => {
    e.preventDefault();
    if (!dirty || busy) return;
    const form = e.currentTarget;
    const changes = (prefix: string) => Object.fromEntries(changed.filter(([k]) => k.startsWith(prefix))
      .map(([k, next]) => [k.slice(prefix.length), String(next)]));
    const text = changes("copy-");
    for (const slot of spec.slots) if (slot.kind === "text" && Object.hasOwn(text, slot.id))
      text[slot.id] = linkedCopy(slot.value, spec.brand?.name, text[slot.id]!);
    if (await save(async upload => ({
      op: "rebrand", ...(changed.some(([k]) => k === "name") ? { name: String(changed.find(([k]) => k === "name")![1]) } : {}),
      colors: changes("color-"), text,
      fonts: Object.fromEntries(Object.entries(changes("font-")).map(([k,stack]) => [k, { stack }])),
      ...(logo && file instanceof File ? { media: { [logo.id]: { media: await upload(file) } } } : {}),
    }))) {
      clear([...changed.map(([k]) => "brand:" + k), "brand:logo"]);
      if (file) form.reset();
    }
  }}>
    {fields.map(([k,label,value]) => <Field key={k} as={k.startsWith("copy-") ? "textarea" : "input"} label={label}
      className="h-11 resize-none bg-page" value={String(draft("brand:" + k, value) ?? value)} onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        // A field typed back to what is stored is not an unsaved change.
        if (e.target.value === value) clear(["brand:" + k]); else set("brand:" + k, e.target.value, value);
      }} />)}
    {logo?.kind === "image" && <Field label="Logo file" type="file" className="min-h-11 w-full bg-page py-2" accept={imageTypes}
      onChange={e => { if (e.target.files?.[0]) set("brand:logo", e.target.files[0], ""); }} />}
    {file instanceof File && <p className="text-sm text-muted-foreground">Selected logo · {file.name}</p>}
    {logo?.kind === "text" && <p className="self-center text-sm">The logo is text. Edit it under Copy · {logo.label ?? logo.id}.</p>}
  </form>;
}

export function checkedEdit(edit: MotionStudioEdit) {
  const result = MotionStudioEditSchema.safeParse(edit);
  if (!result.success) {
    if (edit.op === "retime") throw new Error("Enter a start time or a positive duration in milliseconds.");
    if (edit.op === "color") throw new Error("Use a hex colour or an RGB value.");
    if (edit.op === "rebrand") throw new Error("Check the name, colours and font names.");
    throw new Error("This value is outside the supported range.");
  }
  return result.data;
}
