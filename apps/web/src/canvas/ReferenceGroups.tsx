import { groupMemberIds, liveGroupOf, LOCAL, setBounds, setGroup, setGroupProblem, type GroupInfo } from "@stash/doc";
import type * as Y from "yjs";
import { GROUP_NAME_MAX } from "@stash/schema";
import { Group, Lock, Pin, Replace, SquareMousePointer, Ungroup, Unlink } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { nodeRect } from "./cull";
import { RAIL_BUTTON } from "./sidebar/CanvasRail";
import type { Size, Viewport } from "./viewport";

type Point = { x: number; y: number };

// Auto-fit follows the member on every move. Hit-test the outlines from the press, before that expansion.
export function groupAt(groups: GroupInfo[], p: Point) {
  return groups.findLast(({ bounds: b, locked }) => !locked &&
    Math.abs(b.left - p.x) <= b.width / 2 && Math.abs(b.top - p.y) <= b.height / 2,
  )?.id ?? null;
}

/** A multi-drag in open space keeps membership. An explicit drop into a group moves eligible cards together. */
export function dropOnGroup(doc: Y.Doc, groups: GroupInfo[], ids: string[], at: Point) {
  const to = groupAt(groups, at);
  if (!to && ids.length > 1) return null;
  const nodes = doc.getMap<Y.Map<unknown>>("artboards");
  const sources = new Set<GroupInfo>();
  const notices = new Set<string>();
  const joining: string[] = [];
  for (const id of ids) {
    const source = groups.find((g) => g.memberIds.includes(id));
    const from = source?.id ?? null;
    if (from === to) continue;
    const parent = nodes.get(id)?.get("parentId");
    if (liveGroupOf(doc, parent) !== from) {
      notices.add("A collaborator changed the grouping. Their change was kept.");
    } else if (setGroupProblem(doc, [id], to)) {
      notices.add(typeof parent === "string" && nodes.get(parent)?.get("type") === "item"
        ? "An attached part stays with its item. Detach it first to group it separately."
        : "Some cards could not change groups. Check for locked cards or groups.");
    } else {
      joining.push(id);
      if (source) sources.add(source);
    }
  }
  if (joining.length) doc.transact(() => {
    setGroup(doc, joining, to, LOCAL);
    // Restore empty outlines where the gesture began, before auto-fit followed the last member.
    for (const source of sources) {
      if (source.autoFitEnabled && !groupMemberIds(doc, source.id).length) setBounds(doc, source.id, source.bounds, LOCAL);
    }
  }, LOCAL);
  return [...notices].join(" ") || null;
}

type OutlineProps = {
  group: GroupInfo;
  zoom: number;
  editing: boolean;
  target: boolean;
  edit: (id: string | null) => void;
  rename: (title: string) => void;
  dissolve: () => void;
};

