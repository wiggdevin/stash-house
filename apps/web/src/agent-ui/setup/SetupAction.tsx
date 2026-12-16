"use client";
import { useLayoutEffect, useRef, useState } from "react";
import { SETUP_GRANT_MS, SETUP_MAX_PICKS, setupAction, setupPlan, type SetupPlan, type SetupPreview, type SetupStatus } from "@/contracts/workspace-setup";
import { cn } from "@/lib/cn";
import { establishOwner, failure, ReviewError, useExpired } from "../review/connect";
import { clients, primary, ReviewDialog, target } from "../review/Dialog";
import { discard, request, smaller, tooLarge, usePersonalSetup } from "./connect";
import { SetupDetails } from "./SetupList";

type Picks = SetupPlan["picks"];
const count = (n: number) => n === 1 ? "1 pick" : n + " picks";
const field = "mt-1 h-9 w-full min-w-0 rounded-lg border border-border bg-gray-900 px-2 text-sm text-white outline-none focus-visible:ring-2 focus-visible:ring-gray-300 max-sm:h-11 pointer-coarse:h-11";

export function SetupAction({ picks, stale }: { picks: Picks; stale?: boolean }) {
  const enabled = usePersonalSetup();
  const [opened, setOpened] = useState<string | null>(null);
  const selection = enabled && picks.length && !stale ? JSON.stringify(picks) : null;
  // A different selection retires the dialog, even if the original picks later return.
  useLayoutEffect(() => {
    if (opened && selection !== opened) setOpened(null);
  }, [selection, opened]);
  if (!enabled || !picks.length) return null;
  return (
    <>
      <button type="button" className={cn(target, "bg-gray-800 hover:bg-gray-700")} aria-haspopup="dialog"
        disabled={stale} onClick={() => setOpened(selection)}>Setup</button>
      {stale && <span role="status" className="text-xs text-amber-200">Select visible items for setup.</span>}
      {opened && selection === opened && <SetupDialog picks={picks} close={() => setOpened(null)} />}
    </>
  );
}

