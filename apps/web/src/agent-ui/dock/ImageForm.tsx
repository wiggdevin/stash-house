"use client";
/**
 * The make bar (W2-1b; was the dock's explicit image form, brief 2026-12-08 decision 1): opened only by the tray's image
 * button, with its own field and its own Generate (and, with remixable nodes selected, Remix N). Free text in the chat
 * composer never becomes an image prompt. Everything it offers comes from the catalog (makeBar.ts): the kind switch,
 * the model picker with the picked model's limits, one settings chip that opens the settings the model declares, the
 * count (Generate only) and the live price on Generate. Enter runs the main action (Remix when there is a selection,
 * else Generate); every start goes through the cost confirm. DESIGN.md "Make bar".
 * Fix batch 1 (W4): the picker, the chip, the live price and Generate's request all use one choice, resolved for
 * Generate. With a selection, Remix uses that choice too when the model can remix; when it cannot, a line says which
 * model Remix uses (its own cost confirm prices it). While a start is held (unknown outcome) Generate and Remix are off.
 */
import { GEN_PROMPT_MAX, type GenEstimateRequest, type GenMode } from "@stash/schema";
import { ChevronDown, Loader2, Shuffle, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/cn";
import { Stops } from "../GenOptionsControls";
import { choiceFields, findModel, resolveChoice, storeChoice, useGenOptions, useStoredChoice, type GenChoice } from "../genOptions";
import { chipText, credits, kindsOf, limitsText, MAKE_COUNT_MAX, settingsOf, useLivePrice, WIRED_KINDS } from "../makeBar";
import { promptLimitText, rowsOf } from "./Composer";

export interface MakeConfig {
  value: string;
  setValue: (v: string) => void;
  canRemix: boolean;
  remixCount: number;
  /** An estimate or start is in flight, and for which mode. */
  busyMode: "generate" | "remix" | null;
  /** Generate `count` pictures of the prompt (1 to 4); each is its own job under one cost confirm. */
  onGenerate: (count: number) => void;
  onRemix: () => void;
  /** A deliberate close of the form (toggle, Esc, dock closed): drops an estimate not yet approved. */
  onClose?: () => void;
  /** The model or a setting changed in the bar (an open cost confirm prices the new choice). */
  onChoice?: (c: GenChoice) => void;
  /** The count changed (an open confirm for another count is dropped). */
  onCount?: (n: number) => void;
  /** A cost confirm or a start is open: the bar asks no live price meanwhile. */
  paused?: boolean;
  /** One line under the bar: a refusal (`error`) or a status ("3 started"). */
  message?: { text: string; error: boolean } | null;
  /** A start's outcome is unknown: no paid ask until the owner says they checked (the status pill has "I checked"). */
  held?: boolean;
  /** The live price's scope (the canvas id): one preview coordinator per scope, across closing and opening the bar. */
  scope?: string;
  /**
   * W2-3: a recipe action filled the bar. While set, the main button runs the recipe's mode and sources at the count
   * select (the selection's Remix steps aside), and the live price prices that request.
   */
  recipe?: MakeRecipe | null;
  /** Select the prompt text when the bar opens for it (Remix: the record's prompt, ready to edit). */
  selectPrompt?: boolean;
}

export interface MakeRecipe {
  /** Changes on every new action: the count select takes `count` again. */
  key: number;
  /**
   * The recipe's request fields (recipe.ts `recipeFields`): mode, sources, a frame picture's frame target, the size
   * for the record's aspect at the level, and the choice. The live price asks exactly these; the start does too.
   */
  fields: Pick<GenEstimateRequest, "mode" | "sources" | "canvas" | "width" | "height" | "model" | "resolution" | "quality">;
  /** The recipe's own model and settings (shown in the picker; not the remembered choice until the person changes it). */
  choice: GenChoice | null;
  /** The record's aspect: a price in another aspect is said in the note line. */
  aspect: string | null;
  count: number;
  /** The most the count select offers (a frame picture: 1). */
  maxCount?: number;
  /** "Re-run of Sunset · remix of 1 source". */
  line: string;
  /** What the record asked that could not be honoured, in words (one line), or null. */
  note: string | null;
  onClear: () => void;
}

const action =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)] disabled:bg-gray-800 disabled:text-gray-400 max-sm:h-11";
const ring = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)]";
const selectCls =
  "h-8 cursor-pointer appearance-none truncate rounded-full bg-transparent pr-5 text-xs text-gray-300 outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] disabled:cursor-not-allowed max-sm:h-11";

