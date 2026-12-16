import { Columns2, Loader2, Square } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ChatSession, FrameRun } from "../store";
import { frameToStop, stopChat } from "../store";
import { cn } from "@/lib/cn";

export type FrameChoice = FrameRun["frame"];

/** The second send requires the first request's opt-in. No selection can start parallel work by itself. */
export function useFrameChoice(session: ChatSession, frame: FrameChoice | undefined, drafting: boolean, notice: (line: string | null) => void) {
  const [choice, set] = useState<{ id: string; second: boolean; newThread: boolean } | null>(null);
  const active = session.frames.filter((r) => r.live);
  const pending = active.find((r) => !r.conversationId);
  const selected = active.find((r) => r.frame.id === frame?.id);
  const second = !!frame && active.length === 1 && !pending && !selected;
  const visible = !!frame && (!session.busy || second || (!!pending && selected === pending));
  const on = !!frame && choice?.id === frame.id;
  const newThread = second
    ? !session.conversationId || active.some(r => r.conversationId === session.conversationId)
    : on && choice.newThread;
  const live = useRef(frame);
  live.current = frame;
  const wasDrafting = useRef(drafting);
  useEffect(() => {
    const emptied = wasDrafting.current && !drafting;
    wasDrafting.current = drafting;
    if (choice && choice.id !== frame?.id) {
      set(null);
      notice("Parallel is off. Select one unlocked ad or motion frame and turn it on again.");
    } else if (choice?.second && !drafting && (!second || emptied)) {
      // Keep an explicit choice with its draft when the other run finishes.
      set(null);
    }
  }, [choice, frame?.id, second, drafting, notice]);
  const stop = selected ?? pending ?? frameToStop(active, session.conversationId);
  const full = active.length === 2 && !stop;
  return {
    on,
    visible,
    second,
    stop,
    full,
    pending,
    newThread,
    check: () => (live.current?.id === frame?.id ? null : "The selected frame changed. Check your message and try again."),
    clear: () => set(null),
    toggle: () => {
      if (frame) {
        notice(null);
        set(on ? null : { id: frame.id, second, newThread });
      }
    },
  };
}

function frameStatus(row: FrameRun) {
  if (row.settling) return "Finishing up…";
  if (row.live) return "Working";
  const last = row.turns.at(-1);
  if (last?.role !== "assistant") return "Error";
  if (last.cutOff) return "Limit";
  return last.status === "done" ? "Done" : last.status === "stopped" ? "Stopped" : "Error";
}

const pill =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-2.5 text-xs text-gray-300 hover:bg-gray-700 hover:text-white focus-visible:outline-2 focus-visible:outline-white/30 max-sm:h-11 pointer-coarse:h-11";

export function FrameRequests({
  session,
  choice,
  open,
}: {
  session: ChatSession;
  choice: ReturnType<typeof useFrameChoice>;
  open: (row: FrameRun) => void;
}) {
  const description = useId();
  return (
    <>
      {!!session.frames.length && (
        <div className="max-h-32 overflow-y-auto">
          {session.frames.map((row) => {
            const shown = !!row.conversationId && row.conversationId === session.conversationId;
            return (
              <div key={row.conversationId ?? "pending"} className={cn("flex items-center gap-1 rounded-xl", shown && "bg-gray-800/60")}>
                <button
                  type="button"
                  onClick={() => open(row)}
                  disabled={!row.conversationId || (session.busy && !session.frames.some((r) => r.live))}
                  aria-label={"Open " + row.frame.name}
                  aria-current={shown || undefined}
                  className={cn(pill, "min-w-0 flex-1 justify-start text-left")}
                >
                  {row.live && <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}
                  <span className="truncate text-white">{row.frame.name}</span>
                  <span role="status" className="ml-auto shrink-0 text-gray-400">
                    {frameStatus(row)}
                  </span>
                </button>
                {row.live && (
                  <button type="button" aria-label={"Stop " + row.frame.name} onClick={() => stopChat(session.scope, row)} className={pill}>
                    <Square aria-hidden className="size-2.5 fill-current" />
                    Stop
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {choice.full && (
        <p role="status" className="px-1 text-xs text-gray-300">Two frames are working. Stop one above or wait for it to finish.</p>
      )}
      {choice.visible && (
        <div className="flex items-center gap-2 px-1">
          <button
            type="button"
            data-testid="agent-parallel"
            aria-pressed={choice.on}
            aria-describedby={description}
            disabled={!!choice.pending}
            onClick={choice.toggle}
            className={cn(pill, "bg-gray-800 aria-pressed:bg-white aria-pressed:text-black")}
          >
            <Columns2 aria-hidden className="size-3.5" />
            Parallel {choice.on ? "on" : "off"}
          </button>
          <p id={description} className="text-[11px] leading-4 text-gray-300">
            {choice.second && !choice.on
              ? "Turn Parallel on to send while the other frame is working."
              : "Change only text and style on this frame so another frame can take a request at the same time."}
          </p>
        </div>
      )}
    </>
  );
}
