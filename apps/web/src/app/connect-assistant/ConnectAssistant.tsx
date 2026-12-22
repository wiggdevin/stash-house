"use client";
import { Check } from "lucide-react";
import { appPath } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";

type Pending = { pairId: string; userCode: string; clientName: string; expiresAt: string };
type Token = { id: string; name: string; scopes: string[]; createdAt: string; lastUsedAt: string | null; expiresAt: string; revokedAt: string | null };

async function post(path: string, body: unknown): Promise<void> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Request failed");
}

const button = "min-h-11 rounded-full bg-white px-4 py-2 text-sm font-medium text-black disabled:opacity-50";
const quiet = "min-h-11 rounded-full border border-border px-4 py-2 text-sm hover:bg-gray-800 disabled:opacity-50";
const hint = "text-sm text-muted-foreground";
const panel = "space-y-3 rounded-xl border border-border p-4 sm:p-5";
type SetupProps = { bin: string; stable: boolean; port: string };

function Setup({ bin, stable, port }: SetupProps) {
  const [name, setName] = useState("My assistant");
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const path = /^[a-zA-Z0-9_./-]+$/.test(bin) ? bin : `'${bin.replaceAll("'", "'\\''")}'`;
  const prefix = stable ? `STASH_LIBRARY_BIN=${path} ` : "";
  const command = `${prefix}node ${path} setup --api http://127.0.0.1:${port}/api --name "${name.trim() || "My assistant"}"`;
  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }
  return (
    <section aria-labelledby="new-h" className="space-y-3">
      <h2 id="new-h" className="font-semibold">Connect a new assistant</h2>
      <ol className="list-decimal space-y-3 pl-5 text-sm marker:text-gray-400">
        <li>
          <label className="flex flex-wrap items-center gap-2">
            Assistant name
            <input className="w-48 rounded-xl border border-border bg-gray-950 px-3 py-2 text-base"
              value={name} maxLength={60} placeholder="My assistant"
              onChange={(e) => {
                setName(e.target.value.replace(/[^a-zA-Z0-9 _.\-]/g, ""));
                setCopy("idle");
              }} />
          </label>
        </li>
        <li>
          Run this command in a terminal on the computer running Stash House.
          <div className="my-2 flex flex-wrap items-start gap-3 rounded-xl bg-gray-950 p-3">
            <code className="min-w-0 grow basis-96 select-all whitespace-pre-wrap text-[13px] leading-5 text-gray-300 [overflow-wrap:anywhere]">{command}</code>
            <button className={button} aria-live="polite" onClick={copyCommand}>{copy === "copied" ? "Copied" : "Copy"}</button>
          </div>
          {copy === "failed" && <p role="alert">Select the command and copy it manually.</p>}
          <p className={hint}>Running setup again replaces the previous connection on this computer. To let an assistant that is
            already connected see previews or create boards, run setup again and tick those boxes when you approve.</p>
        </li>
        <li>
          Match the code below with your terminal, then approve.
          <p className={hint}>After approval, the terminal prints setup lines for Claude Code, Codex and other MCP clients.</p>
        </li>
      </ol>
    </section>
  );
}

function GrantBox({ id, checked, disabled, change }: { id: string; checked: boolean; disabled: boolean; change: (next: boolean) => void }) {
  return <span className="relative grid size-5 shrink-0 place-items-center">
    <input type="checkbox" className="size-5 appearance-none rounded border border-gray-400 bg-transparent checked:border-white checked:bg-white focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 forced-colors:appearance-auto"
      data-testid={id} checked={checked} disabled={disabled} onChange={e => change(e.target.checked)} />
    {checked && <Check aria-hidden className="pointer-events-none absolute size-4 text-black forced-colors:hidden" strokeWidth={3} />}
  </span>;
}

