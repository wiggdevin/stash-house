"use client";
import { appPath, ITEM_KINDS, mediaUrl, REFERENCE_TYPES, SemanticSearchResponseSchema, SmartBoardResponseSchema, SmartRuleSchema, type SmartRule } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderPlus, Pin, PinOff, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Button, Field, focusRing, IconButton, Tooltip } from "@/ui";
import { cn } from "@/lib/cn";
import { PreviewImg } from "@/lib/preview-img";
import { api, ApiError, call, itemsUrl, type ItemsQuery } from "../api-client";
import { Panel } from "../Panel";
import { useInvalidateLibrary } from "../queries";
import { showToast } from "../Toast";

const path = (id?: string) => id ? appPath(`/api/boards/${encodeURIComponent(id)}/smart`) : appPath("/api/boards/smart");
const smart = (id: string) => ({ queryKey: ["smart", id], queryFn: ({ signal }: { signal: AbortSignal }) => call(path(id), SmartBoardResponseSchema, { signal }), retry: false });
const failure = (e: unknown) => e instanceof ApiError && e.status === 403 ? "You don’t have permission to do that." : "Couldn’t update the board. Check your connection and try again.";
export function searchRule(query: ItemsQuery) {
  if (query.board || query.favorite || query.tab || query.colors || query.imageQueryId || query.similarTo) return null;
  const result = SmartRuleSchema.safeParse({
    q: query.q, kinds: query.kind ? [query.kind] : query.kinds?.split(","), sources: query.sources?.split(","), type: query.type, nearColor: query.nearColor,
  });
  return result.success ? result.data : null;
}

function useSaveRule(id?: string) {
  const router = useRouter(), client = useQueryClient(), invalidate = useInvalidateLibrary();
  return useMutation({
    networkMode: "always",
    mutationFn: ({ title, rule }: { title: string; rule: SmartRule }) => call(path(id), SmartBoardResponseSchema, { method: id ? "PATCH" : "POST", body: JSON.stringify(id ? { rule } : { title, rule }) }),
    onSuccess: result => {
      client.setQueryData(smart(result.board.id).queryKey, result);
      invalidate();
      if (id) router.refresh();
      else router.push(appPath("/b/" + encodeURIComponent(result.board.id)));
    },
  });
}

export function KeepSearch({ query }: { query: ItemsQuery }) {
  const save = useSaveRule(), rule = searchRule(query);
  if (!rule) return null;
  const title = (rule.q || rule.type || rule.kinds?.join(", ") || rule.sources?.join(", ") || "#" + rule.nearColor).slice(0,200);
  return <>
    <Button variant="secondary" size="sm" icon={FolderPlus} aria-label="Keep this as a smart board"
      busy={save.isPending} onClick={() => save.mutate({ title, rule })}>Smart board</Button>
    {save.error && <p role="alert" className="basis-full text-sm text-destructive">{failure(save.error)}</p>}
  </>;
}

export function SmartRule({ id, open, close }: { id?: string; open: boolean; close: () => void }) {
  const current = useQuery({ ...smart(id ?? ""), enabled: !!id });
  return <>
    {current.data?.semantic === "pending" && <p role="status" className="col-span-full text-xs text-muted-foreground">Still looking for matches…</p>}
    {open && <Panel title={id ? "Edit rule" : "New smart board"} close={close}>
      {id && !current.data ? current.isPaused || current.isError ? <Button variant="secondary" onClick={() => void current.refetch()}>Retry loading rule</Button> : <p role="status">Loading…</p>
        : <Editor id={id} initial={current.data?.rule ?? {}} close={close} />}
    </Panel>}
  </>;
}

