"use client";
import { appPath } from "@stash/schema";
import { Eye, Link2, Monitor, Terminal, Trash2 } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { promptLimitText } from "./dock/Composer";
import { usePersonalReviews } from "./review/connect";
import { ReviewList } from "./review/Reviews";
import { SetupList } from "./setup/SetupList";

type Kind = "mcp" | "companion" | "observer";
type Connection = { id: string; name: string; kind: Kind; scope: { type: "library" } | { type: "canvas"; canvasId: string }; live?: boolean; seeImages?: boolean; pixels?: true; motion?: true; images?: { count: number; lastAt: number | null }; task?: string | null; goal?: string | null; expires: number; lastSeen: number | null; history?: { message: string; text: string }[]; job?: { id: string; message: string; status: string; text: string } | null };

const KIND_TEXT: Record<Kind, [string, string]> = {
  mcp: ["Existing agent · MCP", "Connect Claude Code, Codex, Antigravity or Grok."],
  companion: ["In-app chat · Companion", "Run an approved chat on your computer."],
  observer: ["Observer · read only", "An MCP agent that reads your selection and goal on one canvas."],
};
const route = appPath("/api/agent/connect"), LIST_ERROR = "Agent connections are not available.";
const INPUT = "w-full min-w-0 rounded-lg border border-border bg-transparent px-3 py-2 text-sm";
const BTN = "shrink-0 rounded-lg bg-white px-4 py-2 text-sm font-medium text-black disabled:opacity-50";

async function call<T>(body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(route, { ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), cache: "no-store", signal });
  const data = await res.json();
  if (!res.ok) throw Error(data.error ?? "Connection failed");
  return data;
}

function InlineEditor({ label, saveLabel, clearLabel, value, busy, onChange, onSave, onClear }: { label: string; saveLabel: string; clearLabel: string; value: string; busy: boolean; onChange: (v: string) => void; onSave: () => void; onClear: () => void }) {
  return (
    <form className="mt-2 space-y-2" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
      <textarea aria-label={label} className={INPUT} value={value} onChange={(e) => onChange(e.target.value)} maxLength={2000} rows={2} />
      <div className="flex gap-3">
        <button className={BTN} disabled={busy}>{saveLabel}</button>
        <button type="button" className="text-xs text-muted-foreground underline" disabled={busy} onClick={onClear}>{clearLabel}</button>
      </div>
    </form>
  );
}

function CheckHelp({ checked, disabled, tall, label, help, onChange }: { checked: boolean; disabled?: boolean; tall?: boolean; label: string; help: string; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <>
      <label className={"flex items-center gap-2 text-sm" + (tall ? " min-h-11" : "") + (disabled ? " text-muted-foreground" : "")}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-describedby={id} />{label}
      </label>
      <p id={id} className="text-xs text-muted-foreground">{help}</p>
    </>
  );
}

