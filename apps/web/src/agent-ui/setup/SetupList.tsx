"use client";
import { appPath } from "@stash/schema";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { SetupStatus } from "@/contracts/workspace-setup";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { failure, useExpired } from "../review/connect";
import { clients, primary, target } from "../review/Dialog";
import { request, usePersonalSetup } from "./connect";

type Detail = { requestId: string; setup?: SetupStatus; token: RefObject<string> };

export function SetupList() {
  if (!usePersonalSetup()) return null;
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Workspace setups</h2>
      <Setups />
    </section>
  );
}

export function SetupDetails(detail: Detail) {
  return (
    <>
      {!detail.setup && <p role="alert">Could not confirm approval. Check the status here or in Connect before trying again. Revoke any unused invitation.</p>}
      <Setups detail={detail} />
      <p className="text-xs text-muted-foreground">Reopen Workspace setups in Connect to check progress. This history clears on restart.</p>
    </>
  );
}

function Setups({ detail }: { detail?: Detail }) {
  const [rows, setRows] = useState<SetupStatus[] | null>(detail?.setup ? [detail.setup] : null);
  const [readError, setReadError] = useState("");
  const [refusal, setRefusal] = useState<{ id: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const reading = useRef<AbortController | null>(null);
  const requestId = detail?.requestId;
  const token = detail?.token;
  const error = refusal && rows?.some(row => row.requestId === refusal.id && row.status === "waiting") ? refusal.message : readError;

  useLayoutEffect(() => {
    if (busy) return;
    const controller = reading.current = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const { setups } = await request({ action: "setupList" }, controller.signal);
        if (controller.signal.aborted) return;
        const next = setups.filter(row => !requestId || requestId === row.requestId);
        setRows(next);
        setReadError("");
        if (!next.some(row => row.status === "waiting")) {
          if (token) token.current = "";
          if (!requestId) window.addEventListener("focus", load, { once: true });
          return;
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        setReadError(failure(e));
      }
      timer = setTimeout(load, 2000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", load);
    };
  }, [busy, retry, requestId, token]);

  async function revoke(id: string) {
    if (busy || reading.current?.signal.aborted) return;
    reading.current?.abort();
    setBusy(true);
    setRefusal(null);
    try {
      await request({ action: "setupCancel", requestId: id });
      if (token) token.current = "";
      setRows(current => current?.map(row => row.requestId === id ? { ...row, status: "revoked" } : row) ?? null);
    } catch (e) {
      setRefusal({ id, message: failure(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && <p role="alert" className="text-xs text-amber-200">{error}</p>}
      {rows?.length === 0 && <p className="text-sm text-muted-foreground" role="status">
        {detail ? "This setup is unavailable." : "Select items in the library or saves on a board and choose Setup."}
      </p>}
      {rows?.map(row => (
        <Status key={row.requestId} row={row} busy={busy} revoke={revoke} token={detail?.setup && token} />
      ))}
      {(readError || (detail && !rows?.length)) && <button type="button" className={target} onClick={() => setRetry(n => n + 1)}>Refresh status</button>}
    </>
  );
}

function Status({ row, busy, revoke, token }: {
  row: SetupStatus; busy: boolean; revoke: (id: string) => void; token?: RefObject<string>;
}) {
  const expired = useExpired(row.expires);
  const status = row.status === "waiting" && expired ? "expired" : row.status;
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (token && status !== "waiting") token.current = "";
    if (token && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [token, status, busy]);
  const result = row.result;
  const link = cn(target, "inline-flex items-center bg-gray-800 hover:bg-gray-700");
  return (
    <article className="space-y-3 rounded-xl border border-white/[.06] bg-gray-900 p-3 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={heading} tabIndex={-1} className="font-medium text-white outline-none">{row.agentName} · {clients[row.client]}</h3>
        <p className="text-xs text-muted-foreground" role="status">
          {status[0]!.toUpperCase() + status.slice(1)}
          {status === "waiting" && " · Expires " + new Date(row.expires).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
        </p>
      </div>
      <div className="text-[13px] text-gray-300">
        <p>Board · {row.boardTitle} · {row.count} {row.count === 1 ? "pick" : "picks"}</p>
        <p>Blank canvas · {row.canvasTitle}</p>
      </div>
      {status === "waiting" && (
        <>
          {token && <Invitation row={row} token={token} busy={busy} />}
          <button type="button" aria-label={"Revoke setup for " + row.agentName} className={cn(target, "border border-gray-700")}
            disabled={busy} onClick={() => revoke(row.requestId)}>Revoke</button>
        </>
      )}
      {status === "completed" && result && result.requestId === row.requestId && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="mr-auto">{result.added} added · {result.existing} existing</p>
          {result.board.href === appPath("/b/" + encodeURIComponent(result.board.id)) &&
            <ScopedAnchor className={link} href={result.board.href}>Open board</ScopedAnchor>}
          {result.canvas.href === appPath("/canvas/" + encodeURIComponent(result.canvas.id)) &&
            <ScopedAnchor className={link} href={result.canvas.href}>Open canvas</ScopedAnchor>}
        </div>
      )}
    </article>
  );
}

function Invitation({ row, token, busy }: { row: SetupStatus; token: RefObject<string>; busy: boolean }) {
  const [state, setState] = useState<"ready" | "copying" | "copied" | "failed">("ready");
  const copying = useRef(false);
  async function copy() {
    if (!token.current || busy || copying.current || Date.now() >= row.expires) return;
    copying.current = true;
    setState("copying");
    try {
      await navigator.clipboard.writeText(token.current);
      token.current = "";
      setState("copied");
    } catch {
      setState("failed");
    } finally {
      copying.current = false;
    }
  }
  return (
    <div className="space-y-2 border-t border-white/[.06] pt-3 text-[13px] leading-5">
      <p>Copy once before closing. Set the invitation privately as <code>STASH_SETUP_TOKEN</code> in a fresh {clients[row.client]} client. Keep it out of chat, links and commands.</p>
      <p>HTTP MCP · <code className="select-all text-xs text-white">{window.location.origin + appPath("/api/agent/connect/mcp")}</code></p>
      <p>{row.client === "codex" ? <>Set <code>bearer_token_env_var = "STASH_SETUP_TOKEN"</code>.</> :
        <>Set the Authorization header to <code>{"Bearer ${STASH_SETUP_TOKEN}"}</code>.</>} Call <code>setup_workspace</code> with <code>{"{}"}</code>.</p>
      <button type="button" className={primary} aria-disabled={busy || state === "copying" || state === "copied"} onClick={copy}>
        {state === "copied" ? <span role="status">Invitation copied.</span> : "Copy invitation"}
      </button>
      {state === "failed" && <p role="alert" className="text-amber-200">Allow clipboard access and try again.</p>}
    </div>
  );
}
