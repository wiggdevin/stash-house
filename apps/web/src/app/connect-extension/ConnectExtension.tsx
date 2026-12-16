"use client";
import { appPath } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";

type Pending = { pairId: string; userCode: string; clientName: string; browser: string; expiresAt: string };
type Token = { id: string; name: string; browser: string | null; createdAt: string; lastUsedAt: string | null; expiresAt: string; revokedAt: string | null };
const SCOPES = "See your boards, make boards, save items, list its own saves";

async function post(path: string, body: unknown): Promise<void> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Request failed");
}
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

/** Pending pair codes (Approve / Deny) and paired tokens (Revoke). Polls every 2 s, newest answer wins. */
export function ConnectExtension() {
  const [pending, setPending] = useState<Pending[]>([]);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [error, setError] = useState("");
  // A failed poll is its own state: the next good poll clears it, but never an Approve, Deny or Revoke error.
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++seq.current;
    try {
      const res = await fetch(appPath("/api/ext/tokens"), { cache: "no-store" });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { tokens: Token[]; pending: Pending[] };
      if (ticket !== seq.current) return;
      setPending(data.pending);
      setTokens(data.tokens);
      setUnavailable(false);
    } catch {
      if (ticket === seq.current) setUnavailable(true);
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [load]);
  async function act(path: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      await post(path, body);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
      void load();
    }
  }
  const button = "rounded-full bg-white px-4 py-2 text-sm font-medium text-black disabled:opacity-50";
  const quiet = "rounded-full border border-border px-4 py-2 text-sm disabled:opacity-50";
  return (
    <div className="mt-8 space-y-8">
      <section className="space-y-3" aria-labelledby="pending-h">
        <h2 id="pending-h" className="font-semibold">Waiting for approval</h2>
        {pending.length === 0 && <p className="text-sm text-muted-foreground">No requests. Click Pair in the Saver panel to start one.</p>}
        {pending.map((p) => (
          <div key={p.pairId} className="space-y-3 rounded-xl border border-border p-5" data-testid="pair-request">
            <p className="text-xs text-muted-foreground">Check that the Saver panel shows the same code.</p>
            <p className="font-mono text-3xl tracking-widest" data-testid="user-code">{p.userCode}</p>
            <p className="text-sm">
              {p.clientName} · {p.browser}
            </p>
            <p className="text-xs text-muted-foreground">It will be able to: {SCOPES}. Nothing else.</p>
            <div className="flex gap-2">
              <button className={button} disabled={busy} onClick={() => void act(appPath("/api/ext/pair/decide"), { pairId: p.pairId, approve: true })}>
                Approve
              </button>
              <button className={quiet} disabled={busy} onClick={() => void act(appPath("/api/ext/pair/decide"), { pairId: p.pairId, approve: false })}>
                Deny
              </button>
            </div>
          </div>
        ))}
      </section>
      {(error || unavailable) && (
        <p role="alert" className="text-sm text-red-400">
          {error || "Extension connections are not available."}
        </p>
      )}
      <section className="space-y-3" aria-labelledby="tokens-h">
        <h2 id="tokens-h" className="font-semibold">Paired browsers</h2>
        {tokens.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
        {tokens.map((t) => (
          <div key={t.id} data-testid="paired-browser" className="flex items-center gap-3 rounded-xl border border-border p-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {t.name} {t.browser ? `· ${t.browser}` : ""}
              </p>
              <p className="text-xs text-muted-foreground">
                {/* The pairing time tells two browsers with the same name apart (review design/1d WARN 17). */}
                {`Paired ${when(t.createdAt)} · `}
                {t.revokedAt ? `Revoked ${when(t.revokedAt)}` : `Last used ${when(t.lastUsedAt)} · expires ${when(t.expiresAt)}`}
              </p>
            </div>
            {!t.revokedAt && (
              <button className={quiet} disabled={busy} aria-label={`Revoke ${t.name}, paired ${when(t.createdAt)}`} onClick={() => void act(appPath(`/api/ext/tokens/${encodeURIComponent(t.id)}/revoke`), {})}>
                Revoke
              </button>
            )}
          </div>
        ))}
      </section>
    </div>
  );
}