export function AgentConnections({ initialCanvas }: { initialCanvas: string }) {
  const reviews = usePersonalReviews();
  const [connections, setConnections] = useState<Connection[]>([]), [ready, setReady] = useState(false);
  const sequence = useRef(0), reload = useRef(() => {});
  const [name, setName] = useState("My agent"), [kind, setKind] = useState<Kind>("mcp"), [canvas, setCanvas] = useState(initialCanvas);
  const [library, setLibrary] = useState(false), [live, setLive] = useState(false), [task, setTask] = useState("");
  const [seeImages, setSeeImages] = useState(false), [pixels, setPixels] = useState(false), [motion, setMotion] = useState(false);
  const setPictures = (checked: boolean) => { setSeeImages(false); setPixels(checked); if (!checked) setMotion(false); };
  const [taskEdit, setTaskEdit] = useState<{ id: string; text: string } | null>(null), [goalEdit, setGoalEdit] = useState<{ canvasId: string; text: string } | null>(null);
  const [token, setToken] = useState<{ id: string; value: string; kind: Kind; pixels?: true; motion?: true } | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [drafts, setDrafts] = useState<Record<string, string>>({});
  const [revoking, setRevoking] = useState(""), [selected, setSelected] = useState(""), [origin, setOrigin] = useState("");
  const draft = drafts[selected] ?? "", draftLimit = promptLimitText(draft, 4000);
  const clearDraft = (id: string, submitted?: string) => setDrafts((cur) => { if (submitted !== undefined && cur[id] !== submitted) return cur; const next = { ...cur }; delete next[id]; return next; });

  useEffect(() => {
    setOrigin(window.location.origin);
    let active = true, open: AbortController | null = null, again = false;
    const load = () => {
      const ctrl = (open = new AbortController()), ticket = ++sequence.current, limit = setTimeout(() => ctrl.abort(), 10_000);
      call<{ connections: Connection[] }>(undefined, ctrl.signal)
        .then((d) => { if (active && ticket === sequence.current) { setConnections(d.connections); setReady(true); setError((e) => (e === LIST_ERROR ? "" : e)); } })
        .catch(() => { if (active && ticket === sequence.current) setError(LIST_ERROR); })
        .finally(() => { clearTimeout(limit); open = null; if (active && again) { again = false; load(); } });
    };
    const poll = () => { if (!open) load(); };
    reload.current = () => { if (!active) return; ++sequence.current; if (open) again = true; else load(); };
    poll();
    const timer = setInterval(poll, 1500);
    return () => { active = false; clearInterval(timer); open?.abort(); };
  }, []);

  async function action(body: unknown, onAccepted?: () => void) {
    setBusy(true); setError(""); ++sequence.current;
    try {
      const result = await call<{ token?: string; connection?: Connection }>(body);
      onAccepted?.();
      if (result.token && result.connection) {
        setToken({ id: result.connection.id, value: result.token, kind: result.connection.kind, pixels: result.connection.pixels, motion: result.connection.motion });
        setSelected(result.connection.id);
      }
      reload.current();
    } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); }
    finally { setBusy(false); }
  }

  const observer = kind === "observer", onLibrary = library && !observer, liveOption = reviews && kind === "mcp" && !library;
  const create = (e: FormEvent) => {
    e.preventDefault();
    void action({
      action: "create", name, kind, scope: onLibrary ? { type: "library" } : { type: "canvas", canvasId: canvas.trim() },
      ...(liveOption && live ? { live: true, ...(task.trim() ? { task } : {}) } : {}),
      ...(liveOption && seeImages ? { seeImages: true } : {}),
      ...(observer && pixels ? { pixels: true, ...(motion ? { motion: true } : {}) } : {}),
    }, () => { setTask(""); setPictures(false); });
  };

  const goals = new Map<string, { goal: string | null; names: string[] }>();
  for (const c of connections) if (c.scope.type === "canvas" && (c.kind === "observer" || (c.kind === "mcp" && c.live))) {
    const g = goals.get(c.scope.canvasId) ?? { goal: c.goal ?? null, names: [] };
    g.names.push(c.name); goals.set(c.scope.canvasId, g);
  }
  const active = connections.find((c) => c.id === selected && c.kind === "companion");
  const mcpEndpoint = origin + appPath("/api/agent/connect/mcp");
  const toml = `[mcp_servers.stash]\nurl = "${origin}/api/agent/connect/mcp"\nbearer_token_env_var = "STASH_CONNECT_TOKEN"`;
  const mcpConfigs = [
    ["Claude Code · .mcp.json", JSON.stringify({ mcpServers: { stash: { type: "http", url: mcpEndpoint, headers: { Authorization: "Bearer ${STASH_CONNECT_TOKEN}" } } } }, null, 2)],
    ["Codex · config.toml", toml],
    ["Antigravity · mcp_config.json", JSON.stringify({ mcpServers: { stash: { serverUrl: mcpEndpoint, headers: { Authorization: "Bearer YOUR_STASH_CONNECTION_TOKEN" } } } }, null, 2), "Antigravity uses a local header value. Replace the placeholder only in a mode-600 local config; never commit it. The token expires after 24 hours."],
    ["Grok Build · config.toml", toml],
  ] as const;

  return (
    <div className="agent-connections mt-8 space-y-8 wrap-anywhere">
      {reviews && ready && <><ReviewList /><SetupList /></>}
      <form onSubmit={create} className="space-y-4 rounded-xl border border-border p-5">
        <div className={"grid grid-cols-1 gap-3 " + (reviews ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
          {(reviews ? (["mcp", "companion", "observer"] as const) : (["mcp", "companion"] as const)).map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => { if (k !== kind) { setPictures(false); setToken(null); } setKind(k); }}
              className={"rounded-lg border p-4 text-left text-sm " + (kind === k ? "border-white" : "border-border")}>
              {k === "mcp" ? <Terminal className="mb-2 size-5" /> : k === "companion" ? <Monitor className="mb-2 size-5" /> : <Eye className="mb-2 size-5" />}
              <strong>{KIND_TEXT[k][0]}</strong><p className="mt-1 text-xs text-muted-foreground">{KIND_TEXT[k][1]}</p>
            </button>
          ))}
        </div>
        <label className="block text-sm">Connection name<input className={INPUT + " mt-1"} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required /></label>
        {!observer && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={library} onChange={(e) => { setLibrary(e.target.checked); setSeeImages(false); }} />Library only (read-only)</label>}
        {!onLibrary && <label className="block text-sm">Canvas ID<input className={INPUT + " mt-1"} value={canvas} onChange={(e) => { setCanvas(e.target.value); setPictures(false); }} required /></label>}
        {liveOption && <>
          <CheckHelp checked={live} onChange={setLive} label="Let this agent see what I select" help="While this canvas is open here, the agent can read which objects you select and their reference roles and notes. It cannot edit them." />
          {live && <label className="block text-sm">What should the agent help solve? (optional)<textarea className={INPUT + " mt-1"} value={task} onChange={(e) => setTask(e.target.value)} maxLength={2000} rows={2} /></label>}
          <CheckHelp checked={seeImages} onChange={setSeeImages} label="Let this agent see images" help="The agent can request library images, video samples and frame previews on this canvas for 24 hours. A remote model may see them. Revoke to stop future requests." />
        </>}
        {observer ? <>
          <p className="text-xs text-muted-foreground">While this canvas is open here, the observer can read which objects you select, their reference roles and notes, where each tab is looking and the canvas goal. It cannot edit the canvas.</p>
          <CheckHelp tall checked={pixels} onChange={setPictures} label="Let this observer request pictures of selected frames" help="Selecting a layer also shares its whole visible frame, including other layers and text. The observer can request pictures without another prompt for up to 24 hours. Revoke the connection to stop future requests. Pictures already sent cannot be recalled." />
          <CheckHelp tall checked={motion} disabled={!pixels} onChange={setMotion} label="Also allow timed previews of selected videos, GIFs and animated frames" help={(!pixels ? "Turn on pictures to allow timed previews. " : "") + "The observer can request previews without another prompt for up to 24 hours. The observer can see samples from the entire original clip, including footage you cropped, covered or trimmed out. A preview of an animated frame shows the whole frame over time, including layers that start outside the frame or are covered at rest. A remote model may process these images. Images already sent cannot be recalled. Revoke the connection to stop future requests."} />
        </> : <p className="text-xs text-muted-foreground">Agents can read references and create or edit their own canvas objects. No deletion or image-generation spend.</p>}
        <button disabled={busy || !ready} className={BTN} type="submit"><Link2 className="mr-2 inline size-4" />Create connection</button>
      </form>
      {token && (
        <section className="space-y-3 rounded-xl border border-border p-5">
          <h2 className="font-semibold">Connection token</h2><p className="text-xs text-muted-foreground">This is shown once. Treat it like a password. Do not paste it into chat or commit it.</p>
          <div className="flex gap-2"><input readOnly type="password" aria-label="Connection token" value={token.value} className={INPUT} /><button className={BTN} onClick={() => void navigator.clipboard.writeText(token.value)}>Copy</button></div>
          {token.kind === "observer" && <p className="text-sm">{token.pixels && token.motion ? "This read-only connection offers get_live_canvas, view_live_selection, view_live_motion and view_live_frame_motion for one canvas. Pictures and timed previews come only from the active tab." : token.pixels ? "This read-only connection offers get_live_canvas and view_live_selection for one canvas. Pictures come only from the active tab." : "This connection is read only: it offers only get_live_canvas for its one canvas, and nothing it sends can change the canvas."}</p>}
          {token.kind !== "companion" ? <>
            <p className="text-sm">HTTP MCP endpoint</p><code className="block break-all text-xs">{origin}/api/agent/connect/mcp</code>
            <p className="text-xs text-muted-foreground">Set STASH_CONNECT_TOKEN in your Claude Code, Codex or Grok client environment. Use the following configuration, replacing only the URL if needed. Never paste the token into a shell argument.</p>
            {mcpConfigs.map(([title, code, note]) => (
              <Fragment key={title}>
                <p className="text-xs font-medium">{title}</p>
                <pre className="overflow-auto rounded-lg bg-white/5 p-3 text-xs">{code}</pre>
                {note && <p className="text-xs text-muted-foreground">{note}</p>}
              </Fragment>
            ))}
          </> : <>
            <p className="text-sm">Download and unzip the companion on your computer. With Node 24+ installed, open a terminal in that folder and run:</p>
            <ScopedAnchor href={appPath("/api/agent/connect/download")} className="text-sm underline">Download companion (.zip)</ScopedAnchor>
            <code className="block text-sm">node stash-house-companion.mjs</code>
            <p className="text-xs text-muted-foreground">Enter {origin}, the token, and your preferred agent. Sign in to the CLI locally first. Approve each request in the terminal. Antigravity companion is experimental due to its vendor tool inventory.</p>
          </>}
          <button className="text-xs text-muted-foreground underline" onClick={() => setToken(null)}>Hide token</button>
        </section>
      )}
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {goals.size > 0 && (
        <section className="space-y-3">
          <h2 className="font-semibold">Canvas goals</h2>
          <p className="text-xs text-muted-foreground">One goal per canvas, read by your live and observer connections on it as your own words. It is cleared when the last of them ends.</p>
          {[...goals].map(([canvasId, g]) => (
            <div key={canvasId} className="flex items-start gap-3 rounded-lg border border-border p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{canvasId}</p>
                {g.goal && goalEdit?.canvasId !== canvasId && <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{g.goal}</p>}
                <p className="mt-1 text-xs text-muted-foreground">Received by {g.names.join(", ")}</p>
                {goalEdit?.canvasId === canvasId && <InlineEditor label={"Goal for " + canvasId} saveLabel="Save goal" clearLabel="Clear goal" value={goalEdit.text} busy={busy}
                  onChange={(t) => setGoalEdit({ canvasId, text: t })} onSave={() => void action({ action: "setLiveGoal", canvasId, goal: goalEdit.text }, () => setGoalEdit(null))} onClear={() => void action({ action: "setLiveGoal", canvasId, goal: "" }, () => setGoalEdit(null))} />}
              </div>
              {goalEdit?.canvasId !== canvasId && <button aria-label={"Edit goal for " + canvasId} className="text-sm underline" onClick={() => setGoalEdit({ canvasId, text: g.goal ?? "" })}>Goal</button>}
            </div>
          ))}
        </section>
      )}
      <section className="space-y-3">
        <h2 className="font-semibold">Your connections</h2>
        {connections.length === 0 && <p className="text-sm text-muted-foreground">No connections yet.</p>}
        {connections.map((c) => revoking === c.id ? (
          <div key={c.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3">
            <p className="min-w-0 grow basis-full wrap-anywhere text-sm font-medium sm:basis-auto">Revoke {c.name}?</p>
            <button autoFocus disabled={busy} className="text-sm underline" onClick={() => setRevoking("")}>Keep connection</button>
            <button disabled={busy} className={BTN} onClick={() => void action({ action: "revoke", id: c.id }, () => { clearDraft(c.id); setRevoking(""); setToken((t) => (t?.id === c.id ? null : t)); })}>Confirm revoke</button>
          </div>
        ) : (
          <div key={c.id} className="flex items-center gap-3 rounded-lg border border-border p-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{c.name}</p>
              <p className="text-xs text-muted-foreground">{c.kind} · {c.scope.type === "canvas" ? c.scope.canvasId : "Library"}{c.live ? " · sees your selection" : ""}{c.kind === "mcp" && c.scope.type === "canvas" && (c.seeImages ? " · Images on" : " · Images off")}{c.kind === "observer" ? " · read only" : ""} · {((c.job?.status === "running" || c.job?.status === "awaiting") || (c.lastSeen && Date.now() - c.lastSeen < 10_000)) ? "Connected" : "Not connected"}</p>
              {c.kind === "observer" && c.pixels && c.images && <p className="mt-1 text-xs text-muted-foreground">Pictures on · {c.motion && "Motion previews on · "}{c.images.count} {c.motion ? "image" : "picture"}{c.images.count !== 1 && "s"} returned{c.images.count > 0 && c.images.lastAt !== null && " · Last returned " + new Date(c.images.lastAt).toLocaleString()}</p>}
              {c.live && c.task && taskEdit?.id !== c.id && <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{c.task}</p>}
              {c.live && taskEdit?.id === c.id && <InlineEditor label={"Task for " + c.name} saveLabel="Save task" clearLabel="Clear task" value={taskEdit.text} busy={busy}
                onChange={(t) => setTaskEdit({ id: c.id, text: t })} onSave={() => void action({ action: "setLiveTask", id: c.id, task: taskEdit.text }, () => setTaskEdit(null))} onClear={() => void action({ action: "setLiveTask", id: c.id, task: "" }, () => setTaskEdit(null))} />}
            </div>
            {c.live && taskEdit?.id !== c.id && <button aria-label={"Edit task for " + c.name} className="text-sm underline" onClick={() => setTaskEdit({ id: c.id, text: c.task ?? "" })}>Task</button>}
            {c.kind === "companion" && <button className="text-sm underline" onClick={() => setSelected(c.id)}>Chat</button>}
            <button aria-label={"Revoke " + c.name} disabled={busy} className="grid place-items-center text-muted-foreground hover:text-white" onClick={() => setRevoking(c.id)}><Trash2 className="size-4" /></button>
          </div>
        ))}
      </section>
      {active && (
        <section className="space-y-3 rounded-xl border border-border p-5">
          <h2 className="font-semibold">Chat with {active.name}</h2>
          {(active.history ?? []).map((h, i) => <div key={i} className="space-y-2 border-b border-border pb-3 text-sm"><p className="whitespace-pre-wrap">{h.message}</p><p className="whitespace-pre-wrap rounded-lg bg-white/5 p-3">{h.text}</p></div>)}
          {active.job && <div className="space-y-2 text-sm"><p className="whitespace-pre-wrap">{active.job.message}</p><p className="text-xs text-muted-foreground">{active.job.status === "awaiting" ? "Waiting for your local approval" : active.job.status}</p>{active.job.text && <p className="whitespace-pre-wrap rounded-lg bg-white/5 p-3">{active.job.text}</p>}{active.job.status === "error" && <p className="text-xs text-muted-foreground">A companion downloaded before Stash House added tools stops its runs. If this keeps happening, <ScopedAnchor href={appPath("/api/agent/connect/download")} className="underline">download the companion again</ScopedAnchor>.</p>}</div>}
          {active.job && ["queued", "awaiting", "running"].includes(active.job.status) ? <button className={BTN} disabled={busy} onClick={() => void action({ action: "cancel", id: active.id })}>Cancel request</button> : (
            <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim() && !draftLimit.over) void action({ action: "send", id: active.id, message: draft }, () => clearDraft(active.id, draft)); }}>
              <textarea aria-label="Message" aria-invalid={draftLimit.over || undefined} className={INPUT} value={draft} onChange={(e) => setDrafts((cur) => ({ ...cur, [active.id]: e.target.value }))} rows={3} required />
              {draftLimit.text && <p role={draftLimit.over ? "alert" : "status"} className={"text-xs tabular-nums " + (draftLimit.over ? "text-amber-200" : "text-muted-foreground")}>{draftLimit.text}</p>}
              <button className={BTN} disabled={busy || !draft.trim() || draftLimit.over}>Send to my agent</button>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
