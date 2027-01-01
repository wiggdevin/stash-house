import { groupMemberIds, liveGroupOf, LOCAL, setBounds, setGroup, setGroupProblem, type GroupInfo } from "@stash/doc";
import type * as Y from "yjs";
import { GROUP_NAME_MAX } from "@stash/schema";
import { Group, Lock, Pin, Replace, SquareMousePointer, Ungroup, Unlink } from "lucide-react";
import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { nodeRect } from "./cull";
import { cn } from "@/lib/cn";
import { Button, focusRing, IconButton, Tooltip } from "@/ui";
import { FLOAT, INNER_FOCUS } from "./chrome";
import type { Size, Viewport } from "./viewport";

type Point = { x: number; y: number };

export const groupAt = (groups: GroupInfo[], p: Point) =>
  groups.findLast(({ bounds: b, locked }) => !locked && Math.abs(b.left - p.x) <= b.width / 2 && Math.abs(b.top - p.y) <= b.height / 2)?.id ?? null;

export function dropOnGroup(doc: Y.Doc, groups: GroupInfo[], ids: string[], at: Point) {
  const to = groupAt(groups, at);
  if (!to && ids.length > 1) return null;
  const nodes = doc.getMap<Y.Map<unknown>>("artboards"), sources = new Set<GroupInfo>(), notices = new Set<string>(), joining: string[] = [];
  for (const id of ids) {
    const source = groups.find((g) => g.memberIds.includes(id)), from = source?.id ?? null;
    if (from === to) continue;
    const parent = nodes.get(id)?.get("parentId");
    if (liveGroupOf(doc, parent) !== from) notices.add("A collaborator changed the grouping. Their change was kept.");
    else if (setGroupProblem(doc, [id], to)) {
      notices.add(typeof parent === "string" && nodes.get(parent)?.get("type") === "item"
        ? "An attached part stays with its item. Detach it first to group it separately."
        : "Some cards could not change groups. Check for locked cards or groups.");
    } else { joining.push(id); if (source) sources.add(source); }
  }
  if (joining.length) doc.transact(() => {
    setGroup(doc, joining, to, LOCAL);
    for (const s of sources) if (s.autoFitEnabled && !groupMemberIds(doc, s.id).length) setBounds(doc, s.id, s.bounds, LOCAL);
  }, LOCAL);
  return [...notices].join(" ") || null;
}

