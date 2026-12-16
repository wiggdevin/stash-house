"use client";
import { appPath } from "@stash/schema";
/**
 * /new: kind picker, per-kind form, live preview through the kind's own Card, save to a user board.
 * Layout follows the item page: form on the left, a ~340px right column with a 1px rule (DESIGN.md).
 */
import { BookOpen, Image as ImageIcon, LayoutTemplate, Link2, ListChecks, Palette, Scissors, TextQuote, Video } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CREATABLE_KINDS, type CreatableKind } from "@stash/schema";
import { KIND_RENDERERS } from "@/kinds/registry";
import { cn } from "@/lib/cn";
import { api } from "@/library/api-client";
import { useInvalidateLibrary, useUserBoards } from "@/library/queries";
import { saveDraft } from "../_lib/client";
import { draftPreviewUrls, emptyDraft, previewSummary, validate, type Draft } from "../_lib/draft";
import { Field, TextArea, TextInput, fieldClass } from "./fields";
import { KindForm } from "./kind-forms";

const ICONS: Record<CreatableKind, typeof Link2> = {
  recipe: BookOpen,
  "editing-tactic": Scissors,
  prompt: TextQuote,
  palette: Palette,
  link: Link2,
  image: ImageIcon,
  video: Video,
  "site-template": LayoutTemplate,
};
/** Picker order: the kinds with no library data first. */
const ORDER: CreatableKind[] = ["recipe", "editing-tactic", "prompt", "palette", "link", "image", "video", "site-template"];

const NEW_BOARD = "__new";

