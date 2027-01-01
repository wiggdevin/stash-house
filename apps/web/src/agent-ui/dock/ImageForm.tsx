"use client";
import { Button, IconButton } from "@/ui";
import { GEN_PROMPT_MAX, type GenEstimateRequest, type GenMode } from "@stash/schema";
import { ArrowLeft, ChevronDown, ImagePlus, Loader2, Shuffle, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { cn } from "@/lib/cn";
import claude from "../../../public/brand/models/anthropic-claude.svg";
import gemini from "../../../public/brand/models/google-gemini.png";
import higgsfield from "../../../public/brand/models/higgsfield.png";
import openai from "../../../public/brand/models/openai.svg";
import { Stops } from "../EstimateConfirm";
import { choiceFields, findModel, resolveChoice, storeChoice, useGenOptions, useStoredChoice, type GenChoice } from "../genOptions";
import { chipText, credits, kindsOf, limitsText, MAKE_COUNT_MAX, settingsOf, useLivePrice, WIRED_KINDS } from "../makeBar";
import { onEnterSubmit, plural, PromptLimit } from "../shared";
import { promptLimitText, rowsOf } from "./Composer";

const marks = { "anthropic-claude.svg": claude, "google-gemini.png": gemini, "higgsfield.png": higgsfield, "openai.svg": openai };
export function ModelLogo({ id, label }: { id: string; label: string }) {
  const name = `${id} ${label}`.toLowerCase().replaceAll("_", " ");
  const file = /\bclaude\b/.test(name) ? "anthropic-claude.svg" : /\bgpt\b.*\b(image|astra)\b/.test(name) ? "openai.svg" : /\b(gemini|nano[ -]banana)\b/.test(name) ? "google-gemini.png" : /\b(higgsfield|text2image soul)\b/.test(name) ? "higgsfield.png" : null;
  return file ? <img src={marks[file].src ?? `/brand/models/${file}`} alt="" width={18} height={18} className={cn("size-[18px] shrink-0 object-contain", (file === "openai.svg" || file === "higgsfield.png") && "dark:invert")} /> : null;
}
export function ModelSelect({ models, value, className, ...props }: Omit<ComponentProps<"select">, "value"> & { models: { id: string; label: string; disabled?: boolean; title?: string; suffix?: string }[]; value: string }) {
  const selected = models.find((m) => m.id === value);
  return (
    <div className={cn("relative flex h-8 min-w-0 items-center gap-2 rounded-row px-2 text-xs text-white hover:bg-white/[.06] has-focus-visible:ring-2 has-focus-visible:ring-gray-300 max-sm:h-11 pointer-coarse:h-11", props.disabled && "opacity-60", className)}>
      {selected && <ModelLogo {...selected} />}<span aria-hidden className="min-w-0 flex-1 truncate">{selected?.label ?? "Choose a model"}</span><ChevronDown className="size-3.5 shrink-0 text-gray-400" aria-hidden />
      <select {...props} value={value} className="absolute inset-0 size-full cursor-pointer appearance-none border-0 bg-transparent text-transparent outline-none disabled:cursor-not-allowed supports-[appearance:base-select]:[appearance:base-select] [&::picker-icon]:hidden [&::picker(select)]:[appearance:base-select] [&::picker(select)]:min-w-56 [&::picker(select)]:rounded-card [&::picker(select)]:border-gray-800 [&::picker(select)]:bg-gray-950 [&::picker(select)]:p-1.5 [&::picker(select)]:shadow-xl">
        {!selected && <option disabled value="" className="bg-gray-950 text-gray-400">Choose a model</option>}
        {models.map((m) => <option key={m.id} value={m.id} aria-description={m.title} disabled={m.disabled} className="min-h-9 gap-2 rounded-row bg-gray-950 px-2 text-xs text-gray-200 checked:bg-gray-800 hover:bg-gray-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-gray-300 disabled:text-gray-400 max-sm:min-h-11 pointer-coarse:min-h-11"><ModelLogo {...m} />{m.label}{m.suffix}</option>)}
      </select>
    </div>
  );
}

interface MakeRecipe { key: number; fields: Pick<GenEstimateRequest, "mode" | "sources" | "canvas" | "width" | "height" | "model" | "resolution" | "quality">; choice: GenChoice | null; aspect: string | null; count: number; maxCount?: number; line: string; note: string | null; onClear: () => void; }
export interface MakeConfig { value: string; setValue: (v: string) => void; canRemix: boolean; remixCount: number; busyMode: "generate" | "remix" | null; onGenerate: (count: number) => void; onRemix: () => void; onClose?: () => void; onChoice?: (c: GenChoice) => void; onCount?: (n: number) => void; paused?: boolean; message?: { text: string; error: boolean } | null; held?: boolean; scope?: string; recipe?: MakeRecipe | null; selectPrompt?: boolean; }
const ring = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-gray-300";

export function ImageForm({ make, autoFocus, onBack, inputRef }: { make: MakeConfig; autoFocus?: boolean; onBack?: () => void; inputRef?: React.RefObject<HTMLTextAreaElement | null> }) {
  const id = useId(), empty = !make.value.trim(), options = useGenOptions(), recipe = make.recipe ?? null;
  const mode: GenMode = recipe?.fields.mode ?? "generate", stored = useStoredChoice(options, mode), choice = recipe ? recipe.choice : stored, remixChoice = useStoredChoice(options, "remix");
  const [count, setCount] = useState(recipe?.count ?? 1), recipeKey = recipe?.key ?? null, maxCount = Math.min(MAKE_COUNT_MAX, recipe?.maxCount ?? MAKE_COUNT_MAX), recipeCount = Math.min(recipe?.count ?? 1, maxCount), hadRecipe = useRef(recipeKey !== null);
  useEffect(() => { if (recipeKey !== null) setCount(recipeCount); else if (hadRecipe.current) setCount(1); hadRecipe.current = recipeKey !== null; }, [recipeKey, recipeCount]);

  const canRemix = make.canRemix && !recipe, [panelOpen, setPanelOpen] = useState(false), chipRef = useRef<HTMLButtonElement>(null);
  const model = options && choice ? findModel(options, choice.model) : undefined, limit = promptLimitText(make.value, model?.limits?.promptMax ?? GEN_PROMPT_MAX);
  const priceReq: GenEstimateRequest | null = options && choice && !empty && !limit.over ? (recipe ? { prompt: make.value.trim(), ...recipe.fields } : { mode, prompt: make.value.trim(), sources: [], ...choiceFields(choice) }) : null;
  const price = useLivePrice(priceReq, !!make.busyMode || !!make.paused, make.scope), settings = model ? settingsOf(model).filter((s) => s.values.length > 1) : [], kinds = options ? kindsOf(options) : [];
  const models = options ? options.models.filter((m) => m.modes.includes(mode) && WIRED_KINDS.includes(m.kind)) : [];
  const remixModel = canRemix && options && remixChoice && remixChoice.model !== choice?.model ? findModel(options, remixChoice.model) : undefined, off = !!make.busyMode || !!make.held;
  const pick = (c: GenChoice) => { storeChoice(c); make.onChoice?.(c); };
  const submit = () => { if (!off && !empty && !limit.over) canRemix ? make.onRemix() : make.onGenerate(Math.min(count, maxCount)); };
  const priceWords = options?.provider === "codex" ? "Subscription" : price.status === "known" ? credits(price.estimate.credits * count) : price.status === "loading" ? "…" : price.status === "error" ? "price unknown" : empty || limit.over ? null : "price unknown";
  // With a selection this form remixes it, and the picture keeps that shape, which this Generate price does not know.
  const aspect = price.status === "known" && !canRemix ? price.estimate.aspect : null, recipeNote = [recipe?.note, recipe?.aspect && aspect && aspect !== recipe.aspect ? `The record asked ${recipe.aspect}: this model makes ${aspect}.` : null].filter(Boolean).join(" ") || null;
  const note = make.message ?? (price.status === "error" ? { text: price.message, error: true } : null);

  return (
    <form aria-label="Generate on canvas" data-testid="prompt-bar" onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex min-w-0 flex-1 shrink-0 flex-col gap-1.5 p-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {onBack && (
          <IconButton
            icon={ArrowLeft}
            type="button"
            size="sm"
            data-testid="agent-image-toggle"
            aria-expanded
            label="Back to chat"
            onClick={onBack}
          />
        )}
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-white">
          <ImagePlus className="size-3.5 text-gray-300" aria-hidden />
          {recipe?.fields.mode === "remix" || canRemix ? "Remix image" : "Make image"}
        </span>
        {kinds.filter((k) => k.enabled).length > 1 && (
          <div role="radiogroup" aria-label="What to make" data-testid="make-kinds" className="flex shrink-0 items-center rounded-row bg-gray-900 p-0.5 ring-1 ring-white/[.06]">
            {kinds.map((k) => { const on = k.kind === "image", label = on ? "Image" : "Video"; return <Button size="sm" variant="quiet" key={k.kind} type="button" role="radio" data-testid={`make-kind-${k.kind}`} aria-checked={on} aria-disabled={!k.enabled || undefined} onClick={(e) => !k.enabled && e.preventDefault()} className={cn("inline-flex h-7 items-center gap-1 rounded-row px-2 text-xs font-medium max-sm:h-11 pointer-coarse:h-11", ring, on ? "bg-brand/25 text-white ring-1 ring-inset ring-brand/50" : "text-gray-400", !k.enabled && "cursor-not-allowed")}>{label}{!k.enabled && <span className="font-normal">· not yet</span>}</Button>; })}
          </div>
        )}
        {options && choice && <ModelSelect className="ml-auto min-w-32 max-w-full flex-1 basis-32 bg-gray-900/80 sm:max-w-48" data-testid="gen-model" aria-label="Image model" aria-describedby={`${id}-limits`} aria-description={model && `${model.label} · ${limitsText(model)}`} value={model?.id ?? choice.model} disabled={!!make.busyMode} onChange={(e) => pick(resolveChoice(options, mode, { model: e.target.value }))} models={models.map((m) => ({ ...m, title: limitsText(m), suffix: m.id === options.defaults[mode] ? " (default)" : undefined }))} />}
      </div>
      <div className="flex min-w-0 items-end gap-1.5">
        <label htmlFor={`${id}-image`} className="sr-only">Describe an image</label>
        <textarea ref={inputRef} id={`${id}-image`} data-testid="prompt-input" data-pill-ring rows={Math.min(3, rowsOf(make.value))} value={make.value} autoFocus={autoFocus} aria-label={recipe ? (recipe.fields.mode === "remix" ? "Describe how to remix the source" : "Describe an image to generate") : canRemix ? "Describe the image, or how to remix the selection" : "Describe an image to generate"} aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `${id}-limit` : undefined} placeholder={options?.provider === "codex" && canRemix ? "Describe the new angle or change…" : recipe?.fields.mode === "remix" ? "Describe how to remix the source…" : canRemix ? "Describe the image, or how to remix…" : "Describe the image to make…"} onChange={(e) => make.setValue(e.target.value)} onKeyDown={onEnterSubmit(submit)} className="max-h-24 min-h-10 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm2 leading-5 text-white outline-none placeholder:text-muted-foreground max-sm:min-h-11 pointer-coarse:min-h-11" />
      </div>
      <PromptLimit limit={limit} id={`${id}-limit`} testId="prompt-limit" className={cn("pr-2 text-xs", !limit.over && "text-gray-400")} />
      {recipe && <div data-testid="make-recipe" className="flex min-w-0 items-center gap-1 pr-1"><p title={recipe.line} className="min-w-0 flex-1 truncate text-xs text-gray-400">{recipe.line}</p><IconButton icon={X} data-testid="make-recipe-clear" label="Clear the recipe" onClick={recipe.onClear} /></div>}
      {recipeNote && <p data-testid="make-recipe-note" role="status" className="pr-2 text-xs text-foreground">{recipeNote}</p>}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {options && choice && <>
          <Button size="sm" variant="quiet" ref={chipRef} type="button" data-testid="make-settings-chip" aria-expanded={panelOpen} aria-controls={`${id}-settings`} aria-label={`Settings: ${chipText(model, choice, aspect)}`} disabled={!settings.length || !!make.busyMode} onClick={() => setPanelOpen((o) => !o)} onKeyDown={(e) => { if (e.key === "Escape" && panelOpen) { e.preventDefault(); e.stopPropagation(); setPanelOpen(false); } }} className={cn("inline-flex min-h-8 min-w-11 items-center justify-center gap-1 rounded-row bg-gray-800 px-2 text-xs text-gray-200 tabular-nums hover:text-white aria-expanded:bg-gray-700 disabled:cursor-not-allowed disabled:text-gray-400 max-sm:min-h-11 pointer-coarse:min-h-11", ring)}>{chipText(model, choice, aspect)}{!!settings.length && <ChevronDown className={cn("size-3.5 text-gray-400", panelOpen && "rotate-180")} aria-hidden />}</Button>
          <label className="relative inline-flex shrink-0 items-center">
            <span className="sr-only">How many images</span>
            <select data-testid="make-count" aria-label="How many images" value={Math.min(count, maxCount)} disabled={!!make.busyMode || maxCount === 1} aria-description={maxCount === 1 ? "A frame takes one picture" : undefined} onChange={(e) => { const n = Number(e.target.value); setCount(n); make.onCount?.(n); }} className={cn(ring, "h-8 cursor-pointer appearance-none rounded-row bg-gray-800 pr-7 pl-2 text-xs text-gray-200 tabular-nums hover:text-white disabled:cursor-not-allowed max-sm:h-11 pointer-coarse:h-11")}>
              {Array.from({ length: maxCount }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{plural(n, "image")}</option>)}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-gray-400" aria-hidden />
          </label>
        </>}
        <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1.5">
          {canRemix && <Button size="sm" type="button" data-testid="remix-button" aria-label={`Remix ${plural(make.remixCount, "selected image", "selected images")}`} disabled={off || empty || limit.over} onClick={make.onRemix} variant="primary">{make.busyMode === "remix" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : <Shuffle className="size-3.5" aria-hidden />}<span>Remix</span>{make.remixCount > 1 && <span className="tabular-nums">{make.remixCount}</span>}</Button>}
          <Button size="sm" type="button" data-testid="prompt-generate" data-price={price.status} aria-label={`${recipe?.fields.mode === "remix" ? "Remix" : "Generate"} ${count === 1 ? "image" : `${count} images`}${priceWords ? `, ${priceWords === "…" ? "checking the price" : priceWords}` : ""}`} disabled={off || empty || limit.over} onClick={() => make.onGenerate(Math.min(count, maxCount))} variant={canRemix ? "secondary" : "primary"} className="tabular-nums">
            {make.busyMode && (recipe || make.busyMode === "generate") && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}{recipe?.fields.mode === "remix" ? "Remix" : "Generate"}{priceWords && <span data-testid="make-price">· {priceWords}</span>}
          </Button>
        </div>
      </div>
      {remixModel && model && <p data-testid="make-remix-model" className="truncate pr-2 text-xs text-foreground">{model.label} cannot remix: Remix uses {remixModel.label}.</p>}
      {model && <p id={`${id}-limits`} data-testid="make-limits" title={limitsText(model)} className={panelOpen ? "px-1 text-xs text-gray-400" : "sr-only"}>{limitsText(model)}</p>}
      {panelOpen && options && choice && model && (
        <div id={`${id}-settings`} role="group" aria-label={`${model.label} settings`} data-testid="make-settings" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setPanelOpen(false); chipRef.current?.focus(); } }} className="flex min-w-0 flex-col gap-2 px-1 pb-1 pointer-coarse:[&_input]:min-h-11 [&_input:focus-visible]:outline-2 [&_input:focus-visible]:outline-gray-300">
          {settings.map((s) => <Stops key={s.id} label={s.label} testid={s.level ? "gen-level" : `gen-${s.id}`} param={s} value={choice[s.id] ?? s.default} disabled={!!make.busyMode} onChange={(v) => pick({ ...choice, [s.id]: v })} />)}
        </div>
      )}
      {note && <p data-testid="make-message" role={note.error ? "alert" : "status"} className={cn("pr-2 pb-1 text-xs", note.error ? "text-destructive" : "text-gray-400")}>{note.text}</p>}
    </form>
  );
}
