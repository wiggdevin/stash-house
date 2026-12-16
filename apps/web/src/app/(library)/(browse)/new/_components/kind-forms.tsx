"use client";
/** One form section per creatable kind. Each edits its own slice of the draft. */
import { ArrowDown, ArrowUp, Plus } from "lucide-react";
import { useEffect, useRef } from "react";
import type { CreatableKind } from "@stash/schema";
import { emptyStep, key, promptVariables, type Draft, type LocalMedia } from "../_lib/draft";
import { Field, Group, MediaPicker, RemoveButton, TextArea, TextInput, fieldClass, pillClass } from "./fields";
import { ImageAddressField, useImageAddress } from "./image-address";

type Set = (fn: (d: Draft) => Draft) => void;

/** New media in the shared draft: an address a fetch filled in no longer describes it, so it goes unless edited. */
const withMedia = (d: Draft, media: LocalMedia | null): Draft => ({
  ...d,
  media,
  sourceUrl: d.fetchedSourceUrl !== null && d.sourceUrl === d.fetchedSourceUrl ? "" : d.sourceUrl,
  fetchedSourceUrl: null,
});

export function KindForm({
  kind,
  draft,
  set,
  saveByAddress = false,
  onFetching,
}: {
  kind: CreatableKind;
  draft: Draft;
  set: Set;
  saveByAddress?: boolean;
  /** Image only: true while a fetch by address runs. */
  onFetching?: (busy: boolean) => void;
}) {
  switch (kind) {
    case "link":
      return <LinkForm draft={draft} set={set} />;
    case "prompt":
      return <PromptForm draft={draft} set={set} />;
    case "palette":
      return <PaletteForm draft={draft} set={set} />;
    case "recipe":
      return <RecipeForm draft={draft} set={set} />;
    case "editing-tactic":
      return <TacticForm draft={draft} set={set} />;
    case "site-template":
      return <SiteForm draft={draft} set={set} />;
    case "image":
      return <ImageForm draft={draft} set={set} saveByAddress={saveByAddress} onFetching={onFetching} />;
    case "video":
      return (
        <Group title="Video">
          <MediaPicker value={draft.media} onChange={(media) => set((d) => withMedia(d, media))} accept="video" label="Choose a video" testId="new-media-file" />
          <p className="text-xs text-muted-foreground">The poster is a frame taken from the video in your browser.</p>
        </Group>
      );
  }
}

function ImageForm({ draft, set, saveByAddress, onFetching }: { draft: Draft; set: Set; saveByAddress: boolean; onFetching?: (busy: boolean) => void }) {
  // The draft records the address a fetch filled in, so it survives a kind switch: a later pick or remove clears it,
  // unless the person has edited it since.
  const byAddress = useImageAddress((media, address) => set((d) => ({ ...d, media, sourceUrl: address, fetchedSourceUrl: address })));
  const pick = (media: LocalMedia | null) => {
    byAddress.cancel();
    set((d) => withMedia(d, media));
  };
  // Save waits while a fetch runs; leaving the form (a kind switch) cancels the fetch.
  const report = useRef(onFetching);
  report.current = onFetching;
  useEffect(() => report.current?.(byAddress.busy), [byAddress.busy]);
  useEffect(() => () => report.current?.(false), []);
  return (
    <Group title="Image">
      <div onPaste={saveByAddress ? byAddress.onPaste : undefined}>
        <MediaPicker value={draft.media} onChange={pick} accept="image" label="Choose an image" testId="new-media-file" />
      </div>
      {saveByAddress ? <ImageAddressField state={byAddress} /> : null}
      <Field label="Source address" hint="optional">
        {(id) => (
          <TextInput
            id={id}
            data-testid="new-source-url"
            type="url"
            inputMode="url"
            placeholder="https://"
            value={draft.sourceUrl}
            onChange={(e) => set((d) => ({ ...d, sourceUrl: e.target.value }))}
          />
        )}
      </Field>
    </Group>
  );
}

function LinkForm({ draft, set }: { draft: Draft; set: Set }) {
  const l = draft.link;
  const up = (patch: Partial<Draft["link"]>) => set((d) => ({ ...d, link: { ...d.link, ...patch } }));
  return (
    <Group title="Link">
      <Field label="URL">{(id) => <TextInput id={id} data-testid="new-link-url" type="url" inputMode="url" placeholder="https://" value={l.url} onChange={(e) => up({ url: e.target.value })} />}</Field>
      <Field label="Description" hint="optional">{(id) => <TextArea id={id} value={l.description} onChange={(e) => up({ description: e.target.value })} className="min-h-20" />}</Field>
    </Group>
  );
}

