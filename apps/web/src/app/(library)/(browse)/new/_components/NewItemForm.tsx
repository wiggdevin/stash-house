"use client";
import { appPath, CREATABLE_KINDS, type CreatableKind } from "@stash/schema";
import { BookOpen, Image as ImageIcon, LayoutTemplate, Link2, Palette, Scissors, TextQuote, Video } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { KIND_RENDERERS } from "@/kinds/registry";
import { api } from "@/library/api-client";
import { useInvalidateLibrary, useUserBoards } from "@/library/queries";
import { Button, Field, FilterChip, FilterRow } from "@/ui";
import { saveDraft } from "../_lib/client";
import { draftPreviewUrls, emptyDraft, previewSummary, validate, type Draft } from "../_lib/draft";
import { KindForm } from "./kind-forms";

const ICONS: Record<CreatableKind, typeof Link2> = { recipe: BookOpen, "editing-tactic": Scissors, prompt: TextQuote, palette: Palette, link: Link2, image: ImageIcon, video: Video, "site-template": LayoutTemplate };
const ORDER: CreatableKind[] = ["recipe", "editing-tactic", "prompt", "palette", "link", "image", "video", "site-template"];
const NEW_BOARD = "__new";

export function NewItemForm({ initialKind, saveByAddress = false }: { initialKind: CreatableKind; saveByAddress?: boolean }) {
  const router = useRouter(), invalidate = useInvalidateLibrary(), boards = useUserBoards();
  const [kind, setKind] = useState<CreatableKind>(initialKind), [draft, setDraft] = useState<Draft>(emptyDraft);
  const [boardId, setBoardId] = useState(""), [newBoard, setNewBoard] = useState("");
  const [busy, setBusy] = useState(false), [fetching, setFetching] = useState(false), [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const previews = useRef(new Set<string>()), mounted = useRef(false), kinds = useRef<HTMLDivElement>(null), save = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const now = new Set(draftPreviewUrls(draft));
    for (const url of previews.current) if (!now.has(url)) URL.revokeObjectURL(url);
    previews.current = now;
  }, [draft]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; setTimeout(() => { if (!mounted.current) { for (const u of previews.current) URL.revokeObjectURL(u); previews.current.clear(); } }, 0); };
  }, []);
  useEffect(() => { router.replace(appPath(`/new?kind=${kind}`), { scroll: false }); }, [kind, router]);
  useEffect(() => { kinds.current?.querySelector("[aria-pressed=true]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }, []);

  const summary = useMemo(() => previewSummary(kind, draft), [kind, draft]);
  const check = useMemo(() => validate(kind, draft), [kind, draft]);
  const { Card, label } = KIND_RENDERERS[kind];
  const aspect = summary.cover?.width && summary.cover?.height ? summary.cover.width / summary.cover.height : 4 / 5;
  const userBoards = boards.data ?? [], noBoards = boards.data?.length === 0;
  const target = noBoards && (!boardId || boardId === NEW_BOARD) ? (newBoard.trim() ? NEW_BOARD : "") : boardId;
  const problems = error ? [error] : attempt > 0 && !check.ok ? check.errors : [];
  // The search pill covers the bottom edge, so bring Save and its problems clear of it.
  useEffect(() => { if (problems.length) save.current?.scrollIntoView?.({ block: "nearest" }); }, [attempt, error]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (fetching || busy) return;
    // A picture still being read or converted would be left out of what is saved.
    if ((e.currentTarget as HTMLElement).querySelector("[data-reading]")) { setError("A file is still being read. Try again in a moment."); return; }
    setAttempt((n) => n + 1); setError(null);
    if (!check.ok) return;
    setBusy(true);
    try {
      let board: string | null = target && target !== NEW_BOARD ? target : null;
      if (target === NEW_BOARD) {
        if (!newBoard.trim()) throw new Error("Name the new board.");
        board = (await api.createBoard({ title: newBoard.trim() })).id;
        setBoardId(board); invalidate();
      }
      const item = await saveDraft(kind, draft, board);
      invalidate();
      router.push(appPath(board ? `/b/${encodeURIComponent(board)}` : `/i/${encodeURIComponent(item.id)}`));
      router.refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save."); setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="mx-auto max-w-[1180px] pt-6 pb-10 sm:pt-10 [&_:is(button,input,select,textarea)]:scroll-mb-28" data-testid="new-item-form" noValidate>
      <h1 className="text-center text-4xl2 font-medium text-white">New item</h1>
      <div ref={kinds} className="mx-auto mt-5 mb-6 w-fit max-w-full" data-testid="new-kind-picker">
        <FilterRow label="Kind">
          {ORDER.filter((k) => CREATABLE_KINDS.includes(k)).map((k) => <FilterChip key={k} selected={k === kind} icon={ICONS[k]} data-testid={`new-kind-${k}`} onClick={() => { setKind(k); setError(null); setAttempt(0); }}>{KIND_RENDERERS[k].label}</FilterChip>)}
        </FilterRow>
      </div>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-0">
        <div className="space-y-5 lg:pr-10">
          <Field label="Title" data-testid="new-title" placeholder={`${label} title`} value={draft.title} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} />
          <Field as="textarea" label="Summary" data-testid="new-summary" placeholder="Optional" value={draft.summary} onChange={(e) => setDraft((d) => ({ ...d, summary: e.target.value }))} />
          <Field label="Tags" data-testid="new-tags" placeholder="Comma separated" value={draft.tags} onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))} />
          <KindForm kind={kind} draft={draft} set={setDraft} saveByAddress={saveByAddress} onFetching={setFetching} />
        </div>
        <aside className="space-y-5 border-border lg:border-l lg:pl-8" aria-label="Preview and save">
          <div data-testid="new-preview" className="mx-auto w-full max-w-[300px] max-sm:max-w-48 overflow-hidden rounded-media bg-placeholder [&>*]:h-full [&>*]:w-full" style={{ aspectRatio: String(Math.min(Math.max(aspect, 0.4), 2.5)) }}><Card summary={summary} size="medium" inView /></div>
          <div className="space-y-4 border-t border-border pt-5">
            {boards.isError && !boards.data ? <p role="alert" className="flex items-center justify-between gap-2 text-sm text-destructive">Could not load your boards.<Button variant="quiet" busy={boards.isFetching} onClick={() => void boards.refetch()}>Try again</Button></p>
              : !noBoards && <Field as="select" label="Save to board" data-testid="new-board" value={boardId} onChange={(e) => setBoardId(e.target.value)}><option value="">No board (library only)</option>{userBoards.map((b) => <option key={b.id} value={b.id}>{b.parentId ? "  ↳ " : ""}{b.title}</option>)}<option value={NEW_BOARD}>New board…</option></Field>}
            {(noBoards || boardId === NEW_BOARD) && <Field label="New board name" data-testid="new-board-name" placeholder={noBoards ? "Optional" : undefined} value={newBoard} onChange={(e) => setNewBoard(e.target.value)} />}
            <label className="flex items-start gap-2.5 text-sm text-foreground max-sm:min-h-11">
              <input type="checkbox" data-testid="new-owned" checked={draft.owned} onChange={(e) => setDraft((d) => ({ ...d, owned: e.target.checked }))} className="mt-0.5 size-4 accent-white" />
              <span>I made this<span className="block text-xs text-muted-foreground">Rights become “owned”. Leave off for someone else’s work (reference only).</span></span>
            </label>
            <div data-testid="new-errors">{problems.length > 0 && <div role="alert" className="space-y-1 text-sm text-destructive">{problems.map((m) => <p key={m}>{m}</p>)}</div>}</div>
            <Button ref={save} type="submit" size="lg" data-testid="new-save" disabled={busy || fetching} busy={busy || fetching} className="w-full">
              {busy ? "Saving…" : fetching ? "Waiting for the image…" : "Save"}
            </Button>
          </div>
        </aside>
      </div>
    </form>
  );
}
