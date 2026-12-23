"use client";
import { PanelsTopLeft } from "lucide-react";
import { Row } from "@/ui";
import { appPath } from "@stash/schema";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SETUP_GRANT_MS, SETUP_MAX_PICKS, setupAction, setupPlan, type SetupPlan, type SetupPreview, type SetupStatus } from "@/contracts/workspace-setup";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { discardSetup as discard, establishOwner, failure, formatTime, mcpUrl, ReviewError, setupRequest as request, smaller, tooLarge, useConnectPoll, useExpired, usePersonalSetup } from "../review/connect";
import { CARD, clients, field as baseField, primary, ReviewDialog, target } from "../review/Reviews";
import { plural } from "../shared";

type Picks = SetupPlan["picks"];
type Detail = { requestId: string; setup?: SetupStatus; token: RefObject<string> };
const field = "mt-1 " + baseField;
export function SetupList() { return usePersonalSetup() ? <section className="space-y-2"><h2 className="font-semibold">Workspace setups</h2><Setups /></section> : null; }

function Setups({ detail }: { detail?: Detail }) {
  const [rows, setRows] = useState<SetupStatus[] | null>(detail?.setup ? [detail.setup] : null), [readError, setReadError] = useState("");
  const [refusal, setRefusal] = useState<{ id: string; message: string } | null>(null), [busy, setBusy] = useState(false), [retry, setRetry] = useState(0);
  const reading = useRef<AbortController | null>(null), requestId = detail?.requestId, token = detail?.token;
  const error = refusal && rows?.some((r) => r.requestId === refusal.id && r.status === "waiting") ? refusal.message : readError;

  useConnectPoll(!busy, async (signal) => {
    const ctrl = new AbortController(); reading.current = ctrl;
    signal.addEventListener("abort", () => ctrl.abort(), { once: true });
    try {
      const { setups } = await request({ action: "setupList" }, ctrl.signal);
      if (ctrl.signal.aborted) return "stop";
      const next = setups.filter((r) => !requestId || requestId === r.requestId);
      setRows(next); setReadError("");
      if (!next.some((r) => r.status === "waiting")) { if (token) token.current = ""; return requestId ? "stop" : "focus"; }
      return "poll";
    } catch (e) { if (ctrl.signal.aborted) return "stop"; setReadError(failure(e)); return "poll"; }
  }, [retry, requestId, token]);

  async function revoke(id: string) {
    if (busy || reading.current?.signal.aborted) return;
    reading.current?.abort(); setBusy(true); setRefusal(null);
    try { await request({ action: "setupCancel", requestId: id }); if (token) token.current = ""; setRows((cur) => cur?.map((r) => (r.requestId === id ? { ...r, status: "revoked" } : r)) ?? null); }
    catch (e) { setRefusal({ id, message: failure(e) }); } finally { setBusy(false); }
  }
  return (
    <>
      {error && <p role="alert" className="text-xs text-amber-200">{error}</p>}
      {rows?.length === 0 && <p className="text-sm text-muted-foreground" role="status">{detail ? "This setup is unavailable." : "Select items in the library or saves on a board and choose Setup."}</p>}
      {rows?.map((row) => <SetupCard key={row.requestId} row={row} busy={busy} revoke={revoke} token={detail?.setup && token} />)}
      {(readError || (detail && !rows?.length)) && <button type="button" className={target} onClick={() => setRetry((n) => n + 1)}>Refresh status</button>}
    </>
  );
}