export function GroupOutline({ group, zoom, editing, target, edit, rename, dissolve }: OutlineProps) {
  const original = useRef("");
  const input = useRef<HTMLInputElement>(null);
  const { left, top } = nodeRect(group.bounds);
  useLayoutEffect(() => {
    if (editing && input.current) {
      original.current = input.current.value;
      input.current.focus({ preventScroll: true });
      input.current.select();
    }
  }, [editing]);
  return (
    <div data-testid={`reference-group-${group.id}`}
      className={`pointer-events-none absolute rounded-xl ${target ? "bg-brand/10" : "bg-white/[.035]"}`}
      style={{ left, top, width: group.bounds.width, height: group.bounds.height,
        boxShadow: `0 0 0 ${(target ? 2 : 1) / zoom}px ${target ? "rgb(var(--brand))" : "rgb(var(--white) / .22)"}` }}>
      <div className={`pointer-events-auto absolute bottom-full left-0 ${editing ? "z-20" : "z-10"} flex origin-bottom-left items-center gap-0.5 pb-1 text-sm font-medium text-foreground`}
        style={{ transform: `scale(${1 / zoom})` }} onPointerDown={(e) => e.stopPropagation()}>
        {editing ? (
          <input ref={input} aria-label="Group title" data-group-title defaultValue={group.name} maxLength={GROUP_NAME_MAX}
            className="h-11 w-48 rounded-lg border border-gray-400 bg-gray-950 px-3 text-base text-white outline-none focus:ring-2 focus:ring-gray-300 sm:h-9 sm:text-sm"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") e.currentTarget.value = original.current;
              if (e.key === "Enter" || e.key === "Escape") {
                e.preventDefault();
                e.currentTarget.blur();
                e.currentTarget.closest<HTMLElement>('[data-testid="canvas-host"]')?.focus({ preventScroll: true });
              }
            }}
            onBlur={(e) => {
              const title = e.currentTarget.value.trim();
              edit(null);
              if (title && title !== original.current && title !== group.name) rename(title);
            }} />
        ) : (
          <button aria-label={`Rename group ${group.name}`} title={group.name} disabled={group.locked}
            style={{ maxWidth: Math.max(60, Math.min(256, group.bounds.width * zoom - 44)) }}
            className="min-h-11 rounded-lg px-1 text-left text-white outline-none hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-gray-300 sm:min-h-9 pointer-coarse:min-h-11"
            onClick={() => edit(group.id)}>
            <span className="line-clamp-2 text-xs leading-tight [overflow-wrap:anywhere] sm:text-sm">{group.name}</span>
          </button>
        )}
        {group.locked ? <Lock aria-label="Locked" className="size-4" /> : !editing && (
          <button className={RAIL_BUTTON} aria-label={`Ungroup ${group.name}`} title="Ungroup" onClick={dissolve}>
            <Ungroup aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

export function titleInView(vp: Viewport, size: Size, group: GroupInfo, leftInset: number) {
  const { left, top } = nodeRect(group.bounds);
  const x = left * vp.zoom + vp.x, y = top * vp.zoom + vp.y;
  // Keep the field clear of the rail, sync chip and the phone keyboard.
  return { ...vp, x: vp.x + Math.max(leftInset + 12, Math.min(x, size.width - 210)) - x,
    y: vp.y + Math.max(96, Math.min(y, size.height * 0.55)) - y };
}

type ToolsProps = {
  left: number;
  right: number;
  count: number;
  selecting: boolean;
  toggle: () => void;
  group?: () => void;
  attachedPart?: boolean;
  note?: () => void;
  remove?: () => void;
  replace?: () => void;
};

export function SelectionTools({ left, right, count, selecting, toggle, group, note, remove, replace, attachedPart }: ToolsProps) {
  const action = `${RAIL_BUTTON} !flex !w-auto min-w-11 justify-center gap-1.5 px-2.5 text-sm font-medium max-sm:gap-1 max-sm:px-1.5`;
  return (
    // Two references also show Get direction at y=64..108 on phones.
    <div className={`pointer-events-none absolute z-20 flex flex-col items-center gap-1 sm:top-3 ${count > 1 ? "top-29" : "top-12"}`} style={{ left, right }}>
      <div role="group" aria-label="Selection actions" onPointerDown={(e) => e.stopPropagation()}
        className="pointer-events-auto flex max-w-full items-center rounded-full border border-white/10 bg-gray-950 p-1 shadow-xl">
        {group && <button className={action} aria-pressed={selecting} onClick={toggle} title="Tap cards to add or remove them">
          <SquareMousePointer aria-hidden />{selecting ? `Done (${count})` : "Select"}
        </button>}
        {note && <button className={action} onClick={note}><Pin aria-hidden />Note</button>}
        {replace && <button className={RAIL_BUTTON} aria-label="Replace item" title="Replace item" onClick={replace}><Replace aria-hidden /></button>}
        {(remove || attachedPart) && <button disabled={!remove} className={RAIL_BUTTON} aria-label="Remove from group" title="Remove from group" onClick={remove}><Unlink aria-hidden /></button>}
        {group && <button className={action} disabled={!count} onClick={group} aria-keyshortcuts="Meta+g Control+g" title="Group (⌘/Ctrl G)">
          <Group aria-hidden />Group
        </button>}
      </div>
      {attachedPart && <p role="status" className="rounded-lg bg-gray-950 px-3 py-2 text-center text-xs text-white">
        Remove from group is unavailable. Deselect the attached part first.
      </p>}
    </div>
  );
}
