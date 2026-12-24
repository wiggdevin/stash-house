"use client";
import { appPath } from "@stash/schema";
import { ChevronDown, Link2, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { Bubble, Button, EmptyState, Field, FilterChip, FilterRow, IconButton, Row, SectionHeader, Surface } from "@/ui";
import { promptLimitText } from "./dock/Composer";
import { connectPost, usePersonalReviews } from "./review/connect";
import { ReviewList } from "./review/Reviews";
import { SetupList } from "./setup/SetupAction";
import { PromptLimit } from "./shared";

type Kind = "mcp" | "companion" | "observer";
type Connection = { id: string; name: string; kind: Kind; scope: { type: "library" } | { type: "canvas"; canvasId: string }; live?: boolean; seeImages?: boolean; pixels?: true; motion?: true; images?: { count: number; lastAt: number | null }; task?: string | null; goal?: string | null; expires: number; lastSeen: number | null; history?: { message: string; text: string }[]; job?: { id: string; message: string; status: string; text: string } | null };

const KIND_TEXT: Record<Kind, [string, string]> = {
  mcp: ["Existing agent", "Connect Claude Code, Codex, Antigravity or Grok over MCP."],
  companion: ["In-app chat", "Run an approved chat on your computer with the companion."],
  observer: ["Observer", "A read-only MCP agent for one canvas."],
};
const LIST_ERROR = "Agent connections are not available.", LINE = "flex items-center gap-stack rounded-row bg-surface px-4 py-3";

function InlineEditor({ label, kind, value, busy, onChange, onSave, onClear }: { label: string; kind: "goal" | "task"; value: string; busy: boolean; onChange: (v: string) => void; onSave: () => void; onClear: () => void }) {
  return (
    <form className="mt-2 grid gap-2" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
      <Field as="textarea" label={label} value={value} onChange={(e) => onChange(e.target.value)} maxLength={2000} rows={2} />
      <div className="flex gap-2"><Button type="submit" variant="secondary" size="sm" disabled={busy}>Save {kind}</Button><Button variant="quiet" size="sm" disabled={busy} onClick={onClear}>Clear {kind}</Button></div>
    </form>
  );
}
function CheckHelp({ checked, disabled, tall, label, help, onChange }: { checked: boolean; disabled?: boolean; tall?: boolean; label: string; help: string; onChange: (v: boolean) => void }) {
  const id = useId();
  return <div><label className={"flex items-center gap-2 text-sm" + (tall ? " min-h-11" : "") + (disabled ? " text-muted-foreground" : "")}><input type="checkbox" className="size-4 shrink-0 accent-white" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-describedby={id} />{label}</label><p id={id} className="mt-1 pl-6 text-xs text-muted-foreground">{help}</p></div>;
}

export function AgentConnections({ initialCanvas }: { initialCanvas: string }) {
  const ids = useId(), reviews = usePersonalReviews(), [connections, setConnections] = useState<Connection[]>([]), [ready, setReady] = useState(false), sequence = useRef(0), reload = useRef(() => {});
  const [name, setName] = useState("My agent"), [kind, setKind] = useState<Kind>("mcp"), [canvas, setCanvas] = useState(initialCanvas), [library, setLibrary] = useState(false);
  const [live, setLive] = useState(false), [task, setTask] = useState(""), [seeImages, setSeeImages] = useState(false), [pixels, setPixels] = useState(false), [motion, setMotion] = useState(false);
  const setPictures = (checked: boolean) => { setSeeImages(false); setPixels(checked); if (!checked) setMotion(false); };
  const [taskEdit, setTaskEdit] = useState<{ id: string; text: string } | null>(null), [goalEdit, setGoalEdit] = useState<{ canvasId: string; text: string } | null>(null);
  const [token, setToken] = useState<{ id: string; value: string; kind: Kind; pixels?: true; motion?: true } | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [drafts, setDrafts] = useState<Record<string, string>>({}), [revoking, setRevoking] = useState(""), [selected, setSelected] = useState(""), [origin, setOrigin] = useState("");
  const draft = drafts[selected] ?? "", draftLimit = promptLimitText(draft, 4000);
  const clearDraft = (id: string, submitted?: string) => setDrafts((cur) => { if (submitted !== undefined && cur[id] !== submitted) return cur; const next = { ...cur }; delete next[id]; return next; });

  useEffect(() => {
    setOrigin(window.location.origin);
    let active = true, open: AbortController | null = null, again = false;
    const load = () => {
      const ctrl = (open = new AbortController()), ticket = ++sequence.current, limit = setTimeout(() => ctrl.abort(), 10_000);
      connectPost<{ connections: Connection[] }>(undefined, "Connection failed", ctrl.signal)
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
      const res = await connectPost<{ token?: string; connection?: Connection }>(body, "Connection failed");
      onAccepted?.();
      if (res.token && res.connection) { setToken({ id: res.connection.id, value: res.token, kind: res.connection.kind, pixels: res.connection.pixels, motion: res.connection.motion }); setSelected(res.connection.id); }
      reload.current();
    } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }

  const observer = kind === "observer", onLibrary = library && !observer, liveOption = reviews && kind === "mcp" && !library;
  const create = (e: FormEvent) => {
    e.preventDefault();
    void action({ action: "create", name, kind, scope: onLibrary ? { type: "library" } : { type: "canvas", canvasId: canvas.trim() }, ...(liveOption && live ? { live: true, ...(task.trim() ? { task } : {}) } : {}), ...(liveOption && seeImages ? { seeImages: true } : {}), ...(observer && pixels ? { pixels: true, ...(motion ? { motion: true } : {}) } : {}) }, () => { setTask(""); setPictures(false); });
  };
  const goals = new Map<string, { goal: string | null; names: string[] }>();
  for (const c of connections) if (c.scope.type === "canvas" && (c.kind === "observer" || (c.kind === "mcp" && c.live))) { const g = goals.get(c.scope.canvasId) ?? { goal: c.goal ?? null, names: [] }; g.names.push(c.name); goals.set(c.scope.canvasId, g); }
  const active = connections.find((c) => c.id === selected && c.kind === "companion"), mcpEndpoint = origin + appPath("/api/agent/connect/mcp");
  const toml = `[mcp_servers.stash]\nurl = "${origin}/api/agent/connect/mcp"\nbearer_token_env_var = "STASH_CONNECT_TOKEN"`;
  const mcpConfigs = [
    ["Claude Code · .mcp.json", JSON.stringify({ mcpServers: { stash: { type: "http", url: mcpEndpoint, headers: { Authorization: "Bearer ${STASH_CONNECT_TOKEN}" } } } }, null, 2)],
    ["Codex · config.toml", toml],
    ["Antigravity · mcp_config.json", JSON.stringify({ mcpServers: { stash: { serverUrl: mcpEndpoint, headers: { Authorization: "Bearer YOUR_STASH_CONNECTION_TOKEN" } } } }, null, 2), "Antigravity uses a local header value. Replace the placeholder only in a mode-600 local config; never commit it. The token expires after 24 hours."],
    ["Grok Build · config.toml", toml],
  ] as const;

  return (
    <div className="agent-connections mt-block grid min-w-0 grid-cols-1 gap-block wrap-anywhere">
      <Surface><form onSubmit={create} className="grid grid-cols-1 gap-4">
        <div className="min-w-0">
          <FilterRow label="Connection type">
            {(reviews ? (["mcp", "companion", "observer"] as const) : (["mcp", "companion"] as const)).map((k) => (
              <FilterChip key={k} selected={kind === k} onClick={() => { if (k !== kind) { setPictures(false); setToken(null); } setKind(k); }}>{KIND_TEXT[k][0]}</FilterChip>
            ))}
          </FilterRow>
          <p className="mt-2 text-xs text-muted-foreground">{KIND_TEXT[kind][1]}</p>
        </div>
        <Field label="Connection name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
        {!observer && <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0 accent-white" checked={library} onChange={(e) => { setLibrary(e.target.checked); setSeeImages(false); }} />Library only (read-only)</label>}
        {!onLibrary && <Field label="Canvas ID" value={canvas} onChange={(e) => { setCanvas(e.target.value); setPictures(false); }} required />}
        {liveOption && <>
          <CheckHelp checked={live} onChange={setLive} label="Let this agent see what I select" help="While this canvas is open here, the agent can read which objects you select and their reference roles and notes. It cannot edit them." />
          {live && <Field as="textarea" label="What should the agent help solve? (optional)" value={task} onChange={(e) => setTask(e.target.value)} maxLength={2000} rows={2} />}
          <CheckHelp checked={seeImages} onChange={setSeeImages} label="Let this agent see images" help="The agent can request library images, video samples and frame previews on this canvas for 24 hours. A remote model may see them. Revoke to stop future requests." />
        </>}
        {observer ? <>
          <p className="text-xs text-muted-foreground">While this canvas is open here, the observer can read which objects you select, their reference roles and notes, where each tab is looking and the canvas goal. It cannot edit the canvas.</p>
          <CheckHelp tall checked={pixels} onChange={setPictures} label="Let this observer request pictures of selected frames" help="Selecting a layer also shares its whole visible frame, including other layers and text. The observer can request pictures without another prompt for up to 24 hours. Revoke the connection to stop future requests. Pictures already sent cannot be recalled." />
          <CheckHelp tall checked={motion} disabled={!pixels} onChange={setMotion} label="Also allow timed previews of selected videos, GIFs and animated frames" help={(!pixels ? "Turn on pictures to allow timed previews. " : "") + "The observer can request previews without another prompt for up to 24 hours. The observer can see samples from the entire original clip, including footage you cropped, covered or trimmed out. A preview of an animated frame shows the whole frame over time, including layers that start outside the frame or are covered at rest. A remote model may process these images. Images already sent cannot be recalled. Revoke the connection to stop future requests."} />
        </> : <p className="text-xs text-muted-foreground">Agents can read references and create or edit their own canvas objects. No deletion or image-generation spend.</p>}
        <Button type="submit" icon={Link2} variant={token || active ? "secondary" : "primary"} disabled={busy || !ready} className="justify-self-start">Create connection</Button>
      </form></Surface>
      {token && (
        <Surface className="grid grid-cols-1 gap-stack">
          <div className="flex items-end gap-2"><div className="min-w-0 flex-1"><Field label="Connection token" aria-describedby={ids + "-token"} readOnly type="password" value={token.value} /></div><Button onClick={() => void navigator.clipboard.writeText(token.value)}>Copy</Button></div>
          <p id={ids + "-token"} className="text-xs text-muted-foreground">Shown once. Treat it like a password. Do not paste it into chat or commit it.</p>
          {token.kind === "observer" && <p className="text-sm">{token.pixels && token.motion ? "This read-only connection offers get_live_canvas, view_live_selection, view_live_motion and view_live_frame_motion for one canvas. Pictures and timed previews come only from the active tab." : token.pixels ? "This read-only connection offers get_live_canvas and view_live_selection for one canvas. Pictures come only from the active tab." : "This connection is read only: it offers only get_live_canvas for its one canvas, and nothing it sends can change the canvas."}</p>}
          {token.kind !== "companion" ? <>
            <div className="text-sm">HTTP MCP endpoint<code className="mt-1 block break-all text-xs text-muted-foreground">{origin}/api/agent/connect/mcp</code></div>
            <p className="text-xs text-muted-foreground">Set STASH_CONNECT_TOKEN in your Claude Code, Codex or Grok client environment. Never paste the token into a shell argument.</p>
            <div>
              {mcpConfigs.map(([title, code, note]) => (
                <details key={title} className="group">
                  <Row asChild className="cursor-pointer list-none [&::-webkit-details-marker]:hidden"><summary>{title}<ChevronDown aria-hidden className="ml-auto size-4 shrink-0 group-open:rotate-180" /></summary></Row>
                  <pre className="overflow-auto rounded-row bg-raised p-3 text-xs">{code}</pre>{note && <p className="mt-2 text-xs text-muted-foreground">{note}</p>}
                </details>
              ))}
            </div>
          </> : <>
            <Button href={appPath("/api/agent/connect/download")} variant="secondary" className="justify-self-start">Download companion (.zip)</Button>
            <p className="text-sm">Unzip it on your computer. With Node 24+ installed, open a terminal in that folder and run:</p>
            <code className="block text-sm">node stash-house-companion.mjs</code>
            <p className="text-xs text-muted-foreground">Sign in to your agent’s CLI first. Then enter {origin}, the token and your preferred agent. Approve each request in the terminal. Antigravity companion is experimental due to its vendor tool inventory.</p>
          </>}
          <Button variant="quiet" size="sm" className="justify-self-start" onClick={() => setToken(null)}>Hide token</Button>
        </Surface>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {goals.size > 0 && (
        <section className="grid grid-cols-1 gap-2">
          <SectionHeader>Canvas goals</SectionHeader><p className="text-xs text-muted-foreground">One goal per canvas. Its live and observer connections read it as your own words. It clears when the last one ends.</p>
          {[...goals].map(([canvasId, g]) => (
            <div key={canvasId} className={LINE}>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">{canvasId}</p>
                {g.goal && goalEdit?.canvasId !== canvasId && <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{g.goal}</p>}
                <p className="mt-1 text-xs text-muted-foreground">Received by {g.names.join(", ")}</p>
                {goalEdit?.canvasId === canvasId && <InlineEditor label={"Goal for " + canvasId} kind="goal" value={goalEdit.text} busy={busy} onChange={(text) => setGoalEdit({ canvasId, text })} onSave={() => void action({ action: "setLiveGoal", canvasId, goal: goalEdit.text }, () => setGoalEdit(null))} onClear={() => void action({ action: "setLiveGoal", canvasId, goal: "" }, () => setGoalEdit(null))} />}
              </div>
              {goalEdit?.canvasId !== canvasId && <Button variant="quiet" size="sm" aria-label={"Edit goal for " + canvasId} onClick={() => setGoalEdit({ canvasId, text: g.goal ?? "" })}>Goal</Button>}
            </div>
          ))}
        </section>
      )}
      <section className="grid grid-cols-1 gap-2">
        <SectionHeader>Your connections</SectionHeader>
        {connections.length === 0 && <EmptyState>No connections yet.</EmptyState>}
        {connections.map((c) => revoking === c.id ? (
          <div key={c.id} className={LINE + " flex-wrap"}>
            <p className="min-w-0 grow basis-full text-sm font-medium text-foreground sm:basis-auto">Revoke {c.name}?</p>
            <Button autoFocus variant="secondary" size="sm" disabled={busy} onClick={() => setRevoking("")}>Keep connection</Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void action({ action: "revoke", id: c.id }, () => { clearDraft(c.id); setRevoking(""); setToken((t) => (t?.id === c.id ? null : t)); })}>Confirm revoke</Button>
          </div>
        ) : (
          <div key={c.id} className={LINE}>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">{c.name}</p>
              <p className="text-xs text-muted-foreground">{c.kind} · {c.scope.type === "canvas" ? c.scope.canvasId : "Library"}{c.live ? " · sees your selection" : ""}{c.kind === "mcp" && c.scope.type === "canvas" && (c.seeImages ? " · Images on" : " · Images off")}{c.kind === "observer" ? " · read only" : ""} · {(c.job?.status === "running" || c.job?.status === "awaiting" || (c.lastSeen && Date.now() - c.lastSeen < 10_000)) ? "Connected" : "Not connected"}{c.kind === "observer" && c.pixels && c.images && <> · Pictures on · {c.motion && "Motion previews on · "}{c.images.count} {c.motion ? "image" : "picture"}{c.images.count !== 1 && "s"} returned{c.images.count > 0 && c.images.lastAt !== null && " · Last returned " + new Date(c.images.lastAt).toLocaleString()}</>}</p>
              {c.live && c.task && taskEdit?.id !== c.id && <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{c.task}</p>}
              {c.live && taskEdit?.id === c.id && <InlineEditor label={"Task for " + c.name} kind="task" value={taskEdit.text} busy={busy} onChange={(text) => setTaskEdit({ id: c.id, text })} onSave={() => void action({ action: "setLiveTask", id: c.id, task: taskEdit.text }, () => setTaskEdit(null))} onClear={() => void action({ action: "setLiveTask", id: c.id, task: "" }, () => setTaskEdit(null))} />}
            </div>
            {c.live && taskEdit?.id !== c.id && <Button variant="quiet" size="sm" aria-label={"Edit task for " + c.name} onClick={() => setTaskEdit({ id: c.id, text: c.task ?? "" })}>Task</Button>}
            {c.kind === "companion" && <Button variant="quiet" size="sm" onClick={() => setSelected(c.id)}>Chat</Button>}
            <IconButton label={"Revoke " + c.name} icon={Trash2} disabled={busy} onClick={() => setRevoking(c.id)} />
          </div>
        ))}
      </section>
      {active && (
        <Surface className="grid grid-cols-1 gap-stack">
          <SectionHeader>Chat with {active.name}</SectionHeader>
          {(active.history ?? []).map((h, i) => <div key={i} className="space-y-2 text-sm2"><Bubble>{h.message}</Bubble><p className="whitespace-pre-wrap">{h.text}</p></div>)}
          {active.job && <div className="space-y-2 text-sm2"><Bubble>{active.job.message}</Bubble><p className="text-xs text-muted-foreground">{active.job.status === "awaiting" ? "Waiting for your local approval" : active.job.status}</p>{active.job.text && <p className="whitespace-pre-wrap">{active.job.text}</p>}{active.job.status === "error" && <p className="text-xs text-muted-foreground">An outdated companion stops its runs. If this keeps happening, <ScopedAnchor href={appPath("/api/agent/connect/download")} className="underline">download the companion again</ScopedAnchor>.</p>}</div>}
          {active.job && ["queued", "awaiting", "running"].includes(active.job.status) ? <Button variant="secondary" className="justify-self-start" disabled={busy} onClick={() => void action({ action: "cancel", id: active.id })}>Cancel request</Button> : (
            <form className="grid gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim() && !draftLimit.over) void action({ action: "send", id: active.id, message: draft }, () => clearDraft(active.id, draft)); }}>
              <Field as="textarea" label="Message" aria-invalid={draftLimit.over || undefined} value={draft} onChange={(e) => setDrafts((cur) => ({ ...cur, [active.id]: e.target.value }))} rows={3} required />
              <PromptLimit limit={draftLimit} />
              <Button type="submit" variant={token ? "secondary" : "primary"} className="justify-self-start" disabled={busy || !draft.trim() || draftLimit.over}>Send to my agent</Button>
            </form>
          )}
        </Surface>
      )}
      {reviews && ready && <><ReviewList /><SetupList /></>}
    </div>
  );
}
