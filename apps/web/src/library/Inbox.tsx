"use client";
import { appPath, InboxPageSchema, mediaUrl, type InboxPage } from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Circle, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { api, ApiError, call } from "./api-client";
import { field, Panel, pill, primary } from "./Panel";
import { useInvalidateLibrary, useUserBoards } from "./queries";

const load = (limit: number, dismissed: boolean, signal: AbortSignal) =>
  call(appPath(`/api/inbox?limit=${limit}${dismissed ? "&dismissed=1" : ""}`), InboxPageSchema, { signal });

export function InboxCount() {
  const q = useQuery({ queryKey: ["inbox","count"], queryFn: ({ signal }) => load(1, false, signal), retry: false, refetchInterval: 60000 });
  return <span className="text-xs tabular-nums text-gray-400">{q.data?.pageInfo.total ?? (q.isError ? "–" : "…")}</span>;
}

type Action = { label: string; undo: () => Promise<unknown> };
const change = (itemIds: string[], restore: boolean) => call(restore ? appPath("/api/inbox/undismiss") : appPath("/api/inbox/dismiss"),
  z.object({ restored: z.array(z.string()).optional(), dismissed: z.array(z.string()).optional() }), { method: "POST", body: JSON.stringify({ itemIds }) });

export function Inbox() {
  const [hidden, showHidden] = useState(false);
  return <Queue key={String(hidden)} hidden={hidden} switchView={() => showHidden(!hidden)} />;
}