export function ImageForm({ make, autoFocus }: { make: MakeConfig; autoFocus?: boolean }) {
  const id = useId();
  const empty = !make.value.trim();
  const options = useGenOptions();
  const recipe = make.recipe ?? null;
  // One choice on screen: the generate one (a recipe's own mode while one is open). Generate prices and runs it; Remix
  // runs it when the model can remix.
  const mode: GenMode = recipe?.fields.mode ?? "generate";
  const stored = useStoredChoice(options, mode);
  const choice = recipe ? recipe.choice : stored;
  const remixChoice = useStoredChoice(options, "remix");
  const [count, setCount] = useState(recipe?.count ?? 1);
  const recipeKey = recipe?.key ?? null;
  const maxCount = Math.min(MAKE_COUNT_MAX, recipe?.maxCount ?? MAKE_COUNT_MAX);
  const recipeCount = Math.min(recipe?.count ?? 1, maxCount);
  // A recipe sets the count; when it ends (run, X, close) the count goes back to 1, so the next own prompt runs once.
  const hadRecipe = useRef(recipeKey !== null);
  useEffect(() => {
    if (recipeKey !== null) setCount(recipeCount);
    else if (hadRecipe.current) setCount(1);
    hadRecipe.current = recipeKey !== null;
  }, [recipeKey, recipeCount]);
  const canRemix = make.canRemix && !recipe;
  const [panelOpen, setPanelOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement>(null);

  const model = options && choice ? findModel(options, choice.model) : undefined;
  const promptMax = model?.limits?.promptMax ?? GEN_PROMPT_MAX;
  const limit = promptLimitText(make.value, promptMax);

  const priceReq: GenEstimateRequest | null =
    options && choice && !empty && !limit.over ? (recipe ? { prompt: make.value.trim(), ...recipe.fields } : { mode, prompt: make.value.trim(), sources: [], ...choiceFields(choice) }) : null;
  const price = useLivePrice(priceReq, !!make.busyMode || !!make.paused, make.scope);
  // Only settings with a choice to make open in the panel (a one-value setting is shown in the chip and the limits).
  const settings = model ? settingsOf(model).filter((s) => s.values.length > 1) : [];
  const kinds = options ? kindsOf(options) : [];
  const models = options ? options.models.filter((m) => m.modes.includes(mode) && WIRED_KINDS.includes(m.kind)) : [];
  const remixModel = canRemix && options && remixChoice && remixChoice.model !== choice?.model ? findModel(options, remixChoice.model) : undefined;
  const off = !!make.busyMode || !!make.held;

  const pick = (c: GenChoice) => {
    storeChoice(c);
    make.onChoice?.(c);
  };
  const submit = () => {
    if (off || empty || limit.over) return;
    if (canRemix) make.onRemix();
    else make.onGenerate(Math.min(count, maxCount));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const priceWords =
    price.status === "known" ? credits(price.estimate.credits * count) : price.status === "loading" ? "…" : price.status === "error" ? "price unknown" : empty || limit.over ? null : "price unknown";
  const aspect = price.status === "known" ? price.estimate.aspect : null;
  // The catalog lists no aspects: the price says which one the model will make, and a change from the record is said.
  const aspectNote = recipe?.aspect && aspect && aspect !== recipe.aspect ? `The record asked ${recipe.aspect}: this model makes ${aspect}.` : null;
  const recipeNote = [recipe?.note, aspectNote].filter(Boolean).join(" ") || null;
  const note = make.message ?? (price.status === "error" ? { text: price.message, error: true } : null);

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
      {kinds.length ? (
        <div role="radiogroup" aria-label="What to make" data-testid="make-kinds" className="flex items-center gap-1 pt-1">
          {kinds.map((k) => {
            const on = k.kind === "image";
            const label = k.kind === "image" ? "Image" : "Video";
            return (
              <button
                key={k.kind}
                type="button"
                role="radio"
                data-testid={`make-kind-${k.kind}`}
                aria-checked={on}
                aria-disabled={!k.enabled || undefined}
                title={k.enabled ? label : `${label}: not yet`}
                onClick={(e) => (!k.enabled ? e.preventDefault() : undefined)}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium max-sm:h-11 max-sm:px-3",
                  ring,
                  on ? "bg-gray-700 text-white" : "text-gray-400",
                  !k.enabled && "cursor-not-allowed opacity-60",
                )}
              >
                {label}
                {!k.enabled ? <span className="font-normal">· not yet</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="flex min-w-0 items-end gap-1.5">
        <label htmlFor={`${id}-image`} className="sr-only">
          Describe an image
        </label>
        <textarea
          id={`${id}-image`}
          data-testid="prompt-input"
          aria-label={recipe ? (recipe.fields.mode === "remix" ? "Describe how to remix the source" : "Describe an image to generate") : canRemix ? "Describe the image, or how to remix the selection" : "Describe an image to generate"}
          aria-invalid={limit.over || undefined}
          aria-describedby={limit.text ? `${id}-limit` : undefined}
          rows={Math.min(3, rowsOf(make.value))}
          value={make.value}
          autoFocus={autoFocus}
          placeholder={recipe?.fields.mode === "remix" ? "Image prompt: a remix of the source…" : canRemix ? "Image prompt: a remix of the selection…" : "Image prompt…"}
          onChange={(e) => make.setValue(e.target.value)}
          onKeyDown={onKeyDown}
          className="max-h-20 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-xs leading-5 text-white outline-none placeholder:text-gray-400 max-sm:min-h-11 max-sm:py-3"
        />
      </div>
      {limit.text ? (
        <p
          id={`${id}-limit`}
          data-testid="prompt-limit"
          role={limit.over ? "alert" : "status"}
          className={cn("pr-2 text-[11px] tabular-nums", limit.over ? "text-amber-200" : "text-gray-400")}
        >
          {limit.text}
        </p>
      ) : null}
      {recipe ? (
        <div data-testid="make-recipe" className="flex min-w-0 items-center gap-1 pr-1">
          <p title={recipe.line} className="min-w-0 flex-1 truncate text-[11px] text-gray-400">
            {recipe.line}
          </p>
          <button
            type="button"
            data-testid="make-recipe-clear"
            aria-label="Clear the recipe"
            title="Clear the recipe"
            onClick={recipe.onClear}
            className={cn("grid size-7 shrink-0 place-items-center rounded-full text-gray-400 hover:bg-gray-800 hover:text-white max-sm:size-11", ring)}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : null}
      {recipeNote ? (
        <p data-testid="make-recipe-note" role="status" className="pr-2 text-[11px] text-amber-200">
          {recipeNote}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {options && choice ? (
          <>
            <label className="relative inline-flex min-w-0 items-center">
              <span className="sr-only">Image model</span>
              <select
                data-testid="gen-model"
                aria-label="Image model"
                aria-describedby={`${id}-limits`}
                value={model?.id ?? choice.model}
                disabled={!!make.busyMode}
                onChange={(e) => pick(resolveChoice(options, mode, { model: e.target.value }))}
                className={cn(selectCls, "max-w-44")}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id} title={limitsText(m)}>
                    {m.id === options.defaults[mode] ? `${m.label} (default)` : m.label}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-0 size-3.5 text-gray-400" aria-hidden />
            </label>
            <button
              ref={chipRef}
              type="button"
              data-testid="make-settings-chip"
              aria-expanded={panelOpen}
              aria-controls={`${id}-settings`}
              aria-label={`Settings: ${chipText(model, choice, aspect)}`}
              disabled={!settings.length || !!make.busyMode}
              onClick={() => setPanelOpen((o) => !o)}
              onKeyDown={(e) => {
                // Escape on the open chip closes its panel, not the form (N2).
                if (e.key !== "Escape" || !panelOpen) return;
                e.preventDefault();
                e.stopPropagation();
                setPanelOpen(false);
              }}
              className={cn("inline-flex h-8 shrink-0 items-center rounded-full bg-gray-700/60 px-3 text-xs text-gray-200 tabular-nums hover:text-white disabled:cursor-not-allowed disabled:text-gray-400 max-sm:h-11", ring)}
            >
              {chipText(model, choice, aspect)}
            </button>
            <label className="relative inline-flex shrink-0 items-center">
              <span className="sr-only">How many images</span>
              <select
                data-testid="make-count"
                aria-label="How many images"
                value={Math.min(count, maxCount)}
                disabled={!!make.busyMode || maxCount === 1}
                title={maxCount === 1 ? "A frame takes one picture" : undefined}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  setCount(n);
                  make.onCount?.(n);
                }}
                className={selectCls}
              >
                {Array.from({ length: maxCount }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n === 1 ? "1 image" : `${n} images`}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-0 size-3.5 text-gray-400" aria-hidden />
            </label>
          </>
        ) : null}
        <span className="flex-1" />
        {canRemix ? (
          <button
            type="button"
            data-testid="remix-button"
            aria-label={`Remix ${make.remixCount} selected ${make.remixCount === 1 ? "image" : "images"}`}
            title="Remix the selected images with this prompt"
            disabled={off || empty || limit.over}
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
          data-price={price.status}
          aria-label={`${recipe?.fields.mode === "remix" ? "Remix" : "Generate"} ${count === 1 ? "image" : `${count} images`}${priceWords ? `, ${priceWords === "…" ? "checking the price" : priceWords}` : ""}`}
          title="Generate new images from this prompt"
          disabled={off || empty || limit.over}
          onClick={() => make.onGenerate(Math.min(count, maxCount))}
          className={cn(action, "tabular-nums", canRemix ? "bg-gray-700 text-white hover:bg-gray-600" : "bg-white text-black hover:bg-gray-200")}
        >
          {make.busyMode && (recipe || make.busyMode === "generate") ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : null}
          {recipe?.fields.mode === "remix" ? "Remix" : "Generate"}
          {priceWords ? <span data-testid="make-price">· {priceWords}</span> : null}
        </button>
      </div>
      {remixModel && model ? (
        <p data-testid="make-remix-model" className="truncate pr-2 text-[11px] text-amber-200">
          {model.label} cannot remix: Remix uses {remixModel.label}.
        </p>
      ) : null}
      {model ? (
        <p id={`${id}-limits`} data-testid="make-limits" title={limitsText(model)} className="truncate pr-2 text-[11px] text-gray-400">
          {limitsText(model)}
        </p>
      ) : null}
      {panelOpen && options && choice && model ? (
        <div
          id={`${id}-settings`}
          role="group"
          aria-label={`${model.label} settings`}
          data-testid="make-settings"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            setPanelOpen(false);
            chipRef.current?.focus();
          }}
          className="flex min-w-0 flex-col gap-2 pr-2 pb-1"
        >
          {settings.map((s) => (
            <Stops
              key={s.id}
              label={s.label}
              testid={s.level ? "gen-level" : `gen-${s.id}`}
              param={s}
              value={choice[s.id] ?? s.default}
              disabled={!!make.busyMode}
              onChange={(v) => pick({ ...choice, [s.id]: v })}
            />
          ))}
        </div>
      ) : null}
      {note ? (
        <p data-testid="make-message" role={note.error ? "alert" : "status"} className={cn("pr-2 pb-1 text-[11px]", note.error ? "text-destructive" : "text-gray-400")}>
          {note.text}
        </p>
      ) : null}
    </form>
  );
}