export function NewItemForm({ initialKind, saveByAddress = false }: { initialKind: CreatableKind; saveByAddress?: boolean }) {
  const router = useRouter();
  const invalidate = useInvalidateLibrary();
  const boards = useUserBoards();
  const [kind, setKind] = useState<CreatableKind>(initialKind);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [boardId, setBoardId] = useState<string>("");
  const [newBoard, setNewBoard] = useState("");
  const [busy, setBusy] = useState(false);
  /** An image fetch by address is running: Save would submit the media it is about to replace. */
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string[] | null>(null);
  const [touched, setTouched] = useState(false);

  // Blob previews: revoke the ones the draft dropped (a replaced or removed file), and all of them when the form goes.
  const previews = useRef(new Set<string>());
  const mounted = useRef(false);
  useEffect(() => {
    const now = new Set(draftPreviewUrls(draft));
    for (const url of previews.current) if (!now.has(url)) URL.revokeObjectURL(url);
    previews.current = now;
  }, [draft]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Deferred: a StrictMode remount in dev keeps the same draft and its URLs.
      setTimeout(() => {
        if (mounted.current) return;
        for (const url of previews.current) URL.revokeObjectURL(url);
        previews.current.clear();
      }, 0);
    };
  }, []);

  // Keep ?kind= in the URL so a reload keeps the picker.
  useEffect(() => {
    router.replace(appPath(`/new?kind=${kind}`), { scroll: false });
  }, [kind, router]);

  const summary = useMemo(() => previewSummary(kind, draft), [kind, draft]);
  const check = useMemo(() => validate(kind, draft), [kind, draft]);
  const { Card, label } = KIND_RENDERERS[kind];
  const aspect = summary.cover?.width && summary.cover?.height ? summary.cover.width / summary.cover.height : 4 / 5;
  const userBoards = boards.data ?? [];
  const noBoards = !boards.isPending && userBoards.length === 0;
  const target = boardId || (noBoards && newBoard.trim() ? NEW_BOARD : "");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (fetching || busy) return;
    setTouched(true);
    if (!check.ok) return setError(check.errors);
    setBusy(true);
    setError(null);
    try {
      let board: string | null = target && target !== NEW_BOARD ? target : null;
      if (target === NEW_BOARD) {
        if (!newBoard.trim()) throw new Error("Name the new board.");
        board = (await api.createBoard({ title: newBoard.trim() })).id;
        // Select the new board now, so a retry after a failed save reuses it instead of making a second one.
        setBoardId(board);
        invalidate();
      }
      const item = await saveDraft(kind, draft, board);
      invalidate();
      // With no board the library home may not show the new item: open the item itself.
      router.push(appPath(board ? `/b/${encodeURIComponent(board)}` : `/i/${encodeURIComponent(item.id)}`));
      router.refresh();
    } catch (err) {
      setError([err instanceof Error ? err.message : "Could not save."]);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="mx-auto max-w-[1180px] pt-6 pb-10 sm:pt-10" data-testid="new-item-form" noValidate>
      <header className="mb-6 text-center sm:mb-8">
        <h1 className="text-4xl2 font-medium tracking-tight text-white">New item</h1>
        <p className="mt-1 text-sm text-muted-foreground">Kept in your own store. Library items stay read-only.</p>
      </header>

      <div role="radiogroup" aria-label="Kind" className="mb-8 flex flex-wrap justify-center gap-2" data-testid="new-kind-picker">
        {ORDER.filter((k) => CREATABLE_KINDS.includes(k)).map((k) => {
          const Icon = ICONS[k];
          const active = k === kind;
          return (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={active}
              data-testid={`new-kind-${k}`}
              onClick={() => {
                setKind(k);
                setError(null);
                setTouched(false);
              }}
              className={cn(
                "inline-flex h-10 items-center gap-2 rounded-full px-4 text-sm2 font-medium transition-colors duration-over",
                active ? "bg-white text-black" : "bg-gray-900 text-gray-400 hover:bg-gray-800 hover:text-white",
              )}
            >
              <Icon aria-hidden className="size-4" />
              {KIND_RENDERERS[k].label}
            </button>
          );
        })}
      </div>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-0">
        <div className="space-y-5 lg:pr-10">
          <Field label="Title">
            {(id) => (
              <TextInput id={id} data-testid="new-title" placeholder={`${label} title`} value={draft.title} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} className="h-11 text-base" />
            )}
          </Field>
          <Field label="Summary" hint="optional">
            {(id) => <TextArea id={id} data-testid="new-summary" value={draft.summary} onChange={(e) => setDraft((d) => ({ ...d, summary: e.target.value }))} className="min-h-16" />}
          </Field>
          <Field label="Tags" hint="comma separated">
            {(id) => <TextInput id={id} data-testid="new-tags" value={draft.tags} onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))} />}
          </Field>
          <KindForm kind={kind} draft={draft} set={setDraft} saveByAddress={saveByAddress} onFetching={setFetching} />
        </div>

        <aside className="space-y-5 border-border lg:border-l lg:pl-8" aria-label="Preview and save">
          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Preview</p>
            <div
              data-testid="new-preview"
              className="mx-auto w-full max-w-[300px] overflow-hidden rounded-grid bg-placeholder [&>*]:h-full [&>*]:w-full"
              style={{ aspectRatio: String(Math.min(Math.max(aspect, 0.4), 2.5)) }}
            >
              <Card summary={summary} size="medium" inView />
            </div>
          </div>

          <div className="space-y-3 border-t border-border pt-5">
            <Field label="Save to board" hint={noBoards ? "you have no boards yet" : undefined}>
              {(id) =>
                noBoards ? (
                  <TextInput id={id} data-testid="new-board-name" placeholder="New board name (optional)" value={newBoard} onChange={(e) => setNewBoard(e.target.value)} />
                ) : (
                  <select id={id} data-testid="new-board" value={boardId} onChange={(e) => setBoardId(e.target.value)} className={`${fieldClass} h-10`}>
                    <option value="">No board (library only)</option>
                    {userBoards.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.parentId ? "  ↳ " : ""}
                        {b.title}
                      </option>
                    ))}
                    <option value={NEW_BOARD}>New board…</option>
                  </select>
                )
              }
            </Field>
            {boardId === NEW_BOARD ? (
              <TextInput aria-label="New board name" data-testid="new-board-name" placeholder="New board name" value={newBoard} onChange={(e) => setNewBoard(e.target.value)} />
            ) : null}
            <label className="flex items-start gap-2.5 text-sm text-foreground">
              <input
                type="checkbox"
                data-testid="new-owned"
                checked={draft.owned}
                onChange={(e) => setDraft((d) => ({ ...d, owned: e.target.checked }))}
                className="mt-0.5 size-4 accent-white"
              />
              <span>
                I made this
                <span className="block text-xs text-muted-foreground">Rights become “owned”. Leave off for someone else’s work (reference only).</span>
              </span>
            </label>
            <button
              type="submit"
              data-testid="new-save"
              disabled={busy || fetching}
              aria-busy={busy || fetching}
              className="inline-flex h-11 w-full items-center justify-center rounded-full bg-white px-5 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:opacity-50"
            >
              {busy ? "Saving…" : fetching ? "Waiting for the image…" : "Save"}
            </button>
            <div role="status" aria-live="polite" data-testid="new-errors" className="min-h-5 space-y-1 text-xs">
              {error?.map((m) => (
                <p key={m} className="text-destructive">
                  {m}
                </p>
              ))}
              {!error && touched && !check.ok ? check.errors.map((m) => <p key={m} className="text-destructive">{m}</p>) : null}
            </div>
          </div>
        </aside>
      </div>
    </form>
  );
}