function SetupCard({ row, busy, revoke, token }: { row: SetupStatus; busy: boolean; revoke: (id: string) => void; token?: RefObject<string> }) {
  const expired = useExpired(row.expires), status = row.status === "waiting" && expired ? "expired" : row.status, heading = useRef<HTMLHeadingElement>(null), result = row.result;
  const link = cn(target, "inline-flex items-center bg-gray-800 hover:bg-gray-700"), [copyState, setCopyState] = useState<"ready" | "copying" | "copied" | "failed">("ready"), copying = useRef(false);
  useLayoutEffect(() => { if (token && status !== "waiting") token.current = ""; if (token && document.activeElement === document.body) heading.current?.focus({ preventScroll: true }); }, [token, status, busy]);
  async function copy() {
    if (!token?.current || busy || copying.current || Date.now() >= row.expires) return;
    copying.current = true; setCopyState("copying");
    try { await navigator.clipboard.writeText(token.current); token.current = ""; setCopyState("copied"); } catch { setCopyState("failed"); } finally { copying.current = false; }
  }
  return (
    <article className={cn(CARD, "text-sm wrap-anywhere")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={heading} tabIndex={-1} className="font-medium text-white outline-none">{row.agentName} · {clients[row.client]}</h3>
        <p className="text-xs text-muted-foreground" role="status">{status[0]!.toUpperCase() + status.slice(1)}{status === "waiting" && " · Expires " + formatTime(row.expires)}</p>
      </div>
      <div className="text-[13px] text-gray-300"><p>Board · {row.boardTitle} · {plural(row.count, "pick")}</p><p>Blank canvas · {row.canvasTitle}</p></div>
      {status === "waiting" && <>
        {token && (
          <div className="space-y-2 border-t border-white/[.06] pt-3 text-[13px] leading-5">
            <p>Copy once before closing. Set the invitation privately as <code>STASH_SETUP_TOKEN</code> in a fresh {clients[row.client]} client. Keep it out of chat, links and commands.</p>
            <p>HTTP MCP · <code className="select-all text-xs text-white">{mcpUrl()}</code></p>
            <p>{row.client === "codex" ? <>Set <code>bearer_token_env_var = "STASH_SETUP_TOKEN"</code>.</> : <>Set the Authorization header to <code>{"Bearer ${STASH_SETUP_TOKEN}"}</code>.</>} Call <code>setup_workspace</code> with <code>{"{}"}</code>.</p>
            <button type="button" className={primary} aria-disabled={busy || copyState === "copying" || copyState === "copied"} onClick={copy}>{copyState === "copied" ? <span role="status">Invitation copied.</span> : "Copy invitation"}</button>
            {copyState === "failed" && <p role="alert" className="text-amber-200">Allow clipboard access and try again.</p>}
          </div>
        )}
        <button type="button" aria-label={"Revoke setup for " + row.agentName} className={cn(target, "border border-gray-700")} disabled={busy} onClick={() => revoke(row.requestId)}>Revoke</button>
      </>}
      {status === "completed" && result?.requestId === row.requestId && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="mr-auto">{result.added} added · {result.existing} existing</p>
          {result.board.href === appPath("/b/" + encodeURIComponent(result.board.id)) && <ScopedAnchor className={link} href={result.board.href}>Open board</ScopedAnchor>}
          {result.canvas.href === appPath("/canvas/" + encodeURIComponent(result.canvas.id)) && <ScopedAnchor className={link} href={result.canvas.href}>Open canvas</ScopedAnchor>}
        </div>
      )}
    </article>
  );
}

export function SetupAction({ picks, stale, menu }: { menu?: boolean; picks: Picks; stale?: boolean }) {
  const enabled = usePersonalSetup(), [opened, setOpened] = useState<string | null>(null), selection = enabled && picks.length && !stale ? JSON.stringify(picks) : null;
  useLayoutEffect(() => { if (opened && selection !== opened) setOpened(null); }, [selection, opened]);
  if (!enabled || !picks.length) return null;
  return <>
    {menu ? <Row aria-haspopup="dialog" disabled={stale} onClick={() => setOpened(selection)}>
      <PanelsTopLeft aria-hidden className="size-4" />Setup
    </Row> : <button type="button" className={cn(target, "bg-gray-800 hover:bg-gray-700")} aria-haspopup="dialog" disabled={stale} onClick={() => setOpened(selection)}>Setup</button>}
    {stale && <span role="status" className="text-xs text-amber-200">Select visible items for setup.</span>}
    {opened && selection === opened && <SetupDialog picks={picks} close={() => setOpened(null)} />}
  </>;
}

