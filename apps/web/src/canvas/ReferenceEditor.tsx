import { type CanvasItemNode, type LayerNode, REFERENCE_NOTE_MAX, REFERENCE_ROLES, type ReferenceRole } from "@stash/schema";
import type { ReferencePatch } from "@stash/doc";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Pin, X } from "lucide-react";
import { Dialog, Tooltip } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { PreviewImg } from "@/lib/preview-img";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { fetchTrayPage } from "@/tray/query";
import { Button, focusRing, IconButton, Row } from "@/ui";
import { PANEL } from "./chrome";
import { nodeRect } from "./cull";
import { cacheFromSummary } from "./summary";
import { worldToScreen, type Size, type Viewport } from "./viewport";

const field = cn("inner-rim w-full rounded-row bg-field px-3 py-2 text-base text-white placeholder:text-muted-foreground sm:text-sm", focusRing);
const capital = (role: string) => role.charAt(0).toUpperCase() + role.slice(1);
type ReferenceNode = CanvasItemNode | LayerNode;
const referenceName = (node: ReferenceNode) => (node.type === "item" ? node.cache.title : node.name);

export function ReferencePin({ node, zoom, open }: { node: ReferenceNode; zoom: number; open?: (id: string) => void }) {
  const { referenceNote: note, referenceRole: role } = node;
  const small = Math.min(node.width * node.scaleX, node.height * node.scaleY) * zoom < 52, centre = small && node.type === "layer";
  return (
    <Tooltip.Provider delayDuration={160}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button aria-label={`Edit reference for ${referenceName(node)}`} tabIndex={open ? 0 : -1} onClick={() => open?.(node.id)}
            className={`absolute ${centre ? "top-1/2 left-1/2" : "top-0 left-0"} grid size-11 origin-top-left cursor-pointer place-items-center rounded-control ${open ? "" : "pointer-events-none"} ${focusRing}`}
            style={{ transform: `scale(${1 / zoom})${small ? " translate(-50%, -50%)" : ""}` }}>
            <span className={`grid ${small ? "size-4" : "size-7"} place-items-center rounded-control bg-surface text-white inner-rim`}><Pin aria-hidden className={small ? "size-2.5 fill-current" : "size-4 fill-current"} /></span>
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content side="top" sideOffset={2} collisionPadding={12} className="ui-tooltip inner-rim pointer-events-none max-w-64 rounded-row bg-raised px-3 py-2 text-xs text-white">
            {role && <div className="text-muted-foreground">{capital(role)}</div>}
            {note && <div className="line-clamp-6 whitespace-pre-wrap [overflow-wrap:anywhere]">{note}</div>}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

type Props = { node: ReferenceNode; vp: Viewport; size: Size; readOnly: boolean; replacing: boolean; close: () => void; save: (patch: ReferencePatch) => void; replace: (itemId: string, signal: AbortSignal) => Promise<void> };

export function ReferenceEditor({ node, vp, size, readOnly, replacing, close, save, replace }: Props) {
  const countId = useId(), nearLimit = REFERENCE_NOTE_MAX * 0.8;
  const initial = useRef(node).current, text = useRef<HTMLTextAreaElement>(null), keyboard = useKeyboardInset(true);
  const [note, setNote] = useState(initial.referenceNote ?? ""), [role, setRole] = useState<ReferenceRole | "">(initial.referenceRole ?? ""), [copyStatus, setCopyStatus] = useState("");
  const rect = nodeRect(node), edge = worldToScreen(vp, { x: rect.right, y: rect.top }), width = 340;
  const left = edge.x + 12 + width < size.width ? edge.x + 12 : vp.x + rect.left * vp.zoom - width - 12;
  const position = size.width < 640 ? { bottom: keyboard + 8, left: 8, right: 8 } : { width, left: Math.max(12, Math.min(left, size.width - width - 12)), top: Math.max(12, Math.min(edge.y, size.height - keyboard - 390)) };
  const changed = node.referenceNote !== initial.referenceNote || node.referenceRole !== initial.referenceRole;
  return (
    <Dialog.Root open onOpenChange={(on) => { if (!on) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-[rgb(var(--base-black)/0.3)]" onPointerDown={(e) => e.stopPropagation()} />
        <Dialog.Content data-hotkey-boundary onPointerDown={(e) => e.stopPropagation()} onOpenAutoFocus={(e) => { if (text.current && !readOnly) { e.preventDefault(); text.current.focus(); } }}
          style={{ ...position, maxHeight: Math.max(100, size.height - keyboard - 24) }} className={cn(PANEL, "fixed z-[61] overflow-y-auto overscroll-contain rounded-panel p-4 outline-none")}>
          <div className="mb-3 flex items-center gap-3 pl-1">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-sm2 font-medium text-white">{replacing ? "Replace item" : "Reference note"}</Dialog.Title>
              <Dialog.Description className="truncate text-xs text-muted-foreground">{referenceName(node)}</Dialog.Description>
            </div>
            <Dialog.Close asChild><IconButton label="Cancel" icon={X} /></Dialog.Close>
          </div>
          {replacing ? <ReplacementList replace={replace} current={node.itemId} /> : (
            <form onSubmit={(e) => { e.preventDefault(); if (!readOnly && !changed) save({ referenceNote: note, referenceRole: role || null }); }}>
              <textarea ref={text} className={cn(field, "block resize-none")} aria-label="Reference note" aria-describedby={note.length >= nearLimit ? countId : undefined} rows={4} placeholder="What should we use?" maxLength={REFERENCE_NOTE_MAX} readOnly={readOnly} value={note} onChange={(e) => { setNote(e.target.value); setCopyStatus(""); }} />
              {note.length >= nearLimit && <p id={countId} className="mt-1 text-right text-xs text-muted-foreground tabular-nums">{note.length} / {REFERENCE_NOTE_MAX}</p>}
              <label className="mt-3 flex items-center gap-4 pl-1 text-sm text-muted-foreground">Role
                <select className={cn(field, "min-h-control max-sm:min-h-11 pointer-coarse:min-h-11")} value={role} disabled={readOnly} onChange={(e) => setRole(e.target.value as ReferenceRole | "")}>
                  <option value="">No role</option>
                  {REFERENCE_ROLES.map((r) => <option key={r} value={r}>{capital(r)}</option>)}
                </select>
              </label>
              {changed ? (
                <div className="mt-4 text-sm">
                  <p role="alert">This reference changed. Reopen it to see the latest version.</p>
                  <Button variant="secondary" size="sm" className="mt-2" onClick={async () => {
                    try { await navigator.clipboard.writeText(note || role); setCopyStatus("Copied"); } catch { text.current?.select(); setCopyStatus("Copy the selected text manually."); }
                  }}>Copy draft</Button>
                  <span role="status" className="ml-2">{copyStatus}</span>
                </div>
              ) : readOnly ? <p className="mt-4 text-sm text-muted-foreground">Locked</p> : (
                <div className="mt-4 flex justify-between">
                  <Button variant="quiet" disabled={!node.referenceNote && !node.referenceRole && !note && !role} onClick={() => save({ referenceNote: null, referenceRole: null })}>Clear</Button>
                  <Button type="submit">Save</Button>
                </div>
              )}
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ReplacementList({ replace, current }: Pick<Props, "replace"> & { current: string }) {
  const [q, setQuery] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), pending = useRef<AbortController | null>(null);
  const items = useInfiniteQuery({
    queryKey: ["canvas-tray", { q }], queryFn: ({ pageParam, signal }) => fetchTrayPage({ q }, pageParam, signal), initialPageParam: null as string | null,
    getNextPageParam: (page, _, __, cursors) => (page.pageInfo.nextCursor && !cursors.includes(page.pageInfo.nextCursor) ? page.pageInfo.nextCursor : null),
  });
  useEffect(() => () => pending.current?.abort(), []);
  const choose = async (id: string) => {
    if (pending.current) return;
    const req = (pending.current = new AbortController()); setBusy(true);
    try { await replace(id, req.signal); } catch (e) { if (!req.signal.aborted) setError(e instanceof Error ? e.message : "Unable to replace this item."); }
    finally { pending.current = null; setBusy(false); }
  };
  return (
    <div>
      <input type="search" aria-label="Search replacements" placeholder="Search the library" className={cn(field, "h-control rounded-control px-4 max-sm:h-11 pointer-coarse:h-11")} value={q} onChange={(e) => setQuery(e.target.value)} />
      {error && <p role="alert" className="px-1 pt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-2 grid max-h-60 gap-1 overflow-y-auto p-0.5 text-sm">
        {items.isPending && <p role="status" className="p-2 text-muted-foreground">Loading…</p>}
        {items.isError && <div role="alert" className="flex items-center justify-between gap-2 p-2 text-destructive">Couldn’t load items.<Button variant="quiet" size="sm" busy={items.isFetching} onClick={() => void (items.isFetchNextPageError ? items.fetchNextPage() : items.refetch())}>Try again</Button></div>}
        {items.data?.pages[0]?.pageInfo.total === 0 && <p className="p-2 text-muted-foreground">No matches</p>}
        {items.data?.pages.map((page) => page.items.map((item) => {
          const cover = cacheFromSummary(item).cover;
          return (
            <Row key={item.id} onClick={() => void choose(item.id)} disabled={busy || current === item.id} className="px-1 text-sm focus-visible:-outline-offset-2 disabled:opacity-40">
              {cover && <PreviewImg alt="" src={cover} sizes="40px" fallbackWidth={160} className="size-10 shrink-0 rounded-media object-cover" />}
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="pr-2 text-xs text-muted-foreground">{item.kind}</span>
            </Row>
          );
        }))}
        {items.hasNextPage && <Button variant="quiet" size="sm" busy={items.isFetchingNextPage} onClick={() => void items.fetchNextPage()}>Load more</Button>}
      </div>
    </div>
  );
}