function SiteForm({ draft, set }: { draft: Draft; set: Set }) {
  return (
    <Group title="Site">
      <Field label="URL">
        {(id) => (
          <TextInput id={id} data-testid="new-site-url" type="url" inputMode="url" placeholder="https://" value={draft.link.url} onChange={(e) => set((d) => ({ ...d, link: { ...d.link, url: e.target.value } }))} />
        )}
      </Field>
      <MediaPicker value={draft.media} onChange={(media) => set((d) => withMedia(d, media))} accept="image" label="Choose a screenshot" testId="new-site-shot" />
      <Field label="Built with" hint="optional, comma separated">
        {(id) => <TextInput id={id} data-testid="new-site-tech" placeholder="e.g. Webflow, GSAP" value={draft.site.tech} onChange={(e) => set((d) => ({ ...d, site: { tech: e.target.value } }))} />}
      </Field>
    </Group>
  );
}

function PromptForm({ draft, set }: { draft: Draft; set: Set }) {
  const p = draft.prompt;
  const up = (patch: Partial<Draft["prompt"]>) => set((d) => ({ ...d, prompt: { ...d.prompt, ...patch } }));
  const vars = promptVariables(p.text);
  return (
    <Group title="Prompt">
      <Field label="Text" hint="write variables as {{name}}">
        {(id) => <TextArea id={id} data-testid="new-prompt-text" value={p.text} onChange={(e) => up({ text: e.target.value })} className="min-h-48 font-mono text-xs" />}
      </Field>
      {vars.length ? <p className="text-xs text-muted-foreground">Variables: {vars.join(", ")}</p> : null}
      <Field label="Model" hint="optional">{(id) => <TextInput id={id} placeholder="e.g. gpt-image-2" value={p.targetModel} onChange={(e) => up({ targetModel: e.target.value })} />}</Field>
    </Group>
  );
}