type Grants = { saves: boolean; previews: boolean; boards: boolean };
function RequestCard({ request, savesEnabled, busy, decide }: {
  request: Pending; savesEnabled: boolean; busy: boolean; decide: (approve: boolean, grants: Grants) => void;
}) {
  const [checked, setChecked] = useState(false);
  const [previews, setPreviews] = useState(false);
  const [boards, setBoards] = useState(false);
  return (
    <article className={panel} data-testid="pair-request" aria-label={request.clientName}>
      <p className="font-medium [overflow-wrap:anywhere]">{request.clientName}</p>
      <p className="font-mono text-3xl tracking-widest" data-testid="user-code">{request.userCode}</p>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <GrantBox id="allow-previews" disabled={busy} checked={previews} change={setPreviews} />
        Allow this assistant to see image previews
      </label>
      {previews && <p className={hint}>Previews are small, downscaled copies. Your original files never leave Stash House.</p>}
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <GrantBox id="allow-boards" disabled={busy} checked={boards} change={setBoards} />
        Allow this assistant to create boards
      </label>
      {boards && <p className={hint}>It can delete only boards it created itself.</p>}
      <label className="flex min-h-11 items-center gap-2 text-sm has-disabled:cursor-not-allowed has-disabled:text-muted-foreground has-disabled:opacity-60">
        <GrantBox id="allow-saves" disabled={!savesEnabled || busy} checked={savesEnabled && checked} change={setChecked} />
        Allow this assistant to save images from web addresses to my boards
      </label>
      {!savesEnabled && <p className={hint}>Saving by web address is switched off on this server.</p>}
      {savesEnabled && checked && <p className={hint}>Saved images are marked “rights not reviewed”.</p>}
      <div className="flex gap-2">
        <button className={button} disabled={busy} onClick={() => decide(true, { saves: savesEnabled && checked, previews, boards })}>Approve</button>
        <button className={quiet} disabled={busy} onClick={() => decide(false, { saves: false, previews: false, boards: false })}>Deny</button>
      </div>
    </article>
  );
}

const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const EXTRA_GRANTS: ReadonlySet<string> = new Set(["saves:create", "previews:read", "boards:create"]);
const badge = "rounded-full bg-gray-800 px-2.5 py-1 text-xs text-gray-200";

