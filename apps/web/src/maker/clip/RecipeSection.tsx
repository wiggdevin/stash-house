"use client";
/**
 * Apply a recipe or editing tactic (Maker-E). Lists recipe and tactic picks from the tray; Preview runs a dry run
 * and shows each step that would change the clip and each one skipped with the reason. Apply writes it as one undo
 * step. Recipe text is shown as data and never runs.
 */
import { Wand2, X } from "lucide-react";
import type { ClipController, ClipView } from "./controller";
import { RECIPE_KINDS, type Picked } from "./picked";
import { IconButton, Section, focusRing } from "./ui";

const opText = (op: { op: string } & Record<string, unknown>): string => {
  switch (op.op) {
    case "set_duration":
      return `Each segment ${op.seconds}s`;
    case "fit_total":
      return `Whole clip ${op.seconds}s`;
    case "set_transition":
      return op.transition === "fade" ? "Crossfade between segments" : "Hard cuts";
    case "set_fit":
      return op.fit === "contain" ? "Fit media inside the frame" : "Fill the frame";
    case "set_fps":
      return `${op.fps} fps`;
    case "set_muted":
      return op.muted ? "Mute video sound" : "Keep video sound";
    case "set_background":
      return `Background ${op.hex}`;
    case "add_caption":
      return `Caption "${String(op.text)}" (${op.position})`;
    default:
      return op.op;
  }
};

export function RecipeSection({ c, view, picked }: { c: ClipController; view: ClipView; picked: Picked[] }) {
  const recipes = picked.filter((p) => p.item && RECIPE_KINDS.has(p.item.kind));
  const r = view.recipe;
  return (
    <Section title="Recipes">
      {recipes.length === 0 ? (
        <p className="text-xs text-gray-500" data-testid="clip-recipe-empty">
          Pick a recipe or editing tactic in the tray to apply its timing, transitions and captions here.
        </p>
      ) : (
        <ul className="flex flex-col gap-1" aria-label="Recipe picks">
          {recipes.map((p) => (
            <li key={p.itemId} className="flex h-9 items-center gap-2 rounded-[10px] px-2.5 hover:bg-white/[0.05]">
              <Wand2 className="size-3.5 shrink-0 text-gray-400" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm text-white">{p.item!.title}</span>
              <span className="text-xs text-gray-500">{p.item!.kind === "recipe" ? "recipe" : "tactic"}</span>
              <button
                type="button"
                data-testid={`clip-recipe-preview-${p.itemId}`}
                aria-label={`Preview ${p.item!.title}`}
                disabled={r.busy}
                onClick={() => void c.previewRecipe(p.itemId)}
                className={`h-7 max-sm:h-11 rounded-full px-3 text-xs font-medium text-gray-200 shadow-[inset_0_0_0_1px_#2f2f2f] hover:bg-white/10 disabled:opacity-40 ${focusRing}`}
              >
                Preview
              </button>
            </li>
          ))}
        </ul>
      )}
      {r.itemId && (r.plan || r.error || r.busy) ? (
        <div className="flex flex-col gap-2 rounded-[10px] bg-white/[0.04] p-3" data-testid="clip-recipe-plan" aria-live="polite">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-300">{r.busy ? "Reading recipe…" : "What would change"}</span>
            <IconButton label="Close recipe preview" data-testid="clip-recipe-close" className="size-6" onClick={() => c.closeRecipe()}>
              <X className="size-3.5" aria-hidden />
            </IconButton>
          </div>
          {r.error ? (
            <p role="alert" className="text-xs text-destructive">
              {r.error}
            </p>
          ) : null}
          {r.plan ? (
            <>
              <ul className="flex flex-col gap-1 text-xs">
                {r.plan.applied.map((a, i) => (
                  <li key={`a${i}`} className="text-white">
                    <span className="text-gray-500">Step {a.step} · </span>
                    {opText(a.op as never)}
                  </li>
                ))}
                {r.plan.skipped.map((s, i) => (
                  <li key={`s${i}`} className="text-gray-500">
                    Step {s.step} skipped: {s.reason}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                data-testid="clip-recipe-apply"
                disabled={r.busy || r.plan.applied.length === 0}
                onClick={() => void c.applyRecipe()}
                className={`h-8 max-sm:h-11 rounded-full bg-[#fdfdfd] px-3.5 text-sm font-medium text-[#0e0e0e] disabled:opacity-40 ${focusRing}`}
              >
                {r.plan.applied.length ? `Apply ${r.plan.applied.length} change${r.plan.applied.length === 1 ? "" : "s"}` : "Nothing to apply"}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </Section>
  );
}
