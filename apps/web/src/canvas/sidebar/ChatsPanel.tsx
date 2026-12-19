"use client";
import { MessageSquarePlus } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { ConversationList } from "@/agent-ui/ConversationList";
import { deleteThread, ensureThreads, openThread, pendingOp, renameThread, resetSession, useChatSession } from "@/agent-ui/store";
import { dockThreadActions } from "@/agent-ui/thread-actions";
import { rowClass } from "@/tray/style";

export function ChatsPanel({ canvasId, onOpenDock }: { canvasId: string; onOpenDock: () => void }) {
  const chatOn = useAgentCapabilities().agent;
  const scope = useMemo(() => ({ type: "canvas" as const, canvasId }), [canvasId]);
  const session = useChatSession(scope);
  useEffect(() => { if (chatOn) void ensureThreads(scope); }, [chatOn, scope]);
  if (!chatOn) return <p data-testid="canvas-chats-off" className="px-4 py-6 text-center text-sm text-[#737373]">Chat is not on for this page.</p>;
  const op = pendingOp(session);
  return (
    <div data-testid="canvas-chats" className="flex flex-col px-3 py-2 max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
      <button
        type="button" data-testid="canvas-sidebar-new-chat" disabled={!!op} className={`${rowClass} disabled:opacity-50`}
        onClick={() => {
          const dock = dockThreadActions(scope);
          if (dock) dock.newChat();
          else resetSession(scope);
          onOpenDock();
        }}
      >
        <MessageSquarePlus className="size-4 shrink-0 text-[#a3a3a3]" aria-hidden />
        New chat
      </button>
      <ConversationList
        convs={session.threads} note={session.threadsNote} activeId={session.conversationId} busy={session.busy || !!op}
        onOpen={(c) => void (dockThreadActions(scope)?.open(c) ?? openThread(scope, c.id)).then((r) => { if (r !== "stale") onOpenDock(); })}
        onRename={(id, t) => void renameThread(scope, id, t)}
        onDelete={(id) => dockThreadActions(scope)?.remove(id) ?? deleteThread(scope, id)}
      />
    </div>
  );
}