function PaletteForm({ draft, set }: { draft: Draft; set: Set }) {
  const sw = draft.palette.swatches;
  const put = (swatches: Draft["palette"]["swatches"]) => set((d) => ({ ...d, palette: { swatches } }));
  return (
    <Group
      title={`Swatches (${sw.length})`}
      action={
        <button type="button" className={pillClass} onClick={() => put([...sw, { key: key(), name: "", hex: "#FDFDFD" }])} disabled={sw.length >= 64}>
          <Plus aria-hidden className="size-4" /> Swatch
        </button>
      }
    >
      <ul className="space-y-2">
        {sw.map((s, i) => (
          <li key={s.key} className="flex items-center gap-2">
            <input
              type="color"
              aria-label={`Swatch ${i + 1} colour`}
              value={/^#[0-9a-fA-F]{6}$/.test(s.hex) ? s.hex : "#000000"}
              onChange={(e) => put(sw.map((x) => (x.key === s.key ? { ...x, hex: e.target.value.toUpperCase() } : x)))}
              className="size-10 shrink-0 cursor-pointer rounded-lg border border-input bg-gray-900 p-1"
            />
            <TextInput aria-label={`Swatch ${i + 1} hex`} value={s.hex} onChange={(e) => put(sw.map((x) => (x.key === s.key ? { ...x, hex: e.target.value } : x)))} className="w-32 font-mono" />
            <TextInput aria-label={`Swatch ${i + 1} name`} placeholder="Name" value={s.name} onChange={(e) => put(sw.map((x) => (x.key === s.key ? { ...x, name: e.target.value } : x)))} />
            <RemoveButton label={`Remove swatch ${i + 1}`} onClick={() => put(sw.filter((x) => x.key !== s.key))} />
          </li>
        ))}
      </ul>
    </Group>
  );
}

function RecipeForm({ draft, set }: { draft: Draft; set: Set }) {
  const r = draft.recipe;
  const up = (patch: Partial<Draft["recipe"]>) => set((d) => ({ ...d, recipe: { ...d.recipe, ...patch } }));
  const steps = r.steps;
  type Step = (typeof steps)[number];
  /** Change the steps from the current draft: a step media read can resolve after other steps were edited. */
  const putSteps = (fn: (steps: Step[]) => Step[]) => set((d) => ({ ...d, recipe: { ...d.recipe, steps: fn(d.recipe.steps) } }));
  const putStep = (k: string, patch: Partial<Step>) => putSteps((all) => all.map((s) => (s.key === k ? { ...s, ...patch } : s)));
  const move = (i: number, by: number) =>
    putSteps((all) => {
      const next = [...all];
      const [s] = next.splice(i, 1);
      next.splice(i + by, 0, s!);
      return next;
    });
  return (
    <>
      <Group title="Recipe">
        <Field label="Goal">{(id) => <TextInput id={id} data-testid="new-recipe-goal" placeholder="What it produces" value={r.goal} onChange={(e) => up({ goal: e.target.value })} />}</Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Domain">{(id) => <TextInput id={id} value={r.domain} onChange={(e) => up({ domain: e.target.value })} />}</Field>
          <Field label="Difficulty">
            {(id) => (
              <select id={id} value={r.difficulty} onChange={(e) => up({ difficulty: e.target.value as Draft["recipe"]["difficulty"] })} className={`${fieldClass} h-10`}>
                <option value="">Not set</option>
                <option value="easy">Easy</option>
                <option value="medium">Medium</option>
                <option value="hard">Hard</option>
              </select>
            )}
          </Field>
          <Field label="Time" hint="min">{(id) => <TextInput id={id} inputMode="decimal" value={r.durationMin} onChange={(e) => up({ durationMin: e.target.value })} />}</Field>
        </div>
        <Field label="Tools" hint="comma separated">{(id) => <TextInput id={id} placeholder="ffmpeg, takes" value={r.tools} onChange={(e) => up({ tools: e.target.value })} />}</Field>
      </Group>

      <Group
        title={`Ingredients (${r.ingredients.length})`}
        action={
          <button type="button" className={pillClass} onClick={() => up({ ingredients: [...r.ingredients, { key: key(), name: "", amount: "" }] })}>
            <Plus aria-hidden className="size-4" /> Ingredient
          </button>
        }
      >
        {r.ingredients.length === 0 ? <p className="text-xs text-muted-foreground">Files, fonts, LUTs or takes the recipe needs.</p> : null}
        <ul className="space-y-2">
          {r.ingredients.map((g, i) => (
            <li key={g.key} className="flex items-center gap-2">
              <TextInput aria-label={`Ingredient ${i + 1} name`} placeholder="Name" value={g.name} onChange={(e) => up({ ingredients: r.ingredients.map((x) => (x.key === g.key ? { ...x, name: e.target.value } : x)) })} />
              <TextInput aria-label={`Ingredient ${i + 1} amount`} placeholder="Amount" value={g.amount} onChange={(e) => up({ ingredients: r.ingredients.map((x) => (x.key === g.key ? { ...x, amount: e.target.value } : x)) })} className="w-32" />
              <RemoveButton label={`Remove ingredient ${i + 1}`} onClick={() => up({ ingredients: r.ingredients.filter((x) => x.key !== g.key) })} />
            </li>
          ))}
        </ul>
      </Group>

      <Group
        title={`Steps (${steps.length})`}
        action={
          <button type="button" data-testid="new-recipe-add-step" className={pillClass} onClick={() => putSteps((all) => [...all, emptyStep()])} disabled={steps.length >= 100}>
            <Plus aria-hidden className="size-4" /> Step
          </button>
        }
      >
        <ol className="space-y-3">
          {steps.map((s, i) => (
            <li key={s.key} data-testid={`new-recipe-step-${i + 1}`} className="space-y-3 rounded-grid bg-gray-950 p-3 sm:p-4">
              <div className="flex items-center gap-2">
                <span className="w-5 shrink-0 font-mono text-sm text-muted-foreground">{i + 1}</span>
                <TextInput aria-label={`Step ${i + 1} title`} data-testid={`new-recipe-step-${i + 1}-title`} placeholder="Step title" value={s.title} onChange={(e) => putStep(s.key, { title: e.target.value })} />
                <div className="flex shrink-0">
                  <button type="button" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)} className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-gray-800 hover:text-white disabled:opacity-30">
                    <ArrowUp aria-hidden className="size-4" />
                  </button>
                  <button type="button" aria-label={`Move step ${i + 1} down`} disabled={i === steps.length - 1} onClick={() => move(i, 1)} className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-gray-800 hover:text-white disabled:opacity-30">
                    <ArrowDown aria-hidden className="size-4" />
                  </button>
                  {steps.length > 1 ? <RemoveButton label={`Remove step ${i + 1}`} onClick={() => putSteps((all) => all.filter((x) => x.key !== s.key))} /> : null}
                </div>
              </div>
              <TextArea aria-label={`Step ${i + 1} body`} data-testid={`new-recipe-step-${i + 1}-body`} placeholder="How (markdown)" value={s.body} onChange={(e) => putStep(s.key, { body: e.target.value })} className="min-h-20" />
              <div className="grid gap-2 sm:grid-cols-[1fr_8rem]">
                <TextInput aria-label={`Step ${i + 1} tool`} placeholder="Tool (optional)" value={s.tool} onChange={(e) => putStep(s.key, { tool: e.target.value })} />
                <TextInput aria-label={`Step ${i + 1} time in seconds`} placeholder="At (s)" inputMode="decimal" value={s.atS} onChange={(e) => putStep(s.key, { atS: e.target.value })} />
              </div>
              <MediaPicker compact value={s.media} onChange={(media) => putStep(s.key, { media })} accept="any" label="Add step media" testId={`new-recipe-step-${i + 1}-media`} />
            </li>
          ))}
        </ol>
      </Group>

      <Group title="Result" action={<span className="text-xs text-muted-foreground">optional · becomes the cover</span>}>
        <MediaPicker value={r.result} onChange={(result) => up({ result })} accept="any" label="Add the result" testId="new-recipe-result" />
      </Group>
    </>
  );
}

