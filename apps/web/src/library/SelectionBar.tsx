"use client";
import { Ellipsis, X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { usePersonalSetup } from "@/agent-ui/review/connect";
import { useSelectionActions } from "@/agent-ui/SelectionAgentActions";
import { SetupAction } from "@/agent-ui/setup/SetupAction";
import type { SetupPlan } from "@/contracts/workspace-setup";
import { IconButton, Surface, transitionFor } from "@/ui";
import { useFocusTrap } from "./focus-trap";
import { useHotkey } from "./hotkeys";
import { Popover } from "./Popover";
import { clearSelection } from "./stores";

export function SelectionBar({ label, count, notice, selectAll, children }: {
  label: string; count?: number; notice?: string; selectAll: () => void; children: ReactNode;
}) {
  const reduced = !!useReducedMotion();
  useHotkey("mod+a", selectAll, "grid");
  return (
    <div className="pb-44">
      <motion.div className="fixed bottom-[var(--library-bottom)] left-1/2 z-40 w-max max-w-[calc(100%-1rem)] -translate-x-1/2"
        initial={reduced ? false : { y: 20 }} animate={{ y: 0 }} transition={transitionFor("rise", reduced)}>
        <Surface data-testid="selection-bar" role="group" aria-label={label}
          className="flex items-center rounded-control p-1 text-sm shadow-2xl sm:gap-1 sm:p-1.5 [&_.ui-control:focus-visible]:-outline-offset-4">
          {notice && <Surface role="alert" className="absolute bottom-full left-1/2 mb-2 w-max max-w-[calc(100vw-1rem)] -translate-x-1/2 px-4 py-2 text-sm">{notice}</Surface>}
          {count !== undefined && <span aria-live="polite" className="pr-1 pl-3.5 text-muted-foreground tabular-nums sm:pr-2">
            {count}<span className="max-sm:sr-only"> selected</span>
          </span>}
          {children}
          <IconButton size="lg" label="Cancel" icon={X} data-testid="selection-cancel" onClick={clearSelection} />
        </Surface>
      </motion.div>
    </div>
  );
}

export function SelectionActions({ itemIds, picks, stale, unavailable, boardActions, destructive, children }: {
  itemIds: readonly string[]; picks?: SetupPlan["picks"]; stale?: boolean; unavailable?: boolean;
  boardActions?: ReactNode; destructive?: ReactNode; children: ReactNode;
}) {
  const { ask, remix } = useSelectionActions(itemIds);
  const setup = usePersonalSetup() && !!picks?.length;
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null);
  const hasMenu = !!(boardActions || remix || setup);
  const expanded = open && hasMenu && !unavailable;
  useFocusTrap(rows, expanded, more);
  const close = () => {
    setOpen(false);
    more.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!hasMenu || unavailable) setOpen(false);
    else if (open) rows.current?.querySelector<HTMLElement>("button:enabled")?.focus();
  }, [hasMenu, unavailable, open]);

  return <>
    {!unavailable && ask}
    {children}
    {hasMenu && <div hidden={unavailable} className="flex sm:relative">
      <IconButton ref={more} label="More" icon={Ellipsis} size="lg" aria-haspopup="dialog" aria-expanded={expanded}
        onClick={() => expanded ? close() : setOpen(true)} />
      {/* Keep portal owners alive while the menu is closed. Hand focus to More
          before the next dialog records its opener, including on touch. */}
      <Popover keepMounted open={expanded} trigger={more} onClose={close} label="Selection actions"
        className="top-auto bottom-full mb-2 mt-0 max-h-[calc(100dvh-11rem)] w-64 max-w-[calc(100vw-1rem)] max-sm:left-1/2 max-sm:right-auto max-sm:-translate-x-1/2 sm:mb-3.5 overflow-y-auto overscroll-contain rounded-card border-0 bg-raised inner-rim">
        <div ref={rows} tabIndex={-1} onClickCapture={event => {
          const button = (event.target as Element).closest("button:enabled");
          if (button && event.currentTarget.contains(button)) close();
        }}>
          {boardActions}
          {remix && <RemixPopover menuTrigger={more} sources={itemIds.map(itemId => ({ itemId, part: null }))} placement="up" />}
          {setup && <SetupAction menu picks={picks} stale={stale} />}
          {destructive && <><hr className="my-1 border-border" />{destructive}</>}
        </div>
      </Popover>
    </div>}
  </>;
}