export function GroupOutline({ group, zoom, editing, target, edit, rename, dissolve, onTitleDown }: {
  group: GroupInfo; zoom: number; editing: boolean; target: boolean;
  edit: (id: string | null) => void; rename: (title: string) => void; dissolve: () => void;
  onTitleDown?: (e: ReactPointerEvent, group: GroupInfo) => void;
}) {
  const original = useRef(""), input = useRef<HTMLInputElement>(null), { left, top } = nodeRect(group.bounds);
  useLayoutEffect(() => { if (editing && input.current) { original.current = input.current.value; input.current.focus({ preventScroll: true }); input.current.select(); } }, [editing]);
  return (
    <div data-testid={`reference-group-${group.id}`} className={`pointer-events-none absolute rounded-row ${target ? "bg-brand/10 text-brand" : "bg-white/5 text-white/20"}`}
      style={{ left, top, width: group.bounds.width, height: group.bounds.height, boxShadow: `0 0 0 ${(target ? 2 : 1) / zoom}px currentColor` }}>
      <div className={`pointer-events-auto absolute bottom-full left-0 ${editing ? "z-20" : "z-10"} flex origin-bottom-left items-center gap-0.5 pb-1 text-sm font-medium text-foreground`}
        style={{ transform: `scale(${1 / zoom})` }} onPointerDown={(e) => e.stopPropagation()}>
        {editing ? (
          <input ref={input} aria-label="Group title" data-group-title defaultValue={group.name} maxLength={GROUP_NAME_MAX}
            className={cn("h-11 w-48 rounded-row bg-field px-3 text-base text-white sm:h-9 sm:text-sm", focusRing)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") e.currentTarget.value = original.current;
              if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); e.currentTarget.blur(); e.currentTarget.closest<HTMLElement>('[data-testid="canvas-host"]')?.focus({ preventScroll: true }); }
            }}
            onBlur={(e) => { const title = e.currentTarget.value.trim(); edit(null); if (title && title !== original.current && title !== group.name) rename(title); }} />
        ) : (
          <Tooltip label={group.name}>
            <Button variant="quiet" size="sm" aria-label={`Rename group ${group.name}`} disabled={group.locked} style={{ maxWidth: Math.max(60, Math.min(256, group.bounds.width * zoom - 44)) }}
              className={cn("shrink justify-start rounded-row px-1 text-left text-white disabled:opacity-100 sm:min-h-9 sm:text-sm", !group.locked && onTitleDown && "cursor-grab")}
              onPointerDown={!group.locked && onTitleDown ? (e) => onTitleDown(e, group) : undefined}
              onClick={(e) => { if (!onTitleDown || e.detail === 0) edit(group.id); }}>
              <span className="line-clamp-2 leading-tight [overflow-wrap:anywhere]">{group.name}</span>
            </Button>
          </Tooltip>
        )}
        {group.locked ? <Lock aria-label="Locked" className="size-4 shrink-0" /> : !editing && <IconButton label={`Ungroup ${group.name}`} icon={Ungroup} onClick={dissolve} />}
      </div>
    </div>
  );
}

export function titleInView(vp: Viewport, size: Size, group: GroupInfo, leftInset: number) {
  const { left, top } = nodeRect(group.bounds), x = left * vp.zoom + vp.x, y = top * vp.zoom + vp.y;
  return { ...vp, x: vp.x + Math.max(leftInset + 12, Math.min(x, size.width - 210)) - x, y: vp.y + Math.max(96, Math.min(y, size.height * 0.55)) - y };
}

export function SelectionTools({ left, right, count, selecting, toggle, group, note, remove, replace, attachedPart }: {
  left: number; right: number; count: number; selecting: boolean; toggle: () => void;
  group?: () => void; attachedPart?: boolean; note?: () => void; remove?: () => void; replace?: () => void;
}) {
  const tight = "max-sm:px-2";
  return (
    <div className={`pointer-events-none absolute z-20 flex flex-col items-center gap-1 sm:top-3 ${count > 1 ? "top-29" : "top-16"}`} style={{ left, right }}>
      <div role="group" aria-label="Selection actions" onPointerDown={(e) => e.stopPropagation()} className={cn(FLOAT, "pointer-events-auto flex max-w-full items-center rounded-control p-1 max-sm:p-0.5", INNER_FOCUS)}>
        {group && <Tooltip label="Tap cards to add or remove them"><Button variant="quiet" size="sm" icon={SquareMousePointer} pressed={selecting} className={tight} onClick={toggle}>{selecting ? `Done (${count})` : "Select"}</Button></Tooltip>}
        {note && <Button variant="quiet" size="sm" icon={Pin} className={tight} onClick={note}>Note</Button>}
        {replace && <IconButton label="Replace item" icon={Replace} onClick={replace} />}
        {(remove || attachedPart) && <IconButton label="Remove from group" icon={Unlink} disabled={!remove} onClick={remove} />}
        {group && <Tooltip label="Group selection" shortcut="Meta+G"><Button variant="quiet" size="sm" icon={Group} className={tight} disabled={!count} onClick={group} aria-keyshortcuts="Meta+g Control+g">Group</Button></Tooltip>}
      </div>
      {attachedPart && <p role="status" className={cn(FLOAT, "rounded-row px-3 py-2 text-center text-xs")}>Deselect the attached part to remove the rest from the group.</p>}
    </div>
  );
}
