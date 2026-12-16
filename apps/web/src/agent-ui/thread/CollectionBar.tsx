"use client";
import { PICKED_REFS_MAX, type ConversationRef } from "@stash/schema";
import { ArrowUpRight, Check, Loader2, X } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import type { CanvasPick } from "@/canvas";
import { fadeMask, useEdgeFade } from "@/canvas/useEdgeFade";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Collection } from "./collection";
import { SavePicker } from "./SavePicker";

const pill =
  "inline-flex min-h-8 items-center justify-center gap-1 rounded-full px-2.5 text-xs font-medium text-gray-300 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white/70 disabled:opacity-40 max-sm:min-h-11 pointer-coarse:min-h-11";
const primary = cn(pill, "bg-white text-black hover:bg-gray-200 hover:text-black");
const startLabel = "Start a new canvas with these";

export function StartWithReply({ items }: { items: ConversationRef[] }) {
  const c = useContext(Collection);
  if (!c?.key || !items.length) return null;
  if (c.picked.length || c.confirm || c.busy || c.pending) return <span aria-hidden className="h-8 max-sm:h-11 pointer-coarse:h-11" />;
  return items.length > PICKED_REFS_MAX ? (
    <p className="text-xs text-gray-400">Pick up to {PICKED_REFS_MAX} items to start a canvas.</p>
  ) : (
    <button type="button" className={cn(pill, "self-start bg-gray-800/60")} onClick={() => c.preview(items)}>
      {startLabel}
    </button>
  );
}

function toPicks(items: ConversationRef[]): CanvasPick[] {
  return items.flatMap(({ itemId, part, status }) => (status === "ready" && itemId ? [{ itemId, part }] : []));
}

