"use client";
import { appPath, InboxPageSchema, mediaUrl, type InboxPage } from "@stash/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Circle, RotateCcw, Search, Undo2, X } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction, type KeyboardEvent } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { PreviewImg } from "@/lib/preview-img";
import { Button, control, focusRing, IconButton, Row, Tooltip } from "@/ui";
import { api, ApiError, call } from "./api-client";
import { DraftActions } from "@/agent-ui/DraftActions";
import { boardInput } from "./BoardActions";
import { Panel } from "./Panel";
import { useInvalidateLibrary, useUserBoards } from "./queries";

const load = (limit: number, dismissed: boolean, signal: AbortSignal) =>
  call(appPath(`/api/inbox?limit=${limit}${dismissed ? "&dismissed=1" : ""}`), InboxPageSchema, { signal });

export function InboxCount() {
  const q = useQuery({ queryKey: ["inbox","count"], queryFn: ({ signal }) => call(appPath("/api/inbox?count=1"), InboxPageSchema, { signal }), retry: false, refetchInterval: 60000 });
  if (q.data?.pageInfo.total === 0) return null;
  return <span className="text-xs tabular-nums text-gray-400">{q.data?.pageInfo.total ?? (q.isError ? "–" : "…")}</span>;
}

const verbFor = (hidden: boolean) => hidden ? "Restore" : "Dismiss";
type Action = { label: string; undo: () => Promise<unknown> };
const change = (itemIds: string[], restore: boolean) => call(restore ? appPath("/api/inbox/undismiss") : appPath("/api/inbox/dismiss"),
  z.object({ restored: z.array(z.string()).optional(), dismissed: z.array(z.string()).optional() }), { method: "POST", body: JSON.stringify({ itemIds }) });

/** `first` is the queue as the server rendered it: the page paints its saves before any script has asked for them. */
export function Inbox({ first }: { first?: InboxPage }) {
  const [view, show] = useState<"inbox" | "dismissed">(), hidden = view === "dismissed";
  const [history, remember] = useState<Action[]>([]);
  return <Queue history={history} remember={remember} key={String(hidden)} first={hidden ? undefined : first} hidden={hidden} switched={!!view} switchView={() => show(hidden ? "inbox" : "dismissed")} />;
}

