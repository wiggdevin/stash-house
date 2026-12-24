"use client";
import { appPath } from "@stash/schema";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, call } from "@/library/api-client";
import { Button, IconButton, SectionHeader } from "@/ui";

const list = z.object({ receipts: z.array(z.object({ id: z.string(), createdAt: z.string(), summary: z.string(), undoneAt: z.string().nullable() })) });
const outcome = z.object({ undone: z.boolean(), alreadyUndone: z.boolean().optional(), pending: z.boolean().optional() });
export function Activity() {
  const [rows, set] = useState<z.infer<typeof list>["receipts"]>(), [refresh, load] = useState(0);
  const [pending, markPending] = useState<string[]>([]);
  const [error, fail] = useState(""), [busy, wait] = useState("");
  useEffect(() => {
    const c = new AbortController();
    fail("");
    void call(appPath("/api/agent/undo?scope=assistant&limit=200"), list, { signal: c.signal, cache: "no-store" })
      .then(data => { if (!c.signal.aborted) set(data.receipts); })
      .catch(e => { if (!c.signal.aborted) fail(e instanceof ApiError && e.status === 403 ? "You don’t have access to assistant activity." : "Can’t load activity. Check your connection."); });
    return () => c.abort();
  }, [refresh]);
  useEffect(() => {
    if (location.hash === "#activity" && rows) document.getElementById("activity")?.scrollIntoView?.({ block: "start" });
  }, [!!rows]);
  const undo = async (receiptId: string) => {
    wait(receiptId); fail("");
    try {
      // A partial undo can return HTTP 503 or 409 and still need a second press.
      const res = await fetch(appPath("/api/agent/undo"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receiptId }) });
      const result = outcome.safeParse(await res.json());
      if (result.success && result.data.pending) {
        markPending(ids => ids.includes(receiptId) ? ids : [...ids, receiptId]);
        return;
      }
      if (!res.ok || !result.success || !(result.data.undone || result.data.alreadyUndone)) throw new ApiError(res.status, "Undo failed");
      markPending(ids => ids.filter(id => id !== receiptId));
      set(old => old?.map(r => r.id === receiptId ? { ...r, undoneAt: new Date().toISOString() } : r));
      window.dispatchEvent(new Event("stash:undo-completed"));
    } catch (e) { fail(e instanceof ApiError && e.status === 409 ? "The board changed. Couldn’t restore it." : "Can’t undo this change. Try again."); }
    finally { wait(""); }
  };
  return <section id="activity" className="mt-8 scroll-mt-6 space-y-3 pb-36 text-sm">
    <SectionHeader action={<IconButton label="Refresh" icon={RefreshCw} disabled={!!busy} onClick={() => load(n => n+1)} />}>Assistant activity</SectionHeader>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {!rows && !error && <p aria-live="polite" className="text-muted-foreground">Loading activity…</p>}
    {rows?.length === 0 && <p className="text-muted-foreground">No recent deletions by assistants.</p>}
    {rows?.map(row => <div key={row.id} className="flex items-center justify-between gap-stack rounded-row bg-surface px-4 py-3">
      <div className="min-w-0 break-words"><p>{row.summary}</p><time className="text-xs text-muted-foreground" dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time>
        {!row.undoneAt && pending.includes(row.id) && <p role="status">Press Undo again to finish restoring.</p>}
      </div>
      {row.undoneAt ? <span className="text-muted-foreground">Restored</span> : <Button variant="quiet" disabled={!!busy} onClick={() => void undo(row.id)}>{busy === row.id ? "Restoring…" : "Undo"}</Button>}
    </div>)}
  </section>;
}