function TacticForm({ draft, set }: { draft: Draft; set: Set }) {
  const t = draft.tactic;
  const up = (patch: Partial<Draft["tactic"]>) => set((d) => ({ ...d, tactic: { ...d.tactic, ...patch } }));
  return (
    <>
      <Group title="Tactic">
        <Field label="When to use it">{(id) => <TextInput id={id} data-testid="new-tactic-when" value={t.when} onChange={(e) => up({ when: e.target.value })} />}</Field>
        <Field label="Domain">{(id) => <TextInput id={id} value={t.domain} onChange={(e) => up({ domain: e.target.value })} />}</Field>
        <Field label="How" hint="one line per move">{(id) => <TextArea id={id} data-testid="new-tactic-how" value={t.how} onChange={(e) => up({ how: e.target.value })} />}</Field>
        <Field label="Pitfalls" hint="one per line, optional">{(id) => <TextArea id={id} value={t.pitfalls} onChange={(e) => up({ pitfalls: e.target.value })} className="min-h-16" />}</Field>
      </Group>

      <Group
        title={`Parameters (${t.params.length})`}
        action={
          <button type="button" className={pillClass} onClick={() => up({ params: [...t.params, { key: key(), name: "", def: "", min: "", max: "" }] })}>
            <Plus aria-hidden className="size-4" /> Parameter
          </button>
        }
      >
        <ul className="space-y-2">
          {t.params.map((p, i) => {
            const put = (patch: Partial<typeof p>) => up({ params: t.params.map((x) => (x.key === p.key ? { ...x, ...patch } : x)) });
            return (
              <li key={p.key} className="grid grid-cols-[1fr_5rem_4rem_4rem_2rem] items-center gap-2">
                <TextInput aria-label={`Parameter ${i + 1} name`} placeholder="Name" value={p.name} onChange={(e) => put({ name: e.target.value })} />
                <TextInput aria-label={`Parameter ${i + 1} default`} placeholder="Default" value={p.def} onChange={(e) => put({ def: e.target.value })} />
                <TextInput aria-label={`Parameter ${i + 1} min`} placeholder="Min" inputMode="decimal" value={p.min} onChange={(e) => put({ min: e.target.value })} />
                <TextInput aria-label={`Parameter ${i + 1} max`} placeholder="Max" inputMode="decimal" value={p.max} onChange={(e) => put({ max: e.target.value })} />
                <RemoveButton label={`Remove parameter ${i + 1}`} onClick={() => up({ params: t.params.filter((x) => x.key !== p.key) })} />
              </li>
            );
          })}
        </ul>
      </Group>

      <Group title="Before and after" action={<span className="text-xs text-muted-foreground">optional</span>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <MediaPicker value={t.before} onChange={(before) => up({ before })} accept="any" label="Before" testId="new-tactic-before" />
          <MediaPicker value={t.after} onChange={(after) => up({ after })} accept="any" label="After" testId="new-tactic-after" />
        </div>
      </Group>

      <Group
        title={`Timestamps (${t.timestamps.length})`}
        action={
          <button type="button" className={pillClass} onClick={() => up({ timestamps: [...t.timestamps, { key: key(), atS: "", label: "" }] })}>
            <Plus aria-hidden className="size-4" /> Timestamp
          </button>
        }
      >
        <ul className="space-y-2">
          {t.timestamps.map((x, i) => (
            <li key={x.key} className="flex items-center gap-2">
              <TextInput aria-label={`Timestamp ${i + 1} seconds`} placeholder="s" inputMode="decimal" value={x.atS} onChange={(e) => up({ timestamps: t.timestamps.map((y) => (y.key === x.key ? { ...y, atS: e.target.value } : y)) })} className="w-24" />
              <TextInput aria-label={`Timestamp ${i + 1} label`} placeholder="What happens" value={x.label} onChange={(e) => up({ timestamps: t.timestamps.map((y) => (y.key === x.key ? { ...y, label: e.target.value } : y)) })} />
              <RemoveButton label={`Remove timestamp ${i + 1}`} onClick={() => up({ timestamps: t.timestamps.filter((y) => y.key !== x.key) })} />
            </li>
          ))}
        </ul>
      </Group>
    </>
  );
}