export function CollectionBar({ title }: { title: string }) {
  const { canvas, ready, busy, pending, startAnyway, error, place, picked, references, confirm, preview, select } = useContext(Collection)!;
  const [saving, setSaving] = useState<string[] | null>(null);
  const save = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const reduced = !!useReducedMotion();
  const receipt = canvas?.receipt;
  const target = receipt?.registered ? receipt : null;
  const failed = receipt?.picks.filter((p) => p.state !== "placed") ?? [];
  const refs = references?.refs ?? [];
  const pickedItems = picked.flatMap((n) => refs.find((r) => r.n === n) ?? []);
  const items = toPicks(pickedItems);
  const unavailable = items.length !== picked.length;
  const later = canvas && target ? ready.filter((r) => !canvas.readyAtStart.includes(r.n) && !target.picks.some((p) => p.itemId === r.itemId)) : [];

  function close() {
    const dock = section.current?.closest("aside");
    preview(null);
    requestAnimationFrame(() => {
      dock?.querySelector<HTMLElement>('[data-testid="agent-composer"]')?.focus({ preventScroll: true });
    });
  }
  function closeSave() {
    setSaving(null);
    requestAnimationFrame(() => save.current?.focus());
  }

  if (!picked.length && !canvas && !confirm && !busy && !pending && !error && !saving) return null;
  return (
    <section
      ref={section}
      aria-label="Chat picks"
      className="flex max-h-[75%] shrink-0 flex-col gap-1 overflow-y-auto overscroll-contain border-t border-gray-800 px-3 py-2 text-xs text-gray-300"
    >
      {busy ? (
        <p role="status" className="flex items-center gap-2 py-2">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
          Placing items…
        </p>
      ) : confirm ? (
        <Confirm
          items={confirm.items}
          title={confirm.adding && target ? target.title : title}
          adding={confirm.adding}
          close={close}
          submit={(name) => {
            close();
            if (confirm.adding && target) void place(toPicks(confirm.items), { action: "add", receipt: target });
            if (!confirm.adding) void place(toPicks(confirm.items), { title: name });
          }}
        />
      ) : saving ? (
        <div className="flex min-h-0 items-start justify-between gap-1">
          <SavePicker newOnly itemIds={saving} label={`${saving.length} picks`} reduced={reduced} onClose={closeSave} />
          <button type="button" aria-label="Close board picker" className={pill} onClick={closeSave}>
            <X className="size-4" />
          </button>
        </div>
      ) : (
        <>
          {picked.length > 0 && (
            <>
              <div className="flex shrink-0 items-center gap-1">
                <span className="text-gray-400">Picked</span>
                <PickChips />
                <button type="button" className={pill} onClick={() => select([])}>
                  Clear
                </button>
              </div>
              {unavailable && <p role="status">Remove unavailable picks to place or save the rest.</p>}
              <div className="flex flex-wrap items-center gap-1">
                {!pending && (
                  <button type="button" disabled={unavailable} className={primary} onClick={() => preview(pickedItems)}>
                    {startLabel}
                  </button>
                )}
                {target && (
                  <button type="button" disabled={unavailable} className={pill} onClick={() => preview(pickedItems, true)}>
                    Add to canvas…
                  </button>
                )}
                <button ref={save} type="button" disabled={unavailable} className={pill} onClick={() => setSaving(items.map((p) => p.itemId))}>
                  Save to a new board
                </button>
              </div>
            </>
          )}
          {pending && (
            <div className="flex flex-wrap items-center gap-1">
              <p role="alert" className="w-full text-amber-200">
                A canvas start may not have finished. Check your canvases before you start again.
              </p>
              <Link href="/canvas" className={pill}>
                View canvases
              </Link>
              <button type="button" className={pill} onClick={startAnyway}>
                Start anyway
              </button>
            </div>
          )}
          {canvas && receipt && (
            <div className="flex flex-wrap items-center gap-1">
              <p role="status" className="mr-auto min-w-0 break-words text-gray-200">
                Canvas ‘{receipt.title}’: {receipt.picks.length - failed.length} placed{failed.length ? `, ${failed.length} failed` : ""}
              </p>
              {canvas.url && (
                <Link href={canvas.url} className={pill}>
                  Open canvas
                  <ArrowUpRight className="size-3.5" aria-hidden />
                </Link>
              )}
              {failed.length > 0 && (
                <button
                  type="button"
                  className={pill}
                  onClick={() =>
                    void place(
                      failed.slice(0, PICKED_REFS_MAX).map(({ itemId, part }) => ({ itemId, part })),
                      canvas,
                    )
                  }
                >
                  Retry failed
                </button>
              )}
            </div>
          )}
          {target &&
            later.map((r) => (
              <button
                type="button"
                key={r.n}
                className={cn(pill, "self-start break-all")}
                onClick={() => void place(toPicks([r]), { action: "add", receipt: target })}
              >
                Add number {r.n} to ‘{target.title}’
              </button>
            ))}
        </>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

function PickChips() {
  const { picked, select } = useContext(Collection)!;
  const { ref, fade, update } = useEdgeFade<HTMLDivElement>();
  useEffect(() => {
    const row = ref.current;
    if (row) row.scrollLeft = row.scrollWidth;
    update();
  }, [picked.length, ref, update]);
  return (
    <div ref={ref} style={fadeMask(fade)} className="flex min-w-0 flex-1 scroll-px-6 items-center gap-1 overflow-x-auto">
      {picked.map((n, i) => (
        <div key={n} className="flex shrink-0 items-center gap-1">
          {i > 0 && <span aria-hidden>·</span>}
          <button
            type="button"
            aria-label={`Remove number ${n}`}
            className={cn(pill, "bg-gray-800 tabular-nums text-white")}
            onClick={() => select(picked.filter((p) => p !== n))}
          >
            {n}
            <X className="size-3 text-gray-400" aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}

function Confirm({
  items,
  title,
  adding,
  submit,
  close,
}: {
  items: ConversationRef[];
  title: string;
  adding: boolean;
  submit: (name: string) => void;
  close: () => void;
}) {
  const [name, setName] = useState(title);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    form.current?.querySelector<HTMLElement>("input, button")?.focus();
  }, []);
  return (
    <form
      data-testid="canvas-confirm"
      ref={form}
      aria-label={adding ? "Add to canvas" : "Start a new canvas"}
      className="flex flex-col gap-2"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          e.preventDefault();
          close();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) submit(name.trim());
      }}
    >
      {adding ? (
        <p className="break-all text-sm text-white">Add to ‘{title}’</p>
      ) : (
        <label className="flex flex-col gap-1 text-gray-400">
          Canvas title
          <input
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-9 rounded-xl bg-gray-800/60 px-3 text-sm text-white focus-visible:outline-2 focus-visible:outline-white/60 max-sm:h-11"
          />
        </label>
      )}
      <ol aria-label="Items to place" className="flex flex-wrap gap-1">
        {items.map((r) => (
          <li key={r.n} className="inline-flex items-center gap-1 rounded-full bg-gray-800 px-2 py-1 tabular-nums text-white">
            <Check className="size-3" aria-hidden />
            {r.n}
            <span className="text-gray-400">{r.kind}</span>
          </li>
        ))}
      </ol>
      <div className="flex justify-end gap-1">
        <button type="button" className={pill} onClick={close}>
          Cancel
        </button>
        <button type="submit" className={primary} disabled={!name.trim()}>
          {adding ? "Add" : "Start"}
        </button>
      </div>
    </form>
  );
}
