"use client";
import { Check } from "lucide-react";
import { appPath } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Field, SectionHeader, Surface } from "@/ui";

type Pending = { pairId: string; userCode: string; clientName: string; expiresAt: string };
type Token = { id: string; name: string; scopes: string[]; createdAt: string; lastUsedAt: string | null; expiresAt: string; revokedAt: string | null };

async function post(path: string, body: unknown): Promise<void> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Request failed");
}

// SectionHeader's look, for the two headings that take focus after an action.
const heading = "text-sm2 font-medium text-muted-foreground";
const hint = "text-sm text-muted-foreground";
type SetupProps = { bin: string; stable: boolean; port: string };

function Setup({ bin, stable, port, waiting }: SetupProps & { waiting: boolean }) {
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
      <SectionHeader><span id="new-h">Connect a new assistant</span></SectionHeader>
      <ol className="list-decimal space-y-4 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <Field label="Assistant name" value={name} maxLength={60} placeholder="My assistant"
            onChange={(e) => {
              setName(e.target.value.replace(/[^a-zA-Z0-9 _.\-]/g, ""));
              setCopy("idle");
            }} />
        </li>
        <li>
          Run this in a terminal on the computer running Stash House.
          <Surface variant="raised" className="my-2 flex flex-wrap items-center gap-stack p-3">
            <code className="min-w-0 grow basis-96 select-all whitespace-pre-wrap text-xs leading-5 [overflow-wrap:anywhere]">{command}</code>
            <Button variant={waiting ? "secondary" : "primary"} aria-live="polite" onClick={copyCommand}>{copy === "copied" ? "Copied" : "Copy"}</Button>
          </Surface>
          {copy === "failed" && <p role="alert" className="text-destructive">Select the command and copy it manually.</p>}
          <p className={hint}>Running it again replaces the previous connection on this computer. To let a connected assistant
            see previews or create boards, run it again and tick those boxes when you approve.</p>
        </li>
        <li>
          Approve the request above when the codes match.
          <p className={hint}>The terminal then prints setup lines for Claude Code, Codex and other MCP clients.</p>
        </li>
      </ol>
    </section>
  );
}

function GrantBox({ id, checked, disabled, change }: { id: string; checked: boolean; disabled: boolean; change: (next: boolean) => void }) {
  return <span className="relative grid size-5 shrink-0 place-items-center">
    <input type="checkbox" className="size-5 appearance-none border border-gray-400 bg-transparent checked:border-white checked:bg-white focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 forced-colors:appearance-auto"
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
    <Surface role="article" variant="raised" className="space-y-3" data-testid="pair-request" aria-label={request.clientName}>
      <p className="font-medium [overflow-wrap:anywhere]">{request.clientName}</p>
      <p className="font-mono text-3xl tracking-widest" data-testid="user-code">{request.userCode}</p>
      <p className={hint}>Check that your terminal shows the same code.</p>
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
        <Button disabled={busy} onClick={() => decide(true, { saves: savesEnabled && checked, previews, boards })}>Approve</Button>
        <Button variant="quiet" disabled={busy} onClick={() => decide(false, { saves: false, previews: false, boards: false })}>Deny</Button>
      </div>
    </Surface>
  );
}

const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const EXTRA_GRANTS: ReadonlySet<string> = new Set(["saves:create", "previews:read", "boards:create"]);

function Connection({ token, busy, revoke }: { token: Token; busy: boolean; revoke: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const remaining = Date.parse(token.expiresAt) - Date.now();
  const days = Math.ceil(remaining / 86_400_000);
  const created = new Date(token.createdAt).toLocaleString();
  return (
    <article data-testid="connected-assistant" aria-label={token.name}
      className="flex flex-wrap items-center gap-stack rounded-row bg-surface px-4 py-3">
      <div className="min-w-0 grow basis-52 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{token.name}</h3>
          {token.scopes.some((s) => EXTRA_GRANTS.has(s))
            ? <><Badge>Reads</Badge>{token.scopes.includes("previews:read") && <Badge>Previews</Badge>}
              {token.scopes.includes("boards:create") && <Badge>Boards</Badge>}
              {token.scopes.includes("saves:create") && <Badge>Saves</Badge>}</>
            : <Badge>Reads only</Badge>}
        </div>
        <p className="text-xs text-muted-foreground">
          Connected {created} · Last used {token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString() : "never"} ·{" "}
          {token.revokedAt ? <span>Revoked {date(token.revokedAt)}</span> : (
            <span className={days < 14 ? "font-medium text-foreground" : ""}>
              {days > 0 ? "Expires" : "Expired"} {date(token.expiresAt)}
              {days > 0 && ` (in ${days} ${days === 1 ? "day" : "days"})`}
            </span>
          )}
        </p>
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
            <Button ref={trigger} variant="quiet" disabled={busy} onClick={() => setConfirm(!confirm)}
              aria-describedby={confirm ? `confirm-${token.id}` : undefined}
              aria-label={confirm ? "Cancel" : `Revoke ${token.name}, connected ${created}`}>
              {confirm ? "Cancel" : "Revoke"}
            </Button>
            {confirm && <Button variant="danger" disabled={busy} onClick={revoke}
              aria-label={`Yes, revoke ${token.name}, connected ${created}`}>Yes, revoke</Button>}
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
    <div className="mt-8 space-y-8">
      {unavailable && <p role="alert" className="text-sm text-destructive">Assistant connections are unavailable. Retrying…</p>}
      <section className="space-y-3" aria-labelledby="pending-h">
        <h2 ref={pendingHeading} tabIndex={-1} id="pending-h" className={heading}>Waiting for approval</h2>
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
      {/* Approve sits above setup and Revoke below it, so the error stays in view for both. */}
      {error && <p role="alert" className="sticky top-3 z-10 rounded-row bg-raised px-4 py-3 text-sm text-destructive">{error}</p>}
      <Setup {...setup} waiting={pending.length > 0} />
      {data && <section className="space-y-3" aria-labelledby="tokens-h">
        <h2 ref={tokensHeading} tabIndex={-1} id="tokens-h" className={heading}>Connected assistants</h2>
        {!active.length && <p className={hint}>No connected assistants.</p>}
        {active.map(row)}
        {!!revoked.length && (
          <details className="space-y-3">
            <summary className="cursor-pointer py-3 text-sm text-muted-foreground focus-visible:outline-2">Revoked ({revoked.length})</summary>
            {revoked.map(row)}
          </details>
        )}
      </section>}
    </div>
  );
}
