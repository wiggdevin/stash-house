"use client";

import { appPath, PICKED_REFS_MAX, PickedRefsSchema, type ConversationRef } from "@stash/schema";
import { Check } from "lucide-react";
import { createContext, useContext, useState } from "react";
import { useAgentCapabilities } from "../capabilities";
import { readEntry, writeEntry } from "../generation-history";
import { refreshReferences, type ChatSession } from "../store";
import { PICK_STORAGE, useCanvasHistory } from "./canvas-history";
import { cn } from "@/lib/cn";

export function useCollection(session: ChatSession) {
  const { openActorKey, authorityKey } = useAgentCapabilities();
  const { references, scope } = session;
  // Opening a different chat can leave the old turns and their ready state visible until the read returns.
  const conversationId = session.thread === "ready" && session.op?.kind !== "open" ? session.conversationId : null;
  const key = conversationId ? JSON.stringify([appPath("/"), openActorKey ?? authorityKey, session.key, conversationId]) : null;
  const ready = references?.refs.filter((r) => r.kind === "result" && r.status === "ready" && r.itemId) ?? [];
  const history = useCanvasHistory(
    key,
    ready.map((r) => r.n),
  );
  type Preview = { items: ConversationRef[]; adding: boolean };
  function load() {
    const parsed = key && PickedRefsSchema.safeParse(readEntry(PICK_STORAGE, key));
    return { key, picked: parsed && parsed.success ? parsed.data : [], confirm: null as Preview | null };
  }
  const [state, setState] = useState(load);
  if (key !== state.key) setState(load());
  const { picked, confirm } = state;
  function select(numbers: number[]) {
    if (!key) return;
    writeEntry(PICK_STORAGE, key, numbers.length ? numbers : null);
    setState({ key, picked: numbers, confirm: null });
  }
  return {
    ...history,
    ready,
    references,
    picked,
    select,
    confirm,
    preview: (items: ConversationRef[] | null, adding = false) => {
      const confirm = items ? { items: [...items].sort((a, b) => a.n - b.n), adding } : null;
      setState((prev) => ({ ...prev, confirm }));
    },
    refresh: () => {
      if (conversationId) void refreshReferences(scope, conversationId);
    },
  };
}
export const Collection = createContext<ReturnType<typeof useCollection> | null>(null);

export function NumberBadge({ reference }: { reference?: ConversationRef }) {
  const collection = useContext(Collection);
  if (!collection?.key || !reference) return null;
  const { n, status } = reference;
  const { picked, select } = collection;
  const selected = picked.includes(n);
  const reason = selected
    ? ""
    : status !== "ready" || !reference.itemId
      ? status === "failed"
        ? "Failed"
        : "Pending"
      : picked.length >= PICKED_REFS_MAX
        ? `Pick up to ${PICKED_REFS_MAX}`
        : "";
  return (
    <button
      type="button"
      aria-label={`Pick number ${n}`}
      title={reason || (selected ? "Remove pick" : "Pick")}
      aria-pressed={selected}
      aria-disabled={!!reason}
      className="absolute top-0 left-0 z-10 flex h-9 min-w-9 items-center justify-start rounded-full px-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11"
      onClick={() => {
        if (!reason) select(selected ? picked.filter((p) => p !== n) : [...picked, n]);
      }}
    >
      <span
        className={cn(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs font-medium tabular-nums backdrop-blur-md transition-colors duration-over",
          selected ? "bg-white text-black" : "bg-black/70 text-white ring-1 ring-inset ring-white/15",
          reason && "text-gray-400",
        )}
      >
        <span aria-hidden className={cn("grid size-3.5 place-items-center rounded-full", !selected && "border border-current/60")}>
          {selected && <Check className="size-3.5" strokeWidth={2.5} />}
        </span>
        {n}
      </span>
    </button>
  );
}