function Queue({ hidden, switchView }: { hidden: boolean; switchView: () => void }) {
  const client = useQueryClient(), invalidate = useInvalidateLibrary();
  const key = ["inbox", hidden];
  const q = useQuery({ queryKey: key, queryFn: ({ signal }) => load(100, hidden, signal), retry: false, staleTime: 0 });
  const [selected, select] = useState<string[]>([]), [choosing, choose] = useState<string[]>([]);
  const [working, setWorking] = useState<string[]>([]), [history, remember] = useState<Action[]>([]), [error, fail] = useState("");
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
    choose([]); select([]); fail(""); setWorking(w => [...w, ...ids]);
    try {
      let action: Action;
      if (board) {
        const saves = await api.save(board.id, ids);
        action = { label: "Saved to " + board.title, undo: () => api.removeSaves(saves.map(s => s.id)) };
      } else {
        const changed = await change(ids, hidden);
        const done = changed.dismissed ?? changed.restored ?? [];
        action = { label: hidden ? "Back in Inbox" : "Dismissed", undo: () => change(done, !hidden) };
      }
      remember(h => [...h, action]);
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
  return <div ref={root} tabIndex={-1} className="mx-auto max-w-5xl space-y-4 pt-7 pb-24 outline-none" data-hotkey-boundary
    onKeyDown={e => {
      if (choosing.length || e.altKey || e.metaKey || e.ctrlKey || e.repeat) return;
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-inbox-row]");
      const index = entries.findIndex(x => x.item.id === row?.dataset.inboxRow), entry = entries[index] ?? entries[0];
      const k = e.key.toLowerCase();
      if (k === "u") void undo();
      else if (k === "escape") select([]);
      else if (!entry) return;
      else if (k === "arrowdown" || k === "arrowup") root.current?.querySelectorAll<HTMLElement>("[data-inbox-row]")[Math.max(0, index + (k === "arrowdown" ? 1 : -1))]?.focus();
      else if (k === "x") toggle(entry.item.id);
      else if (k === "d") void act(selected.length ? selected : [entry.item.id]);
      else if (k === "b" && !hidden) choose(selected.length ? selected : [entry.item.id]);
      else if (/^[123]$/.test(k) && entry.suggestions[+k-1]) {
        const b = entry.suggestions[+k-1]!;
        void act([entry.item.id], { id: b.boardId, title: b.title });
      } else return;
      e.preventDefault();
    }}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-3xl text-white">{hidden ? "Dismissed" : "Inbox"} <span className="text-gray-400">{q.data?.pageInfo.total}</span></h1>
      <button className={pill} onClick={switchView}>{hidden ? "Back to Inbox" : `Dismissed · ${q.data?.dismissed ?? "…"}`}</button>
    </header>
    <p className="hidden text-sm text-muted-foreground sm:block">↑ ↓ Move · X Select · {hidden ? "D Restore" : "1–3 File · B Choose board · D Dismiss"} · U Undo</p>
    <div className="sticky top-[84px] z-10 flex min-h-11 flex-wrap items-center gap-2 bg-page/95 text-sm text-white backdrop-blur">
      {!!entries.length && <button className={pill} onClick={() => select(selected.length ? [] : entries.map(e => e.item.id))}>{selected.length ? `Clear · ${selected.length}` : "Select all shown"}</button>}
      {!!selected.length && <>{!hidden && <button className={primary} onClick={() => choose(selected)}>Choose board</button>}<button className={pill} onClick={() => void act(selected)}>{hidden ? "Restore" : "Dismiss"}</button></>}
      {actions && <button className={pill} onClick={() => void undo()}><Undo2 className="size-4" />Undo<span className="max-w-48 truncate text-gray-400" role="status">{actions.label}</span></button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {q.isPaused || q.isError ? <p role="alert">{q.error instanceof ApiError && q.error.status === 403 ? "You don’t have access to Inbox." : "Can’t reach Inbox."} <button className={pill} onClick={() => void q.refetch()}>Retry</button></p>
      : !entries.length && <p className="py-16 text-center text-muted-foreground" role="status">{q.isFetching || working.length ? "Updating Inbox…" : hidden ? "No dismissed saves." : "No saves to sort. New saves without a board will appear here."}</p>}
    {entries.map(({ item, suggestions }) => <article key={item.id} data-inbox-row={item.id} tabIndex={0} aria-label={item.title} className="flex scroll-mt-44 items-center gap-2 rounded-grid border border-border p-2 text-sm text-white focus-visible:ring-2 focus-visible:ring-ring sm:gap-4">
      <button aria-label={`Select ${item.title}`} aria-pressed={selected.includes(item.id)} onClick={() => toggle(item.id)} className="grid size-11 shrink-0 place-items-center rounded-full bg-gray-900 aria-pressed:bg-white aria-pressed:text-black">{selected.includes(item.id) ? <Check className="size-4" /> : <Circle className="size-4 text-gray-400" />}</button>
      <Link aria-label={`Open ${item.title}`} href={`/i/${encodeURIComponent(item.id)}`} className="size-20 shrink-0 overflow-hidden rounded-grid bg-placeholder sm:size-28">{item.cover && <ScopedImg src={mediaUrl(item.cover.media)} alt="" className="size-full object-cover" />}</Link>
      <div className="min-w-0 flex-1 space-y-2"><h2 className="truncate text-base">{item.title || "Untitled"}</h2>
        <div className="flex flex-wrap gap-1">
          {suggestions.map((b,i) => <button key={b.boardId} className={primary + " max-w-full"} onClick={() => void act([item.id], { id: b.boardId, title: b.title })}><kbd className="text-xs opacity-70">{i+1}</kbd><span className="truncate">{b.title}</span></button>)}
          {!hidden && <button className={pill} onClick={() => choose([item.id])}>Choose board</button>}
          <button className={pill} onClick={() => void act([item.id])}>{hidden ? "Restore" : "Dismiss"}</button>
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
    <input data-autofocus className={field} aria-label="Find a board" value={text} onChange={e => set(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && matches?.[0]) file(matches[0]); }} />
    {q.isPaused || q.isError ? <button className={pill} onClick={() => void q.refetch()}>Retry loading boards</button> : q.isPending ? <p>Loading…</p> : !matches?.length && <Link className={pill} href="/boards">No matches · Create a board</Link>}
    {matches?.map(b => <button key={b.id} className={pill + " w-full"} onClick={() => file(b)}>{b.title}</button>)}
  </Panel>;
}