function Connection({ token, busy, revoke }: { token: Token; busy: boolean; revoke: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const remaining = Date.parse(token.expiresAt) - Date.now();
  const days = Math.ceil(remaining / 86_400_000);
  const created = new Date(token.createdAt).toLocaleString();
  return (
    <article data-testid="connected-assistant" aria-label={token.name}
      className={`flex flex-wrap items-center gap-3 rounded-xl border border-border p-4 ${token.revokedAt ? "opacity-80" : ""}`}>
      <div className="min-w-0 grow basis-96 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium [overflow-wrap:anywhere]">{token.name}</h3>
          {token.scopes.some((s) => EXTRA_GRANTS.has(s))
            ? <><span className={badge}>Reads</span>{token.scopes.includes("previews:read") && <span className={badge}>Previews</span>}
              {token.scopes.includes("boards:create") && <span className={badge}>Boards</span>}
              {token.scopes.includes("saves:create") && <span className={badge}>Saves</span>}</>
            : <span className={badge}>Reads only</span>}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>Connected {created}</span>
          <span>Last used {token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString() : "never"}</span>
          {token.revokedAt ? <span>Revoked {date(token.revokedAt)}</span> : (
            <span className={days < 14 ? "font-medium text-amber-200" : ""}>
              {days > 0 ? "Expires" : "Expired"} {date(token.expiresAt)}
              {days > 0 && ` (in ${days} ${days === 1 ? "day" : "days"})`}
            </span>
          )}
        </div>
      </div>
      {!token.revokedAt && (
        <div className="space-y-2 text-sm" onKeyDown={(event) => {
          if (confirm && event.key === "Escape") {
            setConfirm(false);
            trigger.current?.focus();
          }
        }}>
          {confirm && <p id={`confirm-${token.id}`}>Revoke this connection?</p>}
          <div className="flex gap-2">
            <button ref={trigger} className={quiet} disabled={busy} onClick={() => setConfirm(!confirm)}
              aria-describedby={confirm ? `confirm-${token.id}` : undefined}
              aria-label={confirm ? "Cancel" : `Revoke ${token.name}, connected ${created}`}>
              {confirm ? "Cancel" : "Revoke"}
            </button>
            {confirm && <button className={button} disabled={busy} onClick={revoke}
              aria-label={`Yes, revoke ${token.name}, connected ${created}`}>Yes, revoke</button>}
          </div>
        </div>
      )}
    </article>
  );
}

export function ConnectAssistant({ pair, savesEnabled, ...setup }: SetupProps & { pair: string | null; savesEnabled: boolean }) {
  const [data, setData] = useState<{ pending: Pending[]; tokens: Token[] }>();
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const tokensHeading = useRef<HTMLHeadingElement>(null);
  const [notice, setNotice] = useState<{ approvedAtCount: number } | "revoked" | null>(null);
  const approved = notice !== null && notice !== "revoked";
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(null), 10_000);
    return () => clearTimeout(timeout);
  }, [notice]);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++seq.current;
    try {
      const res = await fetch(appPath("/api/assistant/tokens"), { cache: "no-store" });
      if (!res.ok) throw new Error();
      const result = await res.json();
      if (ticket !== seq.current) return;
      setData(result);
      setUnavailable(false);
      setNotice((prev) => prev && prev !== "revoked" && result.tokens.length > prev.approvedAtCount ? null : prev);
    } catch {
      if (ticket === seq.current) setUnavailable(true);
    }
  }, []);
  useEffect(() => {
    if (busy) return;
    if (!approved) void load();
    const timer = setInterval(load, 2000);
    return () => {
      clearInterval(timer);
      seq.current++;
    };
  }, [load, busy, approved]);

  async function act(path: string, body: unknown, action: "revoke" | "deny" | { approvedId: string }) {
    setBusy(true);
    setError("");
    try {
      await post(path, body);
      if (typeof action === "object") {
        setNotice({ approvedAtCount: data?.tokens.length ?? 0 });
        pendingHeading.current?.focus();
        setData((prev) => prev && { ...prev, pending: prev.pending.filter((p) => p.pairId !== action.approvedId) });
      } else if (action === "revoke") {
        setNotice("revoked");
        tokensHeading.current?.focus();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  const pending = data?.pending.filter((p) => !pair || p.pairId === pair) ?? [];
  const active = data?.tokens.filter((t) => !t.revokedAt) ?? [];
  const revoked = data?.tokens.filter((t) => t.revokedAt) ?? [];
  const row = (t: Token) => (
    <Connection key={t.id} token={t} busy={busy}
      revoke={() => void act(appPath(`/api/assistant/tokens/${encodeURIComponent(t.id)}/revoke`), {}, "revoke")} />
  );
  return (
    <div className="mt-7 space-y-7">
      <Setup {...setup} />
      {unavailable && <p role="alert" className="text-sm text-red-400">Assistant connections are unavailable. Retrying…</p>}
      <section className="space-y-3" aria-labelledby="pending-h">
        <h2 ref={pendingHeading} tabIndex={-1} id="pending-h" className="font-semibold">Waiting for approval</h2>
        <p role="status" className={hint}>
          {busy ? "Updating connection…" : approved ? "Approved. Return to your terminal." :
            notice === "revoked" ? "Connection revoked." : !data && !unavailable ? "Loading connections…" : ""}
        </p>
        {data && !approved && !pending.length && <p className={hint}>No pending requests.
          {pair && <> <a className="underline" href={appPath("/connect-assistant")}>View all requests</a></>}
        </p>}
        {pending.map((p) => (
          <RequestCard key={p.pairId} request={p} savesEnabled={savesEnabled} busy={busy}
            decide={(approve, g) => void act(appPath("/api/assistant/pair/decide"),
              { pairId: p.pairId, approve, allowSaves: g.saves, allowPreviews: g.previews, allowBoards: g.boards }, approve ? { approvedId: p.pairId } : "deny")} />
        ))}
      </section>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {data && <section className="space-y-3" aria-labelledby="tokens-h">
        <h2 ref={tokensHeading} tabIndex={-1} id="tokens-h" className="font-semibold">Connected assistants</h2>
        {!active.length && <p className={hint}>No connected assistants.</p>}
        {active.map(row)}
        {!!revoked.length && (
          <details className="space-y-3">
            <summary className="cursor-pointer py-3 text-sm text-gray-300 focus-visible:outline-2">Revoked ({revoked.length})</summary>
            {revoked.map(row)}
          </details>
        )}
      </section>}
    </div>
  );
}
