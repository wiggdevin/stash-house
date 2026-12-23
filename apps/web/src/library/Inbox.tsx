"use client";
import { appPath, InboxPageSchema, mediaUrl, type InboxPage } from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Circle, Search, Undo2, X } from "lucide-react";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction, type KeyboardEvent } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { PreviewImg } from "@/lib/preview-img";
import { api, ApiError, call } from "./api-client";
import { field, Panel, pill, primary } from "./Panel";
import { useInvalidateLibrary, useUserBoards } from "./queries";

const load = (limit: number, dismissed: boolean, signal: AbortSignal) =>
  call(appPath(`/api/inbox?limit=${limit}${dismissed ? "&dismissed=1" : ""}`), InboxPageSchema, { signal });

export function InboxCount() {
  const q = useQuery({ queryKey: ["inbox","count"], queryFn: ({ signal }) => load(1, false, signal), retry: false, refetchInterval: 60000 });
  if (q.data?.pageInfo.total === 0) return null;
  return <span className="text-xs tabular-nums text-gray-400">{q.data?.pageInfo.total ?? (q.isError ? "–" : "…")}</span>;
}

type Action = { label: string; undo: () => Promise<unknown> };
const change = (itemIds: string[], restore: boolean) => call(restore ? appPath("/api/inbox/undismiss") : appPath("/api/inbox/dismiss"),
  z.object({ restored: z.array(z.string()).optional(), dismissed: z.array(z.string()).optional() }), { method: "POST", body: JSON.stringify({ itemIds }) });

export function Inbox() {
  const [hidden, showHidden] = useState(false);
  const [history, remember] = useState<Action[]>([]);
  return <Queue history={history} remember={remember} key={String(hidden)} hidden={hidden} switchView={() => showHidden(!hidden)} />;
}

