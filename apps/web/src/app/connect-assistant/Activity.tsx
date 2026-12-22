"use client";
import { AgentReceiptSchema, appPath } from "@stash/schema";
import { useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, call } from "@/library/api-client";
import { pill } from "@/library/Panel";

const list = z.object({ receipts: z.array(AgentReceiptSchema.pick({ id: true, createdAt: true, summary: true, undoneAt: true })) });
export function Activity() {
  const [rows, set] = useState<z.infer<typeof list>["receipts"]>(), [refresh, load] = useState(0);
  const [error, fail] = useState(""), [busy, wait] = useState("");
  useEffect(() => {
    const c = new AbortController();
    fail("");
    void call(appPath("/api/agent/undo?scope=assistant&limit=200"), list, { signal: c.signal, cache: "no-store" })
      .then(data => { if (!c.signal.aborted) set(data.receipts); })
      .catch(e => { if (!c.signal.aborted) fail(e instanceof ApiError && e.status === 403 ? "You don’t have access to assistant activity." : "Can’t load activity. Check your connection."); });
    return () => c.abort();
  }, [refresh]);
  const undo = async (receiptId: string) => {
    wait(receiptId); fail("");
    try {
      await call(appPath("/api/agent/undo"), z.object({ undone: z.literal(true) }), { method: "POST", body: JSON.stringify({ receiptId }) });
      set(old => old?.map(r => r.id === receiptId ? { ...r, undoneAt: new Date().toISOString() } : r));
      window.dispatchEvent(new Event("stash:undo-completed"));
    } catch (e) { fail(e instanceof ApiError && e.status === 409 ? "The board changed. Couldn’t restore it." : "Can’t undo this change. Try again."); }
    finally { wait(""); }
  };
  return <section id="activity" className="mt-8 space-y-3 pb-24 text-sm">
    <div className="flex items-center justify-between"><h2 className="text-base font-semibold">Assistant activity</h2>
      <button className={pill} disabled={!!busy} onClick={() => load(n => n+1)}>Refresh</button></div>
    {error && <p role="alert">{error}</p>}
    {!rows && !error && <p aria-live="polite">Loading activity…</p>}
    {rows?.length === 0 && <p className="text-muted-foreground">No recent deletions by assistants.</p>}
    {rows?.map(row => <div key={row.id} className="flex items-center justify-between gap-3 border-t border-border py-3">
      <div className="min-w-0 break-words"><p>{row.summary}</p><time className="text-xs text-muted-foreground" dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time></div>
      {row.undoneAt ? <span>Restored</span> : <button className={pill} disabled={!!busy} onClick={() => void undo(row.id)}>{busy === row.id ? "Restoring…" : "Undo"}</button>}
    </div>)}
  </section>;
}