function SetupDialog({ picks, close }: { picks: Picks; close: () => void }) {
  const [names, setNames] = useState<Omit<SetupPlan, "picks">>({ agentName: "", boardTitle: "", canvasTitle: "", client: "claude-code" });
  const [preview, setPreview] = useState<SetupPreview | null>(null), [approved, setApproved] = useState<{ requestId: string; setup?: SetupStatus } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), token = useRef(""), flight = useRef<AbortController | null>(null), hold = useRef<string | null>(null);
  const parsed = setupPlan.safeParse({ ...names, picks });
  const problem = picks.length > SETUP_MAX_PICKS ? `Select up to ${SETUP_MAX_PICKS} picks.` : tooLarge({ action: "setupPreview", plan: parsed.data ?? { ...names, picks } }) ? smaller : parsed.error?.issues.some((i) => i.path[0] === "picks") ? "Check your selection and select each item or part once." : "";
  const release = () => { if (hold.current) discard(hold.current); hold.current = null; };
  useLayoutEffect(() => () => { flight.current?.abort(); release(); token.current = ""; }, []);

  async function prepare() {
    if (!parsed.success || problem || flight.current) return;
    const plan = parsed.data, ctrl = (flight.current = new AbortController()); setBusy(true); setError("");
    try {
      await establishOwner(ctrl.signal);
      if (ctrl.signal.aborted) return;
      const { preview: next } = await request({ action: "setupPreview", plan }, ctrl.signal);
      if (!setupAction.safeParse({ action: "setupApprove", requestId: next.requestId }).success) throw new Error();
      if (ctrl.signal.aborted) return discard(next.requestId);
      const resolved = setupPlan.safeParse(next.plan);
      if (!resolved.success || JSON.stringify(resolved.data) !== JSON.stringify(plan) || !Array.isArray(next.titles) || next.titles.length !== picks.length || !next.titles.every((t) => typeof t === "string") || typeof next.destination !== "string" || !next.destination.trim() || !Number.isFinite(next.expires)) { discard(next.requestId); return setError("The preview did not match your selection. Try again."); }
      hold.current = next.requestId; setPreview(next);
    } catch (e) { if (!ctrl.signal.aborted) setError(failure(e)); } finally { flight.current = null; if (!ctrl.signal.aborted) setBusy(false); }
  }
  async function approve() {
    if (!preview || hold.current !== preview.requestId || flight.current || preview.expires <= Date.now()) return;
    const { requestId, plan } = preview, ctrl = (flight.current = new AbortController()); setBusy(true);
    try {
      const res = await request({ action: "setupApprove", requestId }, ctrl.signal);
      if (ctrl.signal.aborted) return;
      const { setup } = res;
      if (setup.requestId !== requestId || setup.agentName !== plan.agentName || setup.client !== plan.client || setup.boardTitle !== plan.boardTitle || setup.canvasTitle !== plan.canvasTitle || setup.count !== plan.picks.length || typeof res.token !== "string" || !res.token) throw new Error();
      hold.current = null; token.current = res.token; setApproved({ requestId, setup });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (e instanceof ReviewError && e.status < 500) { release(); setError(failure(e)); } else { hold.current = null; setApproved({ requestId }); }
    } finally { flight.current = null; if (!ctrl.signal.aborted) { setPreview(null); setBusy(false); } }
  }

  return (
    <ReviewDialog title={approved ? "Workspace setup" : preview ? "Check workspace setup" : "New board and canvas"} comparing={!!approved} busy={busy && !!preview} close={close}>
      {approved ? <>{!approved.setup && <p role="alert">Could not confirm approval. Check the status here or in Connect before trying again. Revoke any unused invitation.</p>}<Setups detail={{ ...approved, token }} /><p className="text-xs text-muted-foreground">Reopen Workspace setups in Connect to check progress. This history clears on restart.</p></>
        : preview ? <Confirmation preview={preview} busy={busy} approve={approve} edit={() => { release(); setPreview(null); }} /> : (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void prepare(); }}>
            <p>Save {plural(picks.length, "pick")} on a new board and create a blank canvas. Preview before inviting an agent.</p>
            <fieldset className="grid min-w-0 gap-3 text-xs sm:grid-cols-2" disabled={busy}>
              {([["boardTitle", "Board name"], ["canvasTitle", "Canvas name"], ["agentName", "Agent name"]] as const).map(([key, label]) => (
                <label key={key} className="min-w-0">{label}<input className={field} autoComplete="off" required maxLength={key === "agentName" ? 60 : 200} value={names[key]} onChange={(e) => { setNames({ ...names, [key]: e.target.value }); setError(""); }} /></label>
              ))}
              <label className="min-w-0">Destination<select aria-label="Destination" className={field} value={names.client} onChange={(e) => { setNames({ ...names, client: e.target.value as SetupPlan["client"] }); setError(""); }}>{Object.entries(clients).map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select></label>
            </fieldset>
            <div className="flex flex-wrap items-center justify-end gap-2">{(problem || error) && <p role="alert" className="flex-1 text-xs text-amber-200">{problem || error}</p>}<button type="submit" className={primary} disabled={busy || !!problem || !parsed.success}>{busy ? "Preparing…" : "Preview"}</button></div>
          </form>
        )}
    </ReviewDialog>
  );
}