function Queue({ first, hidden, switched, switchView, history, remember }: { first?: InboxPage; hidden: boolean; switched: boolean; switchView: () => void; history: Action[]; remember: Dispatch<SetStateAction<Action[]>> }) {
  const client = useQueryClient(), invalidate = useInvalidateLibrary();
  const key = ["inbox", hidden];
  const q = useQuery({ queryKey: key, queryFn: ({ signal }) => load(100, hidden, signal), initialData: first, retry: false, staleTime: 0 });
  const [marked, select] = useState<string[]>([]), [choosing, choose] = useState<string[]>([]);
  const [working, setWorking] = useState<string[]>([]), [notice, inform] = useState(""), [error, fail] = useState("");
  const root = useRef<HTMLDivElement>(null), next = useRef<number | null>(null), all = useRef<HTMLButtonElement>(null);
  const denied = q.error instanceof ApiError && [401,403].includes(q.error.status);
  // Access taken away since the queue was read: show none of what was held.
  const data = denied ? undefined : q.data;
  const entries = (data?.entries ?? []).filter(e => !working.includes(e.item.id));
  const selected = marked.filter(id => entries.some(e => e.item.id === id));
  const actions = history.at(-1);
  useEffect(() => {
    if (next.current === null) return;
    const rows = root.current?.querySelectorAll<HTMLElement>("[data-inbox-row]");
    (rows?.[Math.min(next.current, rows.length - 1)] ?? root.current)?.focus();
    next.current = null;
  });
  const act = async (ids: string[], board?: BoardRef) => {
    if (!ids.length || ids.some(id => working.includes(id))) return;
    next.current = Math.max(0, entries.findIndex(e => ids.includes(e.item.id)));
    choose([]); select(s => s.filter(id => !ids.includes(id))); fail(""); inform(""); setWorking(w => [...w, ...ids]);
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
    if (!document.activeElement?.closest("[data-inbox-row]")) next.current = 0;
    remember(h => h.slice(0,-1)); fail("");
    try { await actions.undo(); invalidate(); next.current = 0; }
    catch { remember(h => [...h, actions]); fail("Couldn’t undo that change. Try again."); }
  };
  const toggle = (id: string) => select(s => s.includes(id) ? s.filter(x => x !== id) : [...s, id]);
  const latest = useRef({ act, toggle });
  useLayoutEffect(() => { latest.current = { act, toggle }; });
  const [run] = useState<Run>(() => ({ act: (ids, board) => void latest.current.act(ids, board), toggle: id => latest.current.toggle(id), choose }));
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
    else if (k === "escape") { select([]); if (!row) all.current?.focus(); }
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
  const offline = q.isPaused || q.isError, verb = verbFor(hidden);
  return <div ref={root} tabIndex={-1} className="mx-auto max-w-5xl space-y-stack pt-7 pb-32 text-sm text-white outline-none" data-hotkey-boundary onKeyDown={shortcuts}>
    <header className="flex flex-wrap items-center justify-between gap-float">
      <h1 className="text-3xl">{hidden ? "Dismissed" : "Inbox"}{!!data?.pageInfo.total && <span className="text-muted-foreground"> {data.pageInfo.total}</span>}</h1>
      <Button variant="quiet" className="-mr-4" autoFocus={switched} onClick={switchView}>{hidden ? "Back to Inbox" : `Dismissed · ${data?.dismissed ?? "…"}`}</Button>
    </header>
    <div className="inbox-actions sticky z-10 flex flex-wrap items-center gap-float bg-page/95 py-1 backdrop-blur">
      {!!entries.length && <Tooltip label="Clear selection" shortcut={selected.length ? "Escape" : undefined} muted={!selected.length}>
        <Button ref={all} variant="quiet" className="-ml-4" onClick={() => select(selected.length ? [] : entries.map(e => e.item.id))}>{selected.length ? `Deselect ${selected.length}` : "Select all shown"}</Button>
      </Tooltip>}
      {!!selected.length && <>
        {!hidden && <Tooltip label="Choose board" shortcut="B"><Button onClick={() => choose(selected)}>Choose board</Button></Tooltip>}
        <Tooltip label={verb} shortcut="D"><Button variant="secondary" onClick={() => void act(selected)}>{verb}</Button></Tooltip>
      </>}
      <div className="ml-auto flex min-w-0 items-center gap-float text-muted-foreground">
        <span role="status" className="max-w-48 truncate">{actions?.label}</span>
        {actions ? <Tooltip label="Undo" shortcut="U"><Button variant="secondary" icon={Undo2} aria-label={`Undo ${actions.label}`} onClick={() => void undo()}>Undo</Button></Tooltip>
          : !!entries.length && !offline && <span className="max-sm:hidden pointer-coarse:hidden">↑ ↓ Move</span>}
      </div>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {denied || offline ? <div role="alert" className="grid justify-items-center gap-stack py-16 text-center text-sm2 text-muted-foreground">
      {denied ? <>You don’t have access to Inbox.<Link className={control("secondary", "md")} href="/">Back to library</Link></>
        : <>Can’t reach Inbox.<Button variant="secondary" onClick={() => { next.current = 0; void q.refetch(); }}>Retry</Button></>}
    </div> : !entries.length && <p className="py-16 text-center text-sm2 text-muted-foreground" role="status">{q.isFetching || working.length ? "Updating Inbox…" : hidden ? "No dismissed saves." : "No saves to sort."}</p>}
    {entries.map(e => <Entry key={e.item.id} item={e.item} suggestions={e.suggestions} unsaved={e.unsaved} on={selected.includes(e.item.id)} hidden={hidden} run={run} />)}
    {data?.pageInfo.nextCursor && <p className="text-muted-foreground">Showing the first 100. More appear as you sort.</p>}
    {!!choosing.length && <Choose suggested={choosing.length === 1 ? entries.find(e => e.item.id === choosing[0])?.suggestions.map(b => b.boardId) : undefined}
      close={() => choose([])} file={board => void act(choosing, board)} />}
  </div>;
}

