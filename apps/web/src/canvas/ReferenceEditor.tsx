import { type CanvasItemNode, type LayerNode, REFERENCE_NOTE_MAX, REFERENCE_ROLES, type ReferenceRole } from "@stash/schema";
import type { ReferencePatch } from "@stash/doc";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Pin, X } from "lucide-react";
import { Dialog, Tooltip } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { fetchTrayPage } from "@/tray/query";
import { nodeRect } from "./cull";
import { cacheFromSummary } from "./summary";
import { worldToScreen, type Size, type Viewport } from "./viewport";

const focus = "outline-none focus-visible:ring-2 focus-visible:ring-gray-300";
const control = `min-h-11 sm:min-h-9 pointer-coarse:min-h-11 rounded-full px-4 text-sm font-medium ${focus}`;
const field = `w-full rounded-xl border border-white/[.06] bg-gray-900 p-3 text-base sm:text-sm ${focus}`;
const capital = (role: string) => role.charAt(0).toUpperCase() + role.slice(1);

type ReferenceNode = CanvasItemNode | LayerNode;
const referenceName = (node: ReferenceNode) => node.type === "item" ? node.cache.title : node.name;

export function ReferencePin({ node, zoom, open }: { node: ReferenceNode; zoom: number; open?: (id: string) => void }) {
  const { referenceNote: note, referenceRole: role } = node;
  const small = Math.min(node.width * node.scaleX, node.height * node.scaleY) * zoom < 52;
  // Tiny layers clip their children, so centre the pin inside the layer.
  const centre = small && node.type === "layer";
  return (
    <Tooltip.Provider delayDuration={160}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button
            aria-label={`Edit reference for ${referenceName(node)}`}
            tabIndex={open ? 0 : -1}
            onClick={() => open?.(node.id)}
            className={`absolute ${centre ? "top-1/2 left-1/2" : "top-0 left-0"} grid size-11 origin-top-left cursor-pointer place-items-center rounded-full ${open ? "" : "pointer-events-none"} ${focus}`}
            style={{ transform: `scale(${1 / zoom})${small ? " translate(-50%, -50%)" : ""}` }}
          >
            <span className={`grid ${small ? "size-4" : "size-7"} place-items-center rounded-full bg-gray-950 text-white shadow-md ring-1 ring-white/20`}>
              <Pin aria-hidden className={small ? "size-2.5 fill-current" : "size-4 fill-current"} />
            </span>
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content side="top" sideOffset={2} collisionPadding={12}
            className="pointer-events-none z-50 max-w-64 rounded-xl border border-white/10 bg-gray-950 p-3 text-sm text-white shadow-xl">
            {role && <div className="text-xs font-medium text-muted-foreground">{capital(role)}</div>}
            {note && <div className="line-clamp-6 whitespace-pre-wrap [overflow-wrap:anywhere]">{note}</div>}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

type Props = {
  node: ReferenceNode;
  vp: Viewport;
  size: Size;
  readOnly: boolean;
  replacing: boolean;
  close: () => void;
  save: (patch: ReferencePatch) => void;
  replace: (itemId: string, signal: AbortSignal) => Promise<void>;
};

export function ReferenceEditor({ node, vp, size, readOnly, replacing, close, save, replace }: Props) {
  const initial = useRef(node).current;
  const [note, setNote] = useState(initial.referenceNote ?? "");
  const [role, setRole] = useState<ReferenceRole | "">(initial.referenceRole ?? "");
  const [copyStatus, setCopyStatus] = useState("");
  const keyboard = useKeyboardInset(true);
  const rect = nodeRect(node);
  const edge = worldToScreen(vp, { x: rect.right, y: rect.top });
  const width = 340;
  const left = edge.x + 12 + width < size.width ? edge.x + 12 : vp.x + rect.left * vp.zoom - width - 12;
  const mobile = size.width < 640;
  const position = mobile ? { bottom: keyboard + 8, left: 8, right: 8 } : {
    width, left: Math.max(12, Math.min(left, size.width - width - 12)),
    top: Math.max(12, Math.min(edge.y, size.height - keyboard - 390)),
  };
  const changed = node.referenceNote !== initial.referenceNote || node.referenceRole !== initial.referenceRole;
  const text = useRef<HTMLTextAreaElement>(null);
  return (
    <Dialog.Root open onOpenChange={(on) => { if (!on) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/30" onPointerDown={(e) => e.stopPropagation()} />
        <Dialog.Content data-hotkey-boundary onPointerDown={(e) => e.stopPropagation()}
          onOpenAutoFocus={(e) => { if (text.current && !readOnly) { e.preventDefault(); text.current.focus(); } }}
          style={{ ...position, maxHeight: Math.max(100, size.height - keyboard - 24) }}
          className="fixed z-[61] overflow-y-auto overscroll-contain rounded-2xl border border-white/10 bg-gray-950 p-4 text-white shadow-2xl">
          <div className="mb-3 flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-sm font-semibold">{replacing ? "Replace item" : "Reference note"}</Dialog.Title>
              <Dialog.Description className="truncate text-xs text-muted-foreground">{referenceName(node)}</Dialog.Description>
            </div>
            <Dialog.Close aria-label="Cancel" className={`grid size-11 shrink-0 place-items-center rounded-full hover:bg-gray-800 ${focus}`}>
              <X className="size-4" aria-hidden />
            </Dialog.Close>
          </div>
          {replacing ? <ReplacementList replace={replace} current={node.itemId} /> : (
            <form onSubmit={(e) => {
              e.preventDefault();
              if (!readOnly && !changed) save({ referenceNote: note, referenceRole: role || null });
            }}>
              <textarea ref={text} className={`${field} resize-none`} aria-label="Reference note" rows={4}
                placeholder="What should we use from this reference?" maxLength={REFERENCE_NOTE_MAX}
                readOnly={readOnly} value={note} onChange={(e) => { setNote(e.target.value); setCopyStatus(""); }} />
              <div className="mb-2 text-right text-xs tabular-nums text-muted-foreground">{note.length} / {REFERENCE_NOTE_MAX}</div>
              <label className="flex items-center gap-4 text-sm text-foreground">Role
                <select className={`${field} capitalize`} value={role} disabled={readOnly}
                  onChange={(e) => setRole(e.target.value as ReferenceRole | "")}>
                  <option value="">No role</option>
                  {REFERENCE_ROLES.map((r) => <option key={r} value={r}>{capital(r)}</option>)}
                </select>
              </label>
              {changed ? <div className="mt-4 text-sm">
                <p role="alert">This reference changed. Reopen it to see the latest version.</p>
                <button type="button" className={`${control} mt-2 bg-white text-black`} onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(note || role);
                    setCopyStatus("Copied");
                  } catch {
                    text.current?.select();
                    setCopyStatus("Copy the selected text manually.");
                  }
                }}>Copy draft</button>
                <span role="status" className="ml-2">{copyStatus}</span>
              </div>
                : readOnly ? <p className="mt-4 text-sm text-muted-foreground">Locked</p> : (
                <div className="mt-4 flex justify-between">
                  <button type="button" className={`${control} hover:bg-gray-800 disabled:opacity-40`}
                    disabled={!node.referenceNote && !node.referenceRole && !note && !role}
                    onClick={() => save({ referenceNote: null, referenceRole: null })}>Clear</button>
                  <button type="submit" className={`${control} bg-white text-black hover:bg-gray-200`}>Save</button>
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
  const [q, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const items = useInfiniteQuery({
    queryKey: ["canvas-tray", { q }],
    queryFn: ({ pageParam, signal }) => fetchTrayPage({ q }, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page, _, __, cursors) => {
      const next = page.pageInfo.nextCursor;
      return next && !cursors.includes(next) ? next : null;
    },
  });
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const choose = async (id: string) => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      await replace(id, request.signal);
    } catch (e) {
      if (!request.signal.aborted) setError(e instanceof Error ? e.message : "Unable to replace this item.");
    } finally {
      pending.current = null;
      setBusy(false);
    }
  };
  return (
    <div>
      <input type="search" aria-label="Search replacements" placeholder="Search the library" className={field}
        value={q} onChange={(e) => setQuery(e.target.value)} />
      {error && <p role="alert" className="pt-2 text-sm">{error}</p>}
      <div className="mt-2 max-h-60 overflow-y-auto p-1">
        {items.isPending && <p role="status">Loading…</p>}
        {items.isError && <p role="alert">Couldn’t load items.</p>}
        {items.data?.pages[0]?.pageInfo.total === 0 && <p>No matches</p>}
        {items.data?.pages.map((page) => page.items.map((item) => {
          const cover = cacheFromSummary(item).cover;
          return (
            <button key={item.id} onClick={() => void choose(item.id)} disabled={busy || current === item.id}
              className={`flex min-h-11 w-full items-center gap-3 rounded-lg p-1 text-left hover:bg-gray-800 disabled:opacity-40 ${focus}`}>
              {cover && <ScopedImg alt="" src={cover} className="size-10 rounded-grid object-cover" />}
              <span className="min-w-0"><span className="block truncate text-sm">{item.title}</span>
                <span className="text-xs text-muted-foreground">{item.kind}</span></span>
            </button>
          );
        }))}
        {items.hasNextPage && <button className={control} onClick={() => void items.fetchNextPage()}>Load more</button>}
      </div>
    </div>
  );
}