const list = (v: string) => {
  const parts = v.split(",").map(x => x.trim()).filter(Boolean);
  return parts.length ? parts : undefined;
};
function Editor({ id, initial, close }: { id?: string; initial: SmartRule; close: () => void }) {
  const [title, name] = useState(""), [rule, change] = useState(initial);
  const [tags, setTags] = useState(initial.tags?.join(", ") ?? ""), [sources, setSources] = useState(initial.sources?.join(", ") ?? "");
  const save = useSaveRule(id);
  const parsed = SmartRuleSchema.safeParse({ ...rule, tags: list(tags), sources: list(sources) });
  const key = parsed.success ? JSON.stringify(parsed.data) : "";
  const [settled, set] = useState("");
  useEffect(() => { const t = setTimeout(() => set(key), 300); return () => clearTimeout(t); }, [key]);
  const preview = useQuery({
    queryKey: ["rule-preview", key], enabled: !!key && settled === key, retry: false,
    queryFn: async ({ signal }) => {
      const r = SmartRuleSchema.parse(JSON.parse(key));
      const query = { q: r.q ?? r.semantic, kinds: r.kinds?.join(","), sources: r.sources?.join(","), type: r.type, nearColor: r.nearColor, limit: 6 };
      const words = await api.items(query, null, signal);
      const more = r.semantic && !r.q && !r.nearColor ? await call(itemsUrl(query, null, true), SemanticSearchResponseSchema, { signal }) : null;
      const unique = new Map([...words.items, ...(more?.items ?? [])].map(item => [item.id, item]));
      const partial = !!more && (words.pageInfo.total > words.items.length || more.pageInfo.total > more.items.length);
      return { count: Math.max(unique.size, words.pageInfo.total, more?.pageInfo.total ?? 0), partial, items: [...unique.values()].slice(0,6) };
    },
  });
  const approximate = !!(list(tags) || rule.date || (rule.semantic && (rule.q || rule.nearColor)));
  return <form className="space-y-stack" onSubmit={e => {
    e.preventDefault();
    if (parsed.success && (id || title.trim()) && !save.isPending) save.mutate({ title, rule: parsed.data }, { onSuccess: close });
  }}>
    {!id && <Field data-autofocus label="Board name" value={title} maxLength={200} onChange={e => name(e.target.value)} />}
    <Field label="Contains words" value={rule.q ?? ""} onChange={e => change({ ...rule, q: e.target.value || undefined })} />
    <Field label="Looks or feels like" value={rule.semantic ?? ""} onChange={e => change({ ...rule, semantic: e.target.value || undefined })} />
    <div className="grid grid-cols-2 gap-stack">
      <Field as="select" label="Kind" value={rule.kinds?.join(",") ?? ""} onChange={e => change({ ...rule, kinds: e.target.value ? ITEM_KINDS.filter(k => e.target.value.split(",").includes(k)) : undefined })}>
        <option value="">Any kind</option>{(initial.kinds?.length ?? 0)>1 && <option>{initial.kinds?.join(",")}</option>}{ITEM_KINDS.map(k => <option key={k} value={k}>{k.replaceAll("-"," ")}</option>)}</Field>
      <Field as="select" label="Type" value={rule.type ?? ""} onChange={e => change({ ...rule, type: REFERENCE_TYPES.find(t => t === e.target.value) })}><option value="">Any type</option>{REFERENCE_TYPES.map(t => <option key={t}>{t}</option>)}</Field>
      <Field label="Colour" placeholder="Hex" value={rule.nearColor ?? ""} onChange={e => change({ ...rule, nearColor: e.target.value || undefined })} />
      <Field label="Sources" placeholder="Any source" value={sources} onChange={e => setSources(e.target.value)} />
    </div>
    <details open={!!initial.tags || !!initial.date} className="space-y-stack"><summary className={cn("cursor-pointer rounded-row py-3 text-muted-foreground", focusRing)}>Tags and dates</summary>
      <Field label="Tags, separated by commas" value={tags} onChange={e => setTags(e.target.value)} />
      <div className="grid grid-cols-2 gap-stack">{(["from","to"] as const).map(k => <Field key={k} label={k === "from" ? "Added from" : "Until"} type="date" value={rule.date?.[k] ?? ""} onChange={e => {
        const date = { ...rule.date, [k]: e.target.value || undefined };
        change({ ...rule, date: date.from || date.to ? date : undefined });
      }} />)}</div>
    </details>
    <p aria-live="polite" className="text-muted-foreground">{!key ? "Add a valid rule to see matches." : preview.isError || preview.isPaused ? "Preview unavailable." : !preview.data ? "Looking…" : `${preview.data.partial ? "At least " : ""}${preview.data.count} ${preview.data.count === 1 ? "match" : "matches"}${approximate ? " before extra rules" : ""}${id ? " · Pinned and hidden items can change this count" : ""}`}</p>
    <div className="flex gap-1">{preview.data?.items.map(item => item.cover && <PreviewImg key={item.id} loading="lazy" decoding="async" src={mediaUrl(item.cover.media)} intrinsicWidth={item.cover.width} sizes="96px" fallbackWidth={160} alt={item.title} className="aspect-square w-[15%] rounded-row object-cover" />)}</div>
    {save.error && <p role="alert" className="text-destructive">{failure(save.error)}</p>}
    <Button type="submit" size="lg" className="w-full text-sm" disabled={!key || (!id && !title.trim()) || save.isPending}>{save.isPending ? "Saving…" : id ? "Save rule" : "Create smart board"}</Button>
  </form>;
}

const Picks = createContext<{ pins: string[]; pending: boolean; pick: (itemId: string, mode: "pin" | "exclude" | null) => void } | null>(null);
export function SmartPicks({ id, children }: { id: string; children: ReactNode }) {
  const board = useQuery(smart(id)), client = useQueryClient(), invalidate = useInvalidateLibrary(), router = useRouter();
  const update = useMutation({
    mutationFn: (body: { itemId: string; mode: "pin" | "exclude" | null }) => call(path(id) + "/picks", SmartBoardResponseSchema, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: (data, { itemId, mode }) => {
      client.setQueryData(smart(id).queryKey, data); invalidate(); router.refresh();
      if (mode === "exclude") showToast({ message: "Excluded from this board", action: { label: "Undo", run: () => update.mutate({ itemId, mode: board.data?.pins.includes(itemId) ? "pin" : null }) } });
    },
    onError: e => showToast({ message: failure(e), tone: "error" }),
  });
  return <Picks.Provider value={board.data ? { pins: board.data.pins, pending: update.isPending, pick: (itemId, mode) => update.mutate({ itemId, mode }) } : null}>{children}</Picks.Provider>;
}
export function PickButtons({ id, inline }: { id: string; inline?: boolean }) {
  const c = useContext(Picks);
  if (!c) return null;
  const pinned = c.pins.includes(id);
  return <div className={inline ? "flex" : `absolute right-0 bottom-0 flex rounded-control bg-gray-950/90 text-white group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 ${pinned ? "" : "opacity-0"}`}>
    <Tooltip label={pinned ? "Unpin" : "Pin"}>
      <Button variant="quiet" size="lg" className="ui-icon p-0" aria-label={pinned ? "Unpin" : "Pin"} disabled={c.pending} onClick={() => c.pick(id, pinned ? null : "pin")}>
        <Pin aria-hidden className={cn("size-4", pinned && "group-hover:hidden group-focus-within:hidden")} />
        {pinned && <PinOff aria-hidden className="hidden size-4 group-hover:block group-focus-within:block" />}
      </Button>
    </Tooltip>
    <IconButton size="lg" label="Exclude from board" icon={X} disabled={c.pending} onClick={() => c.pick(id, "exclude")} />
  </div>;
}