type BoardRef = { id: string; title: string };
type Run = { act: (ids: string[], board?: BoardRef) => void; toggle: (id: string) => void; choose: (ids: string[]) => void };
type EntryProps = InboxPage["entries"][number] & { on: boolean; hidden: boolean; run: Run };
const Entry = memo(function Entry({ item, suggestions, unsaved, on, hidden, run }: EntryProps) {
  // Saving takes its button away: keep the keyboard on this row.
  const row = useRef<HTMLElement>(null), was = useRef(unsaved);
  useEffect(() => { if (was.current && !unsaved && document.activeElement === document.body) row.current?.focus({ preventScroll: true }); was.current = unsaved; }, [unsaved]);
  const verb = verbFor(hidden);
  return <article ref={row} data-inbox-row={item.id} tabIndex={0} aria-label={item.title}
    className={cn("grid scroll-mt-44 grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-x-float rounded-card p-1 hover:bg-surface sm:grid-cols-[auto_auto_minmax(10rem,1fr)_auto_auto] sm:gap-x-stack", focusRing, on && "bg-surface")}>
    <IconButton size="lg" label={`Select ${item.title}`} shortcut="X" pressed={on} icon={on ? Check : Circle} className="max-sm:row-span-2" onClick={() => run.toggle(item.id)} />
    <Link aria-label={`Open ${item.title}`} href={`/i/${encodeURIComponent(item.id)}`} className={cn("size-16 overflow-hidden rounded-row bg-placeholder max-sm:row-span-2 sm:size-20", focusRing)}>{item.cover && <PreviewImg loading="lazy" decoding="async" src={mediaUrl(item.cover.media)} intrinsicWidth={item.cover.width} sizes="80px" fallbackWidth={160} alt="" className="size-full object-cover" />}</Link>
    <div className="min-w-0"><h2 className="truncate text-sm2">{item.title || "Untitled"}</h2>{unsaved && <p className="truncate text-xs text-muted-foreground">Not in your library yet</p>}</div>
    <div className="flex min-w-0 items-center gap-1 max-sm:col-span-2 max-sm:col-start-3 max-sm:row-start-2 sm:justify-end">
      {unsaved && <DraftActions itemIds={[item.id]} size="md" />}
      {!hidden && suggestions.map((b,i) => <Button key={b.boardId} variant={i ? "quiet" : "secondary"} aria-keyshortcuts={String(i+1)}
        className={cn("max-w-40 min-w-0 shrink max-sm:px-3", (i || unsaved) && "max-lg:hidden")} onClick={() => run.act([item.id], { id: b.boardId, title: b.title })}>
        <kbd aria-hidden className="text-xs text-muted-foreground max-sm:hidden pointer-coarse:hidden">{i+1}</kbd><span className="truncate">{b.title}</span>
      </Button>)}
      {!hidden && <Tooltip label="Choose board" shortcut="B"><Button variant={suggestions.length ? "quiet" : "secondary"} className="max-sm:px-3" onClick={() => run.choose([item.id])}>Choose board</Button></Tooltip>}
    </div>
    <IconButton size="lg" label={`${verb} ${item.title}`} shortcut="D" icon={hidden ? RotateCcw : X} className="max-sm:col-start-4 max-sm:row-start-1" onClick={() => run.act([item.id])} />
  </article>;
});

function Choose({ suggested = [], close, file }: { suggested?: string[]; close: () => void; file: (board: BoardRef) => void }) {
  const [text, set] = useState(""), q = useUserBoards();
  const rank = (id: string) => suggested.includes(id) ? suggested.indexOf(id) : suggested.length;
  const matches = q.data?.filter(b => b.title.toLowerCase().includes(text.toLowerCase())).sort((a, b) => rank(a.id) - rank(b.id));
  return <Panel title="Choose board" close={close}>
    <div className="relative"><Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
    <input data-autofocus className={cn(boardInput, "pl-10")} aria-label="Find a board" placeholder="Search boards" value={text} onChange={e => set(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && text.trim() && !e.nativeEvent.isComposing && e.keyCode !== 229 && matches?.[0]) file(matches[0]); }} /></div>
    {q.isPaused || q.isError ? <Button variant="secondary" onClick={() => void q.refetch()}>Retry loading boards</Button> : q.isPending ? <p>Loading…</p> : !matches?.length && <Link className={control("secondary", "md")} href="/boards">No matches · Go to Boards</Link>}
    {!!matches?.length && <div>{matches.map(b => <Row key={b.id} onClick={() => file(b)}>{b.title}</Row>)}</div>}
  </Panel>;
}
