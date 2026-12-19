"use client";
import { cleanTitle } from "@stash/data/title";
import type { Conversation } from "@stash/schema";
import { Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

const ROW_BTN = "grid size-8 shrink-0 place-items-center rounded-full text-gray-500 transition-colors duration-over hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] disabled:opacity-35 max-sm:size-11";
const CONFIRM_BTN = "h-8 shrink-0 rounded-full px-2.5 text-xs hover:bg-gray-800 focus-visible:outline-2 focus-visible:outline-[rgb(255_255_255/.32)] max-sm:h-11";

export function ConversationList({ convs, note, activeId, busy, onOpen, onRename, onDelete, compact = false }: {
  convs: Conversation[] | null; note: string | null; activeId: string | null; busy: boolean;
  onOpen: (c: Conversation) => void; onRename?: (id: string, title: string) => void;
  onDelete?: (id: string) => Promise<boolean>; compact?: boolean;
}) {
  const [renaming, setRenaming] = useState<string | null>(null), [confirming, setConfirming] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [refocus, setRefocus] = useState<{ id: string; testId: string } | null>(null);
  useEffect(() => {
    if (!refocus) return;
    const el = listRef.current?.querySelector<HTMLButtonElement>(`[data-conversation-id="${refocus.id}"] [data-testid="${refocus.testId}"]`);
    if (el?.disabled) return;
    el?.focus();
    setRefocus(null);
  }, [refocus, busy]);
  const endRename = (id: string) => { setRenaming(null); setRefocus({ id, testId: "agent-conversation-rename" }); };
  const endConfirm = (id: string) => { setConfirming(null); setRefocus({ id, testId: "agent-conversation-delete" }); };

  if (!convs) return <p className="py-5 text-xs text-muted-foreground">Loading chats…</p>;
  if (!convs.length) return <p className="py-5 text-xs text-muted-foreground" data-testid="agent-history-empty">{note ?? "No earlier chats here."}</p>;

  return (
    <>
      {note && !compact && <p role="status" className="pt-3 text-xs text-muted-foreground" data-testid="agent-history-note">{note}</p>}
      <ul ref={listRef} className={cn("flex flex-col", !compact && "py-3")} data-testid="agent-conversations">
        {convs.map((c) => {
          const name = c.title || "this chat";
          return (
            <li key={c.id} className="group flex items-center gap-0.5" data-testid="agent-conversation-row" data-conversation-id={c.id}>
              {renaming === c.id ? (
                <input data-testid="agent-thread-rename" aria-label="Chat name" defaultValue={c.title} maxLength={80} autoFocus
                  onFocus={(e) => e.currentTarget.select()} onBlur={() => setRenaming(null)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") { e.preventDefault(); endRename(c.id); }
                    else if (e.key === "Enter") { e.preventDefault(); const t = cleanTitle(e.currentTarget.value); endRename(c.id); if (t && t !== c.title) onRename?.(c.id, t); }
                  }}
                  className="min-w-0 flex-1 rounded-lg bg-gray-900 px-2 py-2 text-sm text-white outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] max-sm:min-h-11" />
              ) : confirming === c.id ? (
                <div role="group" data-testid="agent-delete-confirm" aria-label={`Delete ${name}?`}
                  onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endConfirm(c.id); } }}
                  className="flex min-w-0 flex-1 items-center gap-0.5">
                  <p className="min-w-0 flex-1 px-2 py-1 text-xs leading-4 text-gray-300">Delete this chat and its messages? Canvas items stay.</p>
                  <button type="button" data-testid="agent-conversation-delete-confirm" aria-label={`Delete ${name} for good`} disabled={busy}
                    onClick={() => {
                      setConfirming(null);
                      const i = convs.findIndex((x) => x.id === c.id), near = convs[i + 1]?.id ?? convs[i - 1]?.id, wasOpen = c.id === activeId;
                      void onDelete?.(c.id).then((ok) => {
                        if (!ok) setRefocus({ id: c.id, testId: "agent-conversation-delete" });
                        else if (!wasOpen && near) setRefocus({ id: near, testId: "agent-conversation" });
                      });
                    }} className={cn(CONFIRM_BTN, "text-red-300")}>Delete</button>
                  <button type="button" data-testid="agent-conversation-keep" aria-label="Keep this chat" autoFocus onClick={() => endConfirm(c.id)} className={cn(CONFIRM_BTN, "text-gray-400 hover:text-white")}>Keep</button>
                </div>
              ) : (
                <>
                  <button type="button" data-testid="agent-conversation" data-conversation-id={c.id} disabled={busy} aria-current={c.id === activeId || undefined} onClick={() => onOpen(c)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-lg px-2 py-2 text-left text-sm text-gray-200 transition-colors duration-over hover:bg-gray-900 disabled:opacity-50 aria-[current]:bg-gray-900 max-sm:min-h-11">
                    <span className="min-w-0 truncate">{c.title || "Untitled chat"}</span>
                    <time className="shrink-0 text-xs text-muted-foreground" dateTime={c.updatedAt}>{shortDate(c.updatedAt)}</time>
                  </button>
                  {!compact && (
                    <>
                      <button type="button" data-testid="agent-conversation-rename" aria-label={`Rename ${name}`} title="Rename" disabled={busy} onClick={() => setRenaming(c.id)} className={ROW_BTN}><Pencil className="size-3.5" aria-hidden /></button>
                      <button type="button" data-testid="agent-conversation-delete" aria-label={`Delete ${name}`} title="Delete" disabled={busy} onClick={() => setConfirming(c.id)} className={ROW_BTN}><Trash2 className="size-3.5" aria-hidden /></button>
                    </>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