function Queue({ hidden, switchView, history, remember }: { hidden: boolean; switchView: () => void; history: Action[]; remember: Dispatch<SetStateAction<Action[]>> }) {
  const client = useQueryClient(), invalidate = useInvalidateLibrary();
  const key = ["inbox", hidden];
  const q = useQuery({ queryKey: key, queryFn: ({ signal }) => load(100, hidden, signal), retry: false, staleTime: 0 });
  const [selected, select] = useState<string[]>([]), [choosing, choose] = useState<string[]>([]);
  const [working, setWorking] = useState<string[]>([]), [notice, inform] = useState(""), [error, fail] = useState("");
  const root = useRef<HTMLDivElement>(null), next = useRef<number | null>(null);
  const entries = (q.data?.entries ?? []).filter(e => !working.includes(e.item.id));
  const actions = history.at(-1);
  useEffect(() => {
    if (next.current === null) return;
    const rows = root.current?.querySelectorAll<HTMLElement>("[data-inbox-row]");
    (rows?.[Math.min(next.current, rows.length - 1)] ?? root.current)?.focus();
    next.current = null;
  });
  const act = async (ids: string[], board?: { id: string; title: string }) => {
    if (!ids.length || ids.some(id => working.includes(id))) return;
    next.current = Math.max(0, entries.findIndex(e => ids.includes(e.item.id)));
    choose([]); select([]); fail(""); inform(""); setWorking(w => [...w, ...ids]);
    try {
      let action: Action | undefined;
      if (board) {
        const { createdIds } = await api.saveItems(board.id, ids);
        if (!createdIds.length) inform("Already on " + board.title);
        else action = { label: "Saved to " + board.title, undo: () => api.removeSaves(createdIds) };
      } else {
        const changed = await change(ids, hidden);
        const done = changed.dismissed ?? changed.restored ?? [];
        action = { label: hidden ? "Back in Inbox" : "Dismissed", undo: () => change(done, !hidden) };
      }
      if (action) remember(h => [...h, action]);
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<InboxPage>(key, old => old && ({ ...old, entries: old.entries.filter(e => !ids.includes(e.item.id)) }));
      invalidate();
    } catch (e) { fail(e instanceof ApiError && e.status === 403 ? "You don’t have access to do that." : "Couldn’t update Inbox. Check your connection and try again."); }
    finally { setWorking(w => w.filter(id => !ids.includes(id))); }
  };
  const undo = async () => {
    if (!actions) return;
    remember(h => h.slice(0,-1)); fail("");
    try { await actions.undo(); invalidate(); next.current = 0; }
    catch { remember(h => [...h, actions]); fail("Couldn’t undo that change. Try again."); }
  };
  const toggle = (id: string) => select(s => s.includes(id) ? s.filter(x => x !== id) : [...s, id]);
  const shortcuts = (e: KeyboardEvent<HTMLDivElement>) => {
    if (choosing.length || e.altKey || e.metaKey || e.ctrlKey || e.repeat || e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    const k = e.key.toLowerCase();
    const row = target.closest<HTMLElement>("[data-inbox-row]");
    const index = entries.findIndex(x => x.item.id === row?.dataset.inboxRow);
    const entry = entries[index];
    const ids = selected.length ? selected : entry ? [entry.item.id] : [];

    if (k === "u" && actions) void undo();
    else if (k === "escape") select([]);
    else if (k === "d" && ids.length) void act(ids);
    else if (k === "b" && ids.length && !hidden) choose(ids);
    else if (!entry) return;
    else if (k === "x") toggle(entry.item.id);
    else if (k === "arrowdown" || k === "arrowup") {
      const to = index + (k === "arrowdown" ? 1 : -1);
      root.current?.querySelectorAll<HTMLElement>("[data-inbox-row]")[to]?.focus();
    } else {
      const board = /^[123]$/.test(k) && entry.suggestions[Number(k)-1];
      if (!board || hidden) return;
      void act([entry.item.id], { id: board.boardId, title: board.title });
    }
    e.preventDefault();
  };
  const denied = q.error instanceof ApiError && [401,403].includes(q.error.status);
  return <div ref={root} tabIndex={-1} className="mx-auto max-w-5xl space-y-3 pt-7 pb-32 outline-none" data-hotkey-boundary onKeyDown={shortcuts}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-3xl text-white">{hidden ? "Dismissed" : "Inbox"}{!!q.data?.pageInfo.total && <span className="text-gray-400"> {q.data.pageInfo.total}</span>}</h1>
      <button className={pill} onClick={switchView}>{hidden ? "Back to Inbox" : `Dismissed · ${q.data?.dismissed ?? "…"}`}</button>
    </header>
    {!!entries.length && !q.isPaused && !q.isError && <p className="hidden text-sm text-muted-foreground sm:block pointer-coarse:hidden">↑ ↓ Move · X Select · {hidden ? "D Restore" : "1–3 File · B Choose board · D Dismiss"} · U Undo</p>}
    <div className="sticky top-[84px] z-10 flex min-h-11 flex-wrap items-center gap-2 bg-page/95 text-sm text-white backdrop-blur">
      {!!entries.length && <button className={pill} onClick={() => select(selected.length ? [] : entries.map(e => e.item.id))}>{selected.length ? `Deselect ${selected.length}` : "Select all shown"}</button>}
      {!!selected.length && <>{!hidden && <button className={primary} onClick={() => choose(selected)}>Choose board</button>}<button className={pill} onClick={() => void act(selected)}>{hidden ? "Restore" : "Dismiss"}</button></>}
      {actions && <button aria-label={`Undo ${actions.label}`} className={pill} onClick={() => void undo()}><Undo2 className="size-4" />Undo<span className="max-w-48 truncate text-gray-400" role="status">{actions.label}</span></button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {denied ? <p role="alert">You don’t have access to Inbox. <Link className={pill} href="/">Back to library</Link></p>
      : q.isPaused || q.isError ? <p role="alert">Can’t reach Inbox. <button className={pill} onClick={() => void q.refetch()}>Retry</button></p>
      : !entries.length && <p className="py-16 text-center text-muted-foreground" role="status">{q.isFetching || working.length ? "Updating Inbox…" : hidden ? "No dismissed saves." : "No saves to sort. New saves without a board will appear here."}</p>}
    {entries.map(({ item, suggestions }) => <article key={item.id} data-inbox-row={item.id} tabIndex={0} aria-label={item.title} className="flex scroll-mt-44 items-center gap-2 rounded-grid border border-border p-2 text-sm text-white focus-visible:ring-2 focus-visible:ring-ring sm:gap-4">
      <button aria-label={`Select ${item.title}`} aria-pressed={selected.includes(item.id)} onClick={() => toggle(item.id)} className="grid size-11 shrink-0 place-items-center rounded-full bg-gray-900 aria-pressed:bg-white aria-pressed:text-black">{selected.includes(item.id) ? <Check className="size-4" /> : <Circle className="size-4 text-gray-400" />}</button>
      <Link aria-label={`Open ${item.title}`} href={`/i/${encodeURIComponent(item.id)}`} className="size-16 shrink-0 overflow-hidden rounded-grid bg-placeholder sm:size-20">{item.cover && <PreviewImg loading="lazy" decoding="async" src={mediaUrl(item.cover.media)} intrinsicWidth={item.cover.width} sizes="80px" fallbackWidth={160} alt="" className="size-full object-cover" />}</Link>
      <div className="min-w-0 flex-1 sm:flex sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 items-center justify-between"><h2 className="truncate text-base">{item.title || "Untitled"}</h2>
          {!hidden && <button aria-label={`Dismiss ${item.title}`} className="grid size-11 shrink-0 place-items-center sm:hidden" onClick={() => void act([item.id])}><X className="size-4" /></button>}
        </div>
        <div className="flex min-w-0 gap-1 overflow-x-auto overscroll-x-contain sm:justify-end-safe">
          {!hidden && suggestions.map((b,i) => <button key={b.boardId} className={primary + " max-w-40 shrink-0 max-sm:px-3"} onClick={() => void act([item.id], { id: b.boardId, title: b.title })}><kbd className="hidden text-xs opacity-70 sm:inline pointer-coarse:hidden">{i+1}</kbd><span className="truncate">{b.title}</span></button>)}
          {!hidden && <button className={pill + " shrink-0 max-sm:px-3"} onClick={() => choose([item.id])}>Choose board</button>}
          <button className={pill + " shrink-0" + (hidden ? "" : " max-sm:hidden")} onClick={() => void act([item.id])}>{hidden ? "Restore" : "Dismiss"}</button>
        </div>
      </div>
    </article>)}
    {q.data?.pageInfo.nextCursor && <p className="text-sm text-muted-foreground">Showing the first 100. More appear as you sort.</p>}
    {!!choosing.length && <Choose close={() => choose([])} file={board => void act(choosing, board)} />}
  </div>;
}

function Choose({ close, file }: { close: () => void; file: (board: { id: string; title: string }) => void }) {
  const [text, set] = useState(""), q = useUserBoards();
  const matches = q.data?.filter(b => b.title.toLowerCase().includes(text.toLowerCase()));
  return <Panel title="Choose board" close={close}>
    <div className="relative"><Search aria-hidden className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground" />
    <input data-autofocus className={field + " pl-10"} aria-label="Find a board" placeholder="Search boards by name" value={text} onChange={e => set(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && text.trim() && !e.nativeEvent.isComposing && e.keyCode !== 229 && matches?.[0]) file(matches[0]); }} /></div>
    {q.isPaused || q.isError ? <button className={pill} onClick={() => void q.refetch()}>Retry loading boards</button> : q.isPending ? <p>Loading…</p> : !matches?.length && <Link className={pill} href="/boards">No matches · Go to Boards</Link>}
    {matches?.map(b => <button key={b.id} className={pill + " w-full"} onClick={() => file(b)}>{b.title}</button>)}
  </Panel>;
}