function SetupDialog({ picks, close }: { picks: Picks; close: () => void }) {
  const [names, setNames] = useState<Omit<SetupPlan, "picks">>({ agentName: "", boardTitle: "", canvasTitle: "", client: "claude-code" });
  const [preview, setPreview] = useState<SetupPreview | null>(null);
  const [approved, setApproved] = useState<{ requestId: string; setup?: SetupStatus } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const token = useRef("");
  const flight = useRef<AbortController | null>(null);
  const hold = useRef<string | null>(null);
  const parsed = setupPlan.safeParse({ ...names, picks });
  const problem = picks.length > SETUP_MAX_PICKS ? `Select up to ${SETUP_MAX_PICKS} picks.`
    : tooLarge({ action: "setupPreview", plan: parsed.data ?? { ...names, picks } }) ? smaller
    : parsed.error?.issues.some(i => i.path[0] === "picks") ? "Check your selection and select each item or part once." : "";

  function release() {
    if (hold.current) discard(hold.current);
    hold.current = null;
  }
  useLayoutEffect(() => () => {
    flight.current?.abort();
    release();
    token.current = "";
  }, []);

  async function prepare() {
    if (!parsed.success || problem || flight.current) return;
    const plan = parsed.data;
    const controller = flight.current = new AbortController();
    setBusy(true);
    setError("");
    try {
      await establishOwner(controller.signal);
      if (controller.signal.aborted) return;
      const { preview: next } = await request({ action: "setupPreview", plan }, controller.signal);
      if (!setupAction.safeParse({ action: "setupApprove", requestId: next.requestId }).success) throw new Error();
      if (controller.signal.aborted) return discard(next.requestId);
      const resolved = setupPlan.safeParse(next.plan);
      if (!resolved.success || JSON.stringify(resolved.data) !== JSON.stringify(plan) ||
          !Array.isArray(next.titles) || next.titles.length !== picks.length || !next.titles.every(t => typeof t === "string") ||
          typeof next.destination !== "string" || !next.destination.trim() || !Number.isFinite(next.expires)) {
        discard(next.requestId);
        setError("The preview did not match your selection. Try again.");
        return;
      }
      hold.current = next.requestId;
      setPreview(next);
    } catch (e) {
      if (!controller.signal.aborted) setError(failure(e));
    } finally {
      flight.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function approve() {
    if (!preview || hold.current !== preview.requestId || flight.current || preview.expires <= Date.now()) return;
    const { requestId } = preview;
    const controller = flight.current = new AbortController();
    setBusy(true);
    try {
      const result = await request({ action: "setupApprove", requestId }, controller.signal);
      if (controller.signal.aborted) return;
      const { plan } = preview;
      const { setup } = result;
      if (setup.requestId !== requestId || setup.agentName !== plan.agentName || setup.client !== plan.client ||
          setup.boardTitle !== plan.boardTitle || setup.canvasTitle !== plan.canvasTitle || setup.count !== plan.picks.length ||
          typeof result.token !== "string" || !result.token) throw new Error();
      hold.current = null;
      token.current = result.token;
      setApproved({ requestId, setup });
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ReviewError && e.status < 500) {
        release();
        setError(failure(e));
      } else {
        // Approval may have succeeded. Recover its status without replaying it or issuing a second token.
        hold.current = null;
        setApproved({ requestId });
      }
    } finally {
      flight.current = null;
      if (!controller.signal.aborted) {
        setPreview(null);
        setBusy(false);
      }
    }
  }

  return (
    <ReviewDialog title={approved ? "Workspace setup" : preview ? "Check workspace setup" : "New board and canvas"}
      comparing={!!approved} busy={busy && !!preview} close={close}>
      {approved ? (
        <SetupDetails {...approved} token={token} />
      ) : preview ? (
        <Confirmation preview={preview} busy={busy} approve={approve} edit={() => { release(); setPreview(null); }} />
      ) : (
        <form className="space-y-4" onSubmit={e => { e.preventDefault(); void prepare(); }}>
          <p>Save {count(picks.length)} on a new board and create a blank canvas. Preview before inviting an agent.</p>
          <fieldset className="grid min-w-0 gap-3 text-xs sm:grid-cols-2" disabled={busy}>
            {([["boardTitle", "Board name"], ["canvasTitle", "Canvas name"], ["agentName", "Agent name"]] as const).map(([key, label]) => (
              <label key={key} className="min-w-0">{label}
                <input className={field} autoComplete="off" required maxLength={key === "agentName" ? 60 : 200}
                  value={names[key]} onChange={e => { setNames({ ...names, [key]: e.target.value }); setError(""); }} />
              </label>
            ))}
            <label className="min-w-0">Destination
              <select aria-label="Destination" className={field} value={names.client}
                onChange={e => { setNames({ ...names, client: e.target.value as SetupPlan["client"] }); setError(""); }}>
                {Object.entries(clients).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
          </fieldset>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {(problem || error) && <p role="alert" className="flex-1 text-xs text-amber-200">{problem || error}</p>}
            <button type="submit" className={primary} disabled={busy || !!problem || !parsed.success}>{busy ? "Preparing…" : "Preview"}</button>
          </div>
        </form>
      )}
    </ReviewDialog>
  );
}

function Confirmation({ preview, busy, approve, edit }: {
  preview: SetupPreview; busy: boolean; approve: () => void; edit: () => void;
}) {
  const { plan, titles, destination } = preview;
  const expired = useExpired(preview.expires);
  const [showIds, setShowIds] = useState(false);
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:block sm:space-y-3">
          {[["Board", plan.boardTitle], ["Blank canvas", plan.canvasTitle], ["Workspace", destination], ["Agent", plan.agentName + " · " + clients[plan.client]]].map(([label, value]) => (
            <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="whitespace-pre-wrap font-medium text-white">{value}</dd></div>
          ))}
        </dl>
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-1">
            <h3 className="text-xs text-muted-foreground">{count(plan.picks.length)} to save on the board</h3>
            <button type="button" className={target} onClick={() => setShowIds(value => !value)}>
              {showIds ? "Hide IDs" : "Show IDs"}
            </button>
          </div>
          <ol tabIndex={0} aria-label="Board picks" className="max-h-[32dvh] divide-y divide-white/[.06] overflow-auto rounded-xl bg-gray-900 px-3 focus-visible:ring-2 focus-visible:ring-gray-300">
            {plan.picks.map(({ itemId, part }, i) => (
              <li className="py-2" key={i}>
                <div className="flex min-h-6 items-center justify-between gap-3">
                  <span className="whitespace-pre-wrap text-white">{titles[i] || itemId}</span>
                  <span className="max-w-1/2 shrink-0 text-right text-xs text-gray-300">{part ?? "Whole item"}</span>
                </div>
                {showIds && <p className="text-xs text-muted-foreground">{itemId}</p>}
              </li>
            ))}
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