function Confirmation({ preview, busy, approve, edit }: { preview: SetupPreview; busy: boolean; approve: () => void; edit: () => void }) {
  const { plan, titles, destination } = preview, expired = useExpired(preview.expires), [showIds, setShowIds] = useState(false);
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:block sm:space-y-3">{[["Board", plan.boardTitle], ["Blank canvas", plan.canvasTitle], ["Workspace", destination], ["Agent", `${plan.agentName} · ${clients[plan.client]}`]].map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap font-medium text-white">{value}</dd></div>)}</dl>
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-1"><h3 className="text-xs text-muted-foreground">{plural(plan.picks.length, "pick")} to save on the board</h3><button type="button" className={target} onClick={() => setShowIds((v) => !v)}>{showIds ? "Hide IDs" : "Show IDs"}</button></div>
          <ol tabIndex={0} aria-label="Board picks" className="max-h-[32dvh] divide-y divide-white/[.06] overflow-auto rounded-xl bg-gray-900 px-3 focus-visible:ring-2 focus-visible:ring-gray-300">
            {plan.picks.map(({ itemId, part }, i) => <li className="py-2" key={i}><div className="flex min-h-6 items-center justify-between gap-3"><span className="whitespace-pre-wrap text-white">{titles[i] || itemId}</span><span className="max-w-1/2 shrink-0 text-right text-xs text-gray-300">{part ?? "Whole item"}</span></div>{showIds && <p className="text-xs text-muted-foreground">{itemId}</p>}</li>)}
          </ol>
        </div>
      </div>
      <div className="space-y-2 border-t border-white/[.06] pt-3 text-[13px] leading-5">
        <p>The agent can save these picks on a new board and create a blank canvas once. The invitation grants no canvas access. Item placement needs separate approval.</p>
        <p>Share privately. Anyone with the invitation can use it for up to {SETUP_GRANT_MS / 60_000} minutes or until restart. Stash House won’t contact the agent or change existing connections.</p>
      </div>
      <div className="sticky bottom-0 -mx-4 -mb-4 flex flex-wrap items-center justify-end gap-2 border-t border-white/[.06] bg-gray-950 px-4 py-3">
        {expired && <p role="alert" className="mr-auto text-amber-200">Preview expired. Preview again to approve.</p>}
        <button type="button" disabled={busy} className={target} onClick={edit}>Edit</button>
        {!expired && <button type="button" disabled={busy} className={primary} onClick={approve}>{busy ? "Approving…" : "Approve once"}</button>}
      </div>
    </>
  );
}
