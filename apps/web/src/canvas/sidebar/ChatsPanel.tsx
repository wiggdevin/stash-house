"use client";
/**
 * The sidebar's Chats tab (W2-4a): the canvas's threads in the W1-C list the dock's History uses (ConversationList),
 * read from the same chat session store. Open, New chat and delete run the dock's own thread actions (thread view, notice,
 * composer focus) and the dock opens on the result (fix 1, B1); with no dock mounted they fall back to the store.
 * One list read per scope, shared with the dock (fix 1, W3). It mounts no second chat controller.
 */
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
  useEffect(() => {
    if (chatOn) void ensureThreads(scope);
  }, [chatOn, scope]);
  if (!chatOn)
    return (
      <p data-testid="canvas-chats-off" className="px-4 py-6 text-center text-sm text-[#737373]">
        Chat is not on for this page.
      </p>
    );
  const busy = session.busy || !!pendingOp(session);
  return (
    <div data-testid="canvas-chats" className="flex flex-col px-3 py-2 max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
      <button
        type="button"
        data-testid="canvas-sidebar-new-chat"
        disabled={!!pendingOp(session)}
        onClick={() => {
          const dock = dockThreadActions(scope);
          if (dock) dock.newChat();
          else resetSession(scope);
          onOpenDock();
        }}
        className={`${rowClass} disabled:opacity-50`}
      >
        <MessageSquarePlus className="size-4 shrink-0 text-[#a3a3a3]" aria-hidden />
        New chat
      </button>
      <ConversationList
        convs={session.threads}
        note={session.threadsNote}
        activeId={session.conversationId}
        busy={busy}
        onOpen={(c) =>
          void (dockThreadActions(scope)?.open(c) ?? openThread(scope, c.id)).then((r) => {
            // A refused open (another operation pending) changes nothing; a failed one shows why in the dock.
            if (r !== "stale") onOpenDock();
          })
        }
        onRename={(id, t) => void renameThread(scope, id, t)}
        onDelete={(id) => dockThreadActions(scope)?.remove(id) ?? deleteThread(scope, id)}
      />
    </div>
  );
}
