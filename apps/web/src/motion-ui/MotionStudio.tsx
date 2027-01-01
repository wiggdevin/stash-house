"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { applyMotionEdit, readMotionMarkup, validateMotionSpec, type MotionEl, type MotionNode } from "@stash/maker/motion-studio";
import { MOTION_MODEL_REGISTRY, type MotionStudioScopedPatch, type MotionStudioSpec } from "@stash/schema";
import { ArrowLeft, ArrowUp, ListChecks, History, Images, RotateCcw, Square, ListTree, Palette, X, SlidersHorizontal, ChevronDown, Undo2 } from "lucide-react";
import { isInteractionNote } from "@/agent-server/motion/notes";
import { Button, Field, FilterRow, IconButton, Surface } from "@/ui";
import { isStale, motionClient, problem, scoreCounts, scoreText, scoreVerdict, type Look, type Model, type MotionStudioClient, type Role, type RunEvent, type RunInput } from "./client";
import { Brand, brandFields, checkedEdit, Inspector, Parts, type Draft, type Save } from "./Inspector";
import { defaultMaker, eligible, Lineup } from "./Lineup";
import { Export } from "./Export";
import { Looks } from "./Looks";
import { Report } from "./Report";
import { isValidMediaFile, visibility } from "./properties";
import { pathTo } from "./preview";
import { Stage } from "./Stage";
import { activity, advance, Seats, type Progress } from "./Progress";
import { Audit, auditFor } from "./Audit";
import { losable, useDrafts } from "./drafts";
import { projectTitle, takeLaunch } from "./launch";
import { RENEW_MS, useProject } from "./useProject";

type Job = { controller: AbortController; input: RunInput; run?: string; stopping?: boolean };
// How often in a row a live run may give no event before the page stops asking by itself.
const FOLLOWS_MAX = 8;

const escHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escAttr = (s: string) => escHtml(s).replaceAll('"', "&quot;");
function serializeNode(node: MotionNode): string {
  if (typeof node === "string") return escHtml(node);
  const el: MotionEl = node;
  const attrs = [
    ...(el.part ? [` data-part="${escAttr(el.part)}"`] : []),
    ...(el.group ? [` data-group="${escAttr(el.group)}"`] : []),
    ...(el.slot ? [` data-slot="${escAttr(el.slot)}"`] : []),
    ...el.attrs.map(([k, v]) => ` ${k}="${escAttr(v)}"`),
  ].join("");
  if (el.tag === "img" || el.tag === "br") return `<${el.tag}${attrs}>`;
  return `<${el.tag}${attrs}>${el.children.map(serializeNode).join("")}</${el.tag}>`;
}
function serializeNodes(nodes: readonly MotionNode[]): string {
  return nodes.map(serializeNode).join("");
}
function topNamedParts(nodes: readonly MotionNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.part) out.push(n.part);
    else out.push(...topNamedParts(n.children));
  }
  return out;
}
function outerShell(nodes: readonly MotionNode[]): MotionNode[] {
  return nodes.map(n => {
    if (typeof n === "string") return n;
    if (n.part) return { tag: "span", part: n.part, attrs: [], children: [] };
    return { ...n, children: outerShell(n.children) };
  });
}
function findPartNode(nodes: readonly MotionNode[], id: string): MotionEl | undefined {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.part === id) return n;
    const found = findPartNode(n.children, id);
    if (found) return found;
  }
  return undefined;
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function diffMap<T>(before: Record<string, T> | undefined, after: Record<string, T> | undefined, gone?: (ref: string) => boolean): Record<string, T | null> | undefined {
  const out: Record<string, T | null> = {};
  const a = before ?? {}, b = after ?? {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!Object.hasOwn(b, key) && gone?.(key)) continue;
    if (canonicalJson(a[key]) !== canonicalJson(b[key])) out[key] = Object.hasOwn(b, key) ? b[key]! : null;
  }
  return Object.keys(out).length ? out : undefined;
}
function buildImportPatch(current: MotionStudioSpec, next: MotionStudioSpec): { parts: string[]; patch: MotionStudioScopedPatch } | { error: string } | null {
  const wholeKeys = ["version", "rebranded", "width", "height", "durationMs", "background", "scenes", "brand", "markers", "interactions", "stillAt", "title", "report"] as const;
  const diffWhole = wholeKeys.filter(k => canonicalJson(current[k]) !== canonicalJson(next[k]));
  if (diffWhole.length) return { error: `Import failed. Top-level settings differ (${diffWhole.join(", ")}) and cannot be patched into this version.` };
  const curAudio = current.slots.filter(s => s.kind === "audio"), nextAudio = next.slots.filter(s => s.kind === "audio");
  if (canonicalJson(curAudio) !== canonicalJson(nextAudio)) return { error: "Import failed. Audio slots cannot be changed by JSON import." };
  const curSlots = new Map(current.slots.filter(s => s.kind !== "audio").map(s => [s.id, s]));
  const nextSlots = new Map(next.slots.filter(s => s.kind !== "audio").map(s => [s.id, s]));
  const removedSlots = [...curSlots.keys()].filter(sid => !nextSlots.has(sid));
  if (removedSlots.length) return { error: `Import failed. Removing slots (${removedSlots.join(", ")}) is not supported by JSON import.` };
  const curMarkup = readMotionMarkup(current.html).markup, nextMarkup = readMotionMarkup(next.html).markup;
  const curParts = topNamedParts(curMarkup.nodes), nextParts = topNamedParts(nextMarkup.nodes);
  if (serializeNodes(outerShell(curMarkup.nodes)) !== serializeNodes(outerShell(nextMarkup.nodes)) || curParts.length !== nextParts.length || curParts.some((pid, i) => pid !== nextParts[i])) {
    return { error: "Import failed. Top-level part structure differs from this version." };
  }
  if (!curParts.length) return { error: "Import failed. No named top-level parts found." };
  const gone = (ref: string) => {
    const base = ref.split(".")[0] ?? ref;
    return curMarkup.parts.has(base) && !nextMarkup.parts.has(base);
  };
  const html: Record<string, string> = {};
  for (const pid of curParts) {
    const a = serializeNode(findPartNode(curMarkup.nodes, pid)!), b = serializeNode(findPartNode(nextMarkup.nodes, pid)!);
    if (a !== b) html[pid] = b;
  }
  const styles = diffMap(current.styles, next.styles, gone);
  const fit = diffMap(current.fit, next.fit, gone);
  const splits = diffMap(current.splits, next.splits, gone);
  const offsets = diffMap(current.offsets, next.offsets, gone);
  const curTracks = new Map(current.tracks.map(t => [t.id, t]));
  const nextTracks = new Map(next.tracks.map(t => [t.id, t]));
  const setTracks = next.tracks.filter(t => canonicalJson(curTracks.get(t.id)) !== canonicalJson(t));
  const removeTracks = current.tracks.filter(t => !nextTracks.has(t.id) && !("part" in t.target && gone(t.target.part))).map(t => t.id);
  const slots = next.slots.filter(s => s.kind !== "audio" && canonicalJson(curSlots.get(s.id)) !== canonicalJson(s));
  const patch: MotionStudioScopedPatch = {
    ...(Object.keys(html).length ? { html } : {}),
    ...(styles ? { styles } : {}),
    ...(fit ? { fit } : {}),
    ...(splits ? { splits } : {}),
    ...(offsets ? { offsets } : {}),
    ...(setTracks.length ? { setTracks } : {}),
    ...(removeTracks.length ? { removeTracks } : {}),
    ...(slots.length ? { slots } : {}),
  };
  if (!Object.keys(patch).length) {
    return canonicalJson(current) === canonicalJson(next)
      ? null
      : { error: "Import failed. Track or slot ordering changes cannot be represented by JSON import." };
  }
  const preflight = applyMotionEdit(current, { op: "patch", parts: curParts, patch });
  if (!preflight.ok) return { error: `Import failed. ${preflight.error}` };
  if (canonicalJson(preflight.spec) !== canonicalJson(next)) {
    const diffs = [...new Set([...Object.keys(preflight.spec), ...Object.keys(next)])]
      .filter(k => canonicalJson((preflight.spec as Record<string, unknown>)[k]) !== canonicalJson((next as Record<string, unknown>)[k]));
    return { error: `Import failed. These changes cannot be represented cleanly (${diffs.join(", ")}).` };
  }
  return { parts: curParts, patch };
}

export function MotionStudio({ client = motionClient, id }: { client?: MotionStudioClient; id: string }) {
  const { view, loading, saving, save, load, refresh, updateLooks, error, unsure, setUnsure, selection, select, scores, rememberScores, readScores } = useProject(client, id);
  const [collapsed, setCollapsed] = useState(false);
  const [panel, setPanel] = useState<"parts" | "brand" | "lineup" | "report" | "score" | "look" | "audit" | "progress">();
  const [changes, setChanges] = useDrafts<Draft>(`${id} changes`);
  const fresh = useRef(new Set<string>());
  const [, setTime] = useState(0);
  const jump = useRef<((t: number) => void) | null>(null);
  const ask = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [renewal, setRenewal] = useState({ generation: 0, delay: 1000 });
  const startOnOpen = useRef(false);
  const launched = useRef(false), restored = useRef<Pick<RunInput, "lineup" | "fixRounds"> | true>(undefined);
  const controls = useRef<HTMLDivElement>(null);
  const selectedVersion = useRef<HTMLButtonElement>(null);
  const measurementButton = useRef<HTMLButtonElement>(null);
  const auditScroll = useRef({ revision: 0, top: 0 });
  const scope = selection.join(",");
  const [models, setModels] = useState<Model[]>();
  const [modelError, setModelError] = useState("");
  const [makerId, setMakerId] = useState("");
  const [auditorId, setAuditorId] = useState("");
  const [fixRounds, setRounds] = useState(1);
  const [followed, setFollowed] = useState<Pick<RunInput, "lineup" | "fixRounds">>();
  const [drafts, setDrafts] = useDrafts<string>(`${id} instructions`);
  const [pendingScores, setPendingScores] = useState<number[]>([]);
  const [moveNotice, setMoveNotice] = useState<{ revision: number; text: string }>();
  // The run this page started or follows, until its end is known. It is found again after a reload.
  const [watched, setWatched] = useDrafts<{ id: string; input: RunInput }>(`${id} run`);
  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState("");
  const [loop, setLoop] = useState<Progress>();
  const [failure, setFailure] = useState("");
  const [retry, setRetry] = useState<RunInput>();
  const [looking, setLooking] = useState(false);
  const [lookError, setLookError] = useState("");
  const active = useRef<Job | null>(null);
  const projectRef = useRef(id);
  projectRef.current = id;
  const blockedRef = useRef(false);
  const historicalRef = useRef(false);
  const playhead = useRef(0);
  const inspectorScope = panel || running ? "" : scope;
  const auditRevision = running ? loop?.lastAudit : view?.revision;
  useLayoutEffect(() => {
    if (!panel && opener.current) {
      if (view?.revision !== view?.project.revision) opener.current.focus();
      opener.current = null;
    }
  }, [panel, view]);
  useLayoutEffect(() => {
    const reveal = { inline: "center", block: "nearest", container: "nearest" } as const;
    selectedVersion.current?.scrollIntoView?.(reveal);
  }, [view?.revision, panel, running, inspectorScope]);
  useLayoutEffect(() => {
    if (!controls.current) return;
    const saved = auditScroll.current;
    controls.current.scrollTop = panel === "audit" && saved.revision === auditRevision ? saved.top : 0;
  }, [panel, auditRevision, inspectorScope, error, failure, retry]);
  useEffect(() => {
    if (error || unsure || modelError) setCollapsed(false);
  }, [error, unsure, modelError]);

  const runScope = (loop?.input.selection ?? []).join(",");
  const dirty = saving || losable(`${id} changes`) || losable(`${id} instructions`);
  useEffect(() => {
    const block = (e: DragEvent) => { if (e.dataTransfer?.files?.length || e.dataTransfer?.types?.includes("Files")) e.preventDefault(); };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => { window.removeEventListener("dragover", block); window.removeEventListener("drop", block); };
  }, []);
  // What was typed comes back after a reload, so only an edit on its way or a chosen file is asked about.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  useEffect(() => {
    let current = true;
    function ready(rows: Model[] | null, error?: unknown) {
      if (!current) return;
      const launch = takeLaunch(id);
      launched.current = !!launch;
      if (!rows) {
        if (!launch) {
          setModelError(`Couldn’t load the lineup. ${problem(error)} Reload to try again.`);
          return;
        }
        // A launch can still try the chosen maker or the registry default.
        // The run endpoint checks actual availability.
        const first = MOTION_MODEL_REGISTRY[0];
        rows = [launch.maker ?? { ...first, roles: [...first.roles], available: true, reason: null }];
        if (launch.auditor) rows.push(launch.auditor);
      }
      setModels(rows);
      // Without a launch, the project says who worked on it last.
      if (!launch) return;
      const first = defaultMaker(rows);
      if (!first) return setModelError("No maker is available. Check the lineup and reconnect a maker.");
      const selected = launch.maker;
      if (selected && !rows.some(m => m.id === selected.id && m.available && eligible(m, "maker"))) {
        showFailure(`${selected.label} is no longer available. Choose another maker in Lineup.`);
        return;
      }
      setMakerId(current => current || selected?.id || first.id);
      const check = launch.auditor;
      if (check && !rows.some(m => m.id === check.id && m.available && eligible(m, "auditor") && m.id !== (selected ?? first).id)) {
        showFailure(`${check.label} can’t audit this run. Review the lineup before starting.`);
        return;
      }
      setAuditorId(launch.auditor?.id ?? "");
      setRounds(launch.fixRounds);
      startOnOpen.current = true;
    }
    client.models().then(rows => ready(rows), e => ready(null, e));
    return () => {
      current = false;
      active.current?.controller.abort(); active.current = null;
    };
  }, [client, id]);

  // The lineup of the last run, once, and of each run that is followed. Nobody takes the place of one that is gone.
  useLayoutEffect(() => {
    if (!view || !models || restored.current === (followed ?? true)) return;
    restored.current = followed ?? true;
    if (!followed && (launched.current || makerId || watched.run || view.project.run)) return;
    const last = followed ?? view.project.last;
    const seat = (role: Role) => {
      const id = last?.lineup.find(s => s.role === role)?.model;
      if (!id) return;
      const found = models.find(m => m.id === id);
      return { id: found?.available && eligible(found, role) ? id : "", label: found?.label ?? id };
    };
    const was = seat("maker"), check = seat("auditor"), said: string[] = [];
    const next = was ? was.id : defaultMaker(models)?.id ?? "";
    if (!defaultMaker(models)) said.push("No maker is available. Check the lineup and reconnect a maker.");
    else if (!next) said.push(`${was!.label} made the last run and is no longer available. Choose a maker in Lineup.`);
    if (check && !check.id) said.push(`${check.label} checked the last run and is no longer available. The next run has no auditor unless you choose one in Lineup.`);
    setMakerId(next);
    setAuditorId(check?.id ?? "");
    setRounds(last?.fixRounds ?? 1);
    setModelError(said.join(" "));
  }, [view, models, followed]);

  const maker = models?.find(m => m.id === makerId && m.available && eligible(m, "maker"));
  const auditor = models?.find(m => m.id === auditorId && m.available && eligible(m, "auditor") && m.id !== makerId);
  const retryHere = retry && (retry.selection ?? []).join(",") === scope ? retry.instruction : undefined;
  const draft = running && loop && runScope === scope ? loop.input.instruction :
    drafts[scope] ?? retryHere ?? (!scope && view?.project.revision === 0 ? view.project.request : "");
  const busy = saving || loading || running;
  const historical = view?.revision !== view?.project.revision;

  function showFailure(message: string, input?: RunInput) {
    setPanel("progress");
    setPhase("");
    setFailure(message);
    setRetry(input);
  }

  function stopped(input: RunInput, revision?: number) {
    setPhase(revision !== undefined && revision > input.baseRevision ? "Stopped. Saved versions are kept." : "Stopped");
    setPanel("progress");
    setRetry(input);
  }

  /** Its outcome isn't known. Only Reload is offered until the project could be read again. */
  function unknown(message: string) {
    setPanel("progress");
    setPhase("");
    setUnsure(message);
  }
  const forget = () => setWatched(() => ({}));

  async function stop() {
    const job = active.current;
    if (!job || job.controller.signal.aborted) return;
    setPhase("Stopping");
    // Without its id this could stop another run, so it waits for the id.
    if (!job.run) { job.stopping = true; return; }
    job.controller.abort();
    try {
      const result = await client.stop(id, job.run);
      if (active.current !== job) return;
      let now = await load();
      while (result === "stopping" && now?.project.run?.id === job.run && active.current === job) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (active.current !== job) return;
        now = await load();
      }
      if (active.current !== job) return;
      if (!now) unknown("Couldn’t confirm the stop. Reload to check the project.");
      // It was over before the stop came. It stays the watched run, so its own events tell how it ended.
      else if (result === "ended") setPhase("");
      else { forget(); stopped(job.input, now.revision); }
    } catch (e) {
      unknown(`Couldn’t confirm the stop. ${problem(e)} Reload to check the project before another run.`);
    } finally {
      if (active.current === job) { active.current = null; setRunning(false); ask.current?.focus(); }
    }
  }

  function request(instruction: string, parts: string[]) {
    if (!maker || looking || unsure || !view || historical || busy) return;
    if (parts.some(p => !view.preview?.parents.has(p))) {
      showFailure("The selected parts changed. Select them again before retrying.");
      return;
    }
    const input: RunInput = {
      instruction, fixRounds: auditor ? fixRounds : 1, selection: parts.length ? parts : null, baseRevision: view.revision,
      lineup: [{ model: maker.id, role: "maker" }],
    };
    if (auditor) input.lineup.push({ model: auditor.id, role: "auditor" });
    void run(input);
  }

  /** Starts a run, or follows the one with this id. Only a run whose id is known is ever followed or stopped. */
  async function run(input: RunInput, known?: string) {
    if (!view || active.current) return;
    const controller = new AbortController(), { signal } = controller;
    const job: Job = { controller, input, run: known };
    active.current = job;
    const watch = (run: string) => setWatched(() => ({ run: { id: run, input } }));
    if (known) watch(known);
    setMoveNotice(undefined);
    setCollapsed(false);
    setRunning(true); setFailure(""); setRetry(undefined);
    setPhase(""); setPanel(undefined);
    let progress: Progress = { input, phase: known ? "Reconnecting" : "Starting", seats: {}, audits: {}, checks: 0 };
    setLoop(progress);
    let opened = view.revision, silent = 0, highWater = 0, seen = 0, replayed = false;
    const pending = new Set<number>();
    let failure: Error & { code?: string } | undefined;
    const on = (e: RunEvent) => {
      if (active.current !== job || signal.aborted || failure) return;
      seen++;
      if (seen > highWater || (e.type === "version" && e.revision > opened)) {
        highWater = Math.max(highWater, seen);
        silent = 0;
      }
      progress = advance(progress, e);
      setLoop(progress);
      if (e.type === "version") {
        if (e.score) {
          pending.delete(e.revision);
          rememberScores([e]);
        } else pending.add(e.revision);
        if (e.revision > opened) {
          opened = e.revision;
          setPanel(p => p === "score" ? undefined : p);
          void load();
        }
      }
      if (e.type === "done" || (e.type === "error" && e.code === "stale")) void readScores();
      if (e.type === "error") failure = Object.assign(new Error(e.message), { code: e.code });
    };
    try {
      // Only POST once. A follow replays the whole log, including findings.
      for (let delay = 1000; ;) {
        seen = 0;
        try {
          if (job.run) await client.follow(id, job.run, on, signal);
          else await client.run(id, input, on, signal, run => {
            job.run = run;
            watch(run);
            if (job.stopping) void stop();
          });
          if (signal.aborted) return;
          if (failure) throw failure;
          if (!progress.done) throw new Error("The connection ended before the run did.");
          break;
        } catch (e) {
          if (signal.aborted) return;
          const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
          if (!job.run && code === "busy") return showFailure(problem(e), input);
          const now = await load();
          if (signal.aborted) return;
          const ended = !!failure && code !== "lost" && code !== "missing";
          if (!now && !ended && code !== "stale") return unknown("Couldn’t check what became of the run. Reload to check the project.");
          if (ended || code === "stale") {
            forget();
            if (code === "stale") setPendingScores([...pending]);
            if (code === "stopped") return stopped(input, now?.revision);
            return showFailure(code === "stale" ? "The project changed. Review the latest version and retry. Your instruction is saved here."
              : `Run failed. ${problem(e)} Check the instruction or lineup and retry.`, input);
          }
          const live = now!.project.run;
          if (!job.run) {
            // Whatever runs here may be someone else's. It is followed as what it is, and this draft stays.
            if (live) return setPhase("");
            if (now!.revision > input.baseRevision) return showFailure("The answer to your request was lost, and a newer version has been stored since. Check it before you ask again.");
            return showFailure(`Run failed. ${problem(e)} Check the instruction or lineup and retry.`, input);
          }
          if (live && live.id !== job.run) return forget();
          if (!live) {
            if (replayed) {
              forget();
              return showFailure("Couldn’t find out how the run ended. Check the latest version before you ask again.");
            }
            replayed = true;
          } else {
            if (++silent > FOLLOWS_MAX) return unknown("The run can’t be followed at the moment. Reload to check the project.");
            setPhase("Reconnecting…");
            await new Promise(resolve => setTimeout(resolve, delay));
            delay = Math.min(delay * 2, 30_000);
            if (signal.aborted) return;
            setPhase("");
          }
          opened = Math.max(opened, now!.revision);
          failure = undefined;
          progress = { input, phase: "Reconnecting", seats: {}, audits: {}, checks: 0 };
        }
      }
      const stored = progress.version?.revision;
      const next = await load();
      if (signal.aborted) return;
      forget();
      if (!next) unknown(`${stored === undefined ? "The run is over" : `Version ${stored} is saved`}, but the project couldn’t be read. Reload to see it.`);
      if (stored === undefined || stored <= input.baseRevision || (next && next.revision < stored))
        return showFailure("No new version was stored. Your instruction is here to retry.", input);
      if (next && next.revision > stored) setPendingScores([...pending]);
      if (progress.done?.check === "unfinished") {
        setPanel("progress");
        setRetry(input);
        setPhase(`Version ${stored} is saved. Retry to run the maker and auditor again.`);
        return;
      }
      if (progress.done?.note) setPanel("progress");
      setPhase("");
      // What was typed since, or for something else, is not this run's instruction.
      const asked = (input.selection ?? []).join(",");
      setDrafts(({ [asked]: text, ...rest }) => text === undefined || text.trim() === input.instruction ? rest : { ...rest, [asked]: text });
    } finally {
      if (active.current === job && !signal.aborted) {
        active.current = null; setRunning(false);
      }
    }
  }

  // A human edit can end the stream while the previous version is still being
  // measured. Recheck metadata in the background up to the server's four-minute limit.
  // An Original project is never measured, so nothing is waited for.
  const waiting = view?.project.mode !== "original" && pendingScores.some(at => !scores[at] &&
    !view?.project.versions.find(v => v.revision === at)?.score);
  useEffect(() => {
    if (!waiting) return;
    const timers = [5, 15, 30, 60, 120, 180, 240].map(s => setTimeout(readScores, s * 1000));
    return () => timers.forEach(clearTimeout);
  }, [waiting, pendingScores, readScores]);

  // Fresh media addresses before the old ones end. A run shows its own versions, so it is left alone.
  useEffect(() => {
    const expires = view?.urlsExpireAt;
    if (!expires || busy) return;
    const { generation } = view;
    const delay = renewal.generation === generation ? renewal.delay : 1000;
    const timer = setTimeout(async () => {
      if (!await refresh(generation)) setRenewal({ generation, delay: Math.min(delay * 2, 60_000) });
    }, Math.max(delay, expires - Date.now() - RENEW_MS));
    return () => clearTimeout(timer);
  }, [view, busy, refresh, renewal]);
  useEffect(() => {
    const live = watched.run ?? view?.project.run;
    // A launch waits for pictures that are still being added, so that its run sees them all. When one failed, the person starts it.
    if (!view || busy || unsure || (!live && (!maker || looking))) return;
    const launch = startOnOpen.current;
    startOnOpen.current = false;
    if (live && !error && !failure && !historical) {
      setFollowed(live.input);
      const parts = live.input.selection ?? [];
      select(parts.filter(p => view.preview?.parents.has(p)));
      void run(live.input, live.id);
      return;
    }
    if (launch && maker && !live && !lookError && !view.revision) {
      request((drafts[""] ?? view.project.request).trim() || (view.project.mode === "original" ? "Make the piece the request asks for." : "Recreate the motion in this video."), []);
    }
  }, [view, maker, busy, looking, id, error, unsure, failure, watched]);

  if (!view) return <div className="mx-auto grid max-w-2xl gap-stack py-12">
    <Button href="/motion" variant="quiet" size="lg" icon={ArrowLeft} className="justify-self-start">Projects</Button>
    {error ? <><p role="alert">{error}</p><Button size="lg" onClick={() => load()}>Retry</Button></> : <p role="status">Opening project…</p>}
  </div>;

  const { project, preview, revision } = view;
  const original = project.mode === "original";
  const versions = [...project.versions].sort((a,b) => b.revision - a.revision);
  const current = versions.find(v => v.revision === revision);
  const runVersion = loop?.version?.revision === revision;
  const score = current?.score ?? scores[revision] ?? null;
  const measuring = running && !loop?.done && loop?.measuring === revision;
  const edited = current?.maker === "You" || current?.maker === "Another person" || preview?.spec.rebranded;
  const verdict = !score && !measuring && edited ? "Not checked after editing" : scoreVerdict(score, measuring);
  const review = auditRevision ? auditFor(auditRevision, versions, loop, models, original) : undefined;
  const own = auditFor(revision, versions, loop, models, original);
  const auditing = running && runVersion && loop?.seats.auditor === "Working";
  const unaudited = original && !own.audit && own.check !== "unfinished" && !auditing;
  const spec = preview?.spec;
  const report = spec?.report;
  const blocked = busy || historical;
  blockedRef.current = blocked;
  historicalRef.current = historical;
  const openSlots = spec ? spec.slots.flatMap(s => (s.kind === "image" || s.kind === "video") && !s.media ? [{ id: s.id, label: s.label ?? s.id, kind: s.kind }] : []) : [];
  function fillSlot(slotId: string, file: File) {
    if (blocked) return;
    void apply(async upload => ({ op: "media", slot: slotId, swap: { media: await upload(file) } }));
  }
  function dropMedia(file: File): string | null {
    if (blocked || !spec || !preview) return "Cannot replace media right now.";
    const scopeSet = new Set([...preview.parents.keys()].filter(pid => pathTo(preview, pid).some(a => selection.includes(a))));
    const isShared = (slotId: string) => [...preview.markup.parts].some(([pid, { el }]) => el.slot === slotId && !scopeSet.has(pid));
    const selectedSlots = [...new Set(selection.map(pid => preview.markup.parts.get(pid)?.el.slot).filter((sid): sid is string => !!sid))]
      .map(sid => spec.slots.find(s => s.id === sid))
      .filter((s): s is Extract<MotionStudioSpec["slots"][number], { kind: "image" | "video" }> => !!s && (s.kind === "image" || s.kind === "video"));
    if (selectedSlots.length === 1) {
      const slot = selectedSlots[0]!;
      if (isValidMediaFile(file, slot.kind)) {
        if (isShared(slot.id)) return `“${slot.label ?? slot.id}” is shared with unselected parts. Select all parts using it or replace it from its slot.`;
        fillSlot(slot.id, file);
        return null;
      }
      if (!isValidMediaFile(file, "image") && !isValidMediaFile(file, "video")) {
        return `“${file.name}” isn’t a supported image or video file.`;
      }
      return `“${file.name}” isn’t a supported ${slot.kind} file for ${slot.label ?? slot.id}.`;
    }
    const isImage = isValidMediaFile(file, "image");
    const isVideo = isValidMediaFile(file, "video");
    if (!isImage && !isVideo) return `“${file.name}” isn’t a supported image or video file.`;
    if (selectedSlots.length > 1) return `Multiple media slots are selected. Drop “${file.name}” onto a specific slot chip.`;
    const matching = openSlots.filter(s => isValidMediaFile(file, s.kind));
    if (matching.length === 1) {
      if (selection.length > 0 && isShared(matching[0]!.id)) {
        return `“${matching[0]!.label}” is shared with unselected parts. Select all parts using it or replace it from its slot.`;
      }
      fillSlot(matching[0]!.id, file);
      return null;
    }
    if (matching.length === 0) return `No open ${isImage ? "image" : "video"} slot matches “${file.name}”. Select a slot first.`;
    return `Multiple open slots match “${file.name}”. Drop it onto a specific slot chip.`;
  }
  async function importSpec(next: MotionStudioSpec): Promise<string | null> {
    if (blockedRef.current) return "Cannot import while busy or viewing an older version.";
    const expectedProject = id;
    let outcome: string | null = null;
    const ok = await apply(async (_upload, latest) => {
      if (projectRef.current !== expectedProject || historicalRef.current) {
        outcome = "Import cancelled because the viewed project or version changed.";
        return;
      }
      const built = buildImportPatch(latest.spec, next);
      if (!built) { outcome = "No changes found in the imported JSON."; return; }
      if ("error" in built) { outcome = built.error; return; }
      return { op: "patch", parts: built.parts, patch: built.patch };
    });
    if (outcome) return outcome;
    return ok ? null : "Import failed. See the error message above.";
  }
  const sameRetry = retryHere !== undefined && (!draft.trim() || draft.trim() === retryHere);
  const retryMissing = retry?.selection?.some(p => !preview?.parents.has(p));
  function clearRun() {
    setPanel(p => p === "progress" || p === "audit" || p === "score" ? undefined : p);
    setPhase(""); setFailure(""); setRetry(undefined);
  }
  const apply: Save = async make => {
    if (historical || running) return false;
    const ok = await save(async (baseRevision, latest) => {
      if (!latest) throw new Error("Reload the latest version before editing.");
      const change = await make(async file => (await client.uploadMedia(id, file)).media, latest);
      if (!change) return;
      const edit = checkedEdit(change);
      const version = await client.edit(id, { baseRevision, edit });
      if (edit.op === "offset") {
        // The base may be older than some of the checks, so what they say of it now is no news of this move either.
        const before = new Set([...versions.find(v => v.revision === baseRevision)?.warnings ?? [], ...validateMotionSpec(latest.spec).warnings.map(w => w.message)]);
        const text = version.warnings.filter(w => !before.has(w) && !isInteractionNote(w)).join(" ");
        if (text) setMoveNotice({ revision: version.revision, text });
      }
      return version;
    });
    if (ok) clearRun();
    else setMoveNotice(undefined);
    return ok;
  };
  const counts = (key: string, saved: string) => fresh.current.has(key) || changes[key]?.from === saved;
  const form = {
    save: apply, busy,
    draft: (key: string, saved: string) => counts(key, saved) ? changes[key]?.value : undefined,
    settle: (key: string, saved: string) => { if (changes[key] && !counts(key, saved)) form.clear([key]); },
    set: (key: string, value: string | File, from: string) => { fresh.current.add(key); setChanges(all => ({ ...all, [key]: { value, from } })); },
    clear: (keys: string[], expected?: string | File) => setChanges(all => {
      const next = { ...all };
      for (const key of keys) if (next[key]?.value === (expected ?? changes[key]?.value)) delete next[key];
      return next;
    }),
  };
  async function changeLooks(actions: (() => Promise<Look[]>)[]) {
    setLooking(true); setLookError("");
    try { for (const action of actions) updateLooks(await action()); } catch (e) { setLookError(`Couldn’t change the pictures. ${problem(e)}`); }
    setLooking(false);
  }
  const choose = (ids: string[]) => { setPanel(undefined); setTime(playhead.current); select(ids); };
  const visit = (at: number) => {
    setMoveNotice(undefined);
    clearRun();
    setPanel(undefined);
    void load(project, at);
    if (!scores[at] && !versions.find(v => v.revision === at)?.score) void readScores();
  };
  function undo() {
    setMoveNotice(undefined);
    clearRun();
    void save(base => client.undo(id, base));
  }
  const missing = report?.notRecreated.length ?? 0;
  const reportLabel = missing ? `${missing} ${missing === 1 ? "thing" : "things"} not ${original ? "done" : "recreated"}` : original ? "Report" : "Recreation report";
  const status = running && loop ? phase || activity(loop, models, original) :
    saving ? "Saving…" : loading ? "Opening version…" : phase;
  const brandDirty = !!spec && brandFields(spec, form.draft).dirty;
  const inspecting = !panel && !!selection.length && !historical && !running;
  const name = selection.map(p => preview?.names.get(p)).join(", ");
  const hidden = inspecting && preview ? selection.map(id => visibility(preview, id, playhead.current)).find(t => t !== undefined) : undefined;
  const title = panel ? { parts: "Parts", brand: "Brand", lineup: "Lineup", report: original ? "Report" : "Recreation report", score: `Measurement · V${revision}`, look: "Pictures for the look", progress: "Progress", audit: `Audit · V${revision}` }[panel] :
    inspecting ? name : "Progress";
  // Who is gone matters to the next run, so it is said once this one is over.
  const lineupError = running && followed && models ? "" : modelError;
  const progress = running || error || unsure || failure || retry || modelError;
  const showingProgress = panel === "progress" || (!panel && !inspecting && !collapsed && !!progress);
  const showPanel = panel || inspecting || showingProgress;
  function toggle(next: typeof panel, button: HTMLButtonElement) {
    opener.current = button;
    setPanel(panel === next ? undefined : next);
  }
  function closePanel() {
    if (showingProgress) setCollapsed(true);
    if (inspecting) choose([]);
    else setPanel(undefined);
    if (panel === "score") measurementButton.current?.focus();
    else if (!historical) ask.current?.focus();
  }
  return <div className="motion-studio mx-auto flex max-w-7xl flex-col text-foreground wrap-anywhere">
    <span aria-live="polite" className="sr-only">
      {!running && runVersion && loop?.done && review?.label && `Version ${revision}. ${review.label}.`}
    </span>
    <header className="my-float flex h-12 shrink-0 items-center gap-1 sm:gap-2">
      <IconButton icon={ArrowLeft} label="All motion projects" href="/motion" size="lg" className="-ml-3" />
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-base font-medium tracking-tight sm:text-xl">{projectTitle(project, spec?.title)}</h1>
        {project.request && <p className="truncate text-xs text-muted-foreground sm:text-sm">{project.request}</p>}
      </div>
      {report && <Button variant="quiet" size="lg" pressed={panel === "report"} icon={ChevronDown}
        aria-label={reportLabel}
        className="whitespace-nowrap px-2 text-xs max-sm:[&_svg]:hidden sm:text-sm"
        onClick={(e: React.MouseEvent<HTMLButtonElement>) => { setMoveNotice(undefined); toggle("report", e.currentTarget); }}>
        {missing ? <><span className="sm:hidden">{missing} not {original ? "done" : "recreated"}</span><span className="max-sm:hidden">{reportLabel}</span></> : reportLabel}
      </Button>}
      <IconButton icon={Images} label="Pictures for the look" size="lg" pressed={panel === "look"} onClick={(e: React.MouseEvent<HTMLButtonElement>) => toggle("look", e.currentTarget)} />
      {current && <Export client={client} id={id} revision={revision} saving={saving} spec={spec} onImport={importSpec} importDisabled={blocked} />}
    </header>
    <div className="contents lg:flex lg:flex-1 lg:gap-stack">
      <div className="contents min-w-0 lg:flex lg:flex-1 lg:flex-col">
        <Stage project={project} preview={preview} revision={revision} running={running} saving={saving} generation={view.generation} playhead={playhead} selection={selection}
          refresh={refresh} jump={jump} onTime={ms => { if (selection.length) setTime(ms); }}
          select={choose} move={historical || running ? undefined : edit => apply(async () => edit)}
          onDropMedia={blocked ? undefined : dropMedia}
          onDropSlot={blocked ? undefined : fillSlot}
          openSlots={blocked ? undefined : openSlots}
          score={current && (!original || unaudited) && <div aria-live="polite" className="min-w-0 whitespace-normal text-xs text-muted-foreground">
            {score ? <Button ref={measurementButton} size="lg" variant="quiet" icon={ChevronDown} pressed={panel === "score"}
              aria-label={scoreText(score)} className="flex-row-reverse gap-1 px-2 text-xs"
              onClick={() => setPanel(panel === "score" ? undefined : "score")}>
              <span>{verdict}<span className="hidden font-normal @xl:inline"> · {scoreCounts(score)}</span></span>
            </Button> : original ? "Not audited" : verdict}
          </div>}
          notice={moveNotice?.revision === revision && <Surface variant="raised" className="absolute inset-x-2 bottom-2 z-10 ml-auto flex max-h-full max-w-lg items-start gap-1 overflow-y-auto p-2 pl-3 text-sm shadow-lg">
            <p role="status" className="min-w-0 flex-1">{moveNotice.text}</p>
            <Button size="lg" variant="quiet" className="px-2 text-sm" disabled={blocked || !current?.canUndo} onClick={undo}>Undo move</Button>
            <IconButton size="lg" label="Dismiss warning" icon={X} onClick={() => { setMoveNotice(undefined); ask.current?.focus(); }} />
          </Surface>} />
        {!!project.versions.length && <section className="studio-versions flex min-w-0 shrink-0 items-center gap-2 border-t border-white/10">
          <FilterRow label="Versions">
            {versions.map(v =>
              <Button key={v.revision} ref={v.revision === revision ? selectedVersion : undefined} size="lg" variant="quiet" pressed={v.revision === revision}
                aria-label={`V${v.revision} · ${v.maker}`} className="min-w-11 px-3 text-sm" disabled={saving || running} onClick={() => visit(v.revision)}>
                <span>V{v.revision}<span className={versions.length > 1 ? "max-md:hidden" : undefined}> · {v.maker}</span></span>
              </Button>)}
          </FilterRow>
          {review?.label && review.revision === revision && <Button size="lg" variant="quiet" icon={ListChecks} pressed={panel === "audit" || (running && showingProgress)}
            className="max-w-1/2 px-2 text-xs max-md:[&_svg]:hidden md:text-sm" aria-label={`Audit · ${review.label}`}
            onClick={(e: React.MouseEvent<HTMLButtonElement>) => running ? setPanel("progress") : toggle("audit", e.currentTarget)}>
            <span className="truncate max-md:hidden">{review.label}</span>
            <span className="md:hidden">{review.shortLabel}</span>
          </Button>}
          {runVersion && !progress && !review?.label && <IconButton size="lg" icon={History} label="Show progress" pressed={panel === "progress"}
            onClick={(e: React.MouseEvent<HTMLButtonElement>) => toggle("progress", e.currentTarget)} />}
          <IconButton size="lg" icon={Undo2} label="Undo" disabled={blocked || !current?.canUndo}
            onClick={undo} />
        </section>}
      </div>
      {!!showPanel && <Surface variant="glass" className="studio-panel my-1 flex flex-col px-4 py-2 lg:my-0 lg:w-80">
        <div className="flex shrink-0 items-center gap-2 text-sm">
          <h2 className="min-w-12 flex-1 truncate font-medium">{title}</h2>
          {hidden !== undefined && <span className="text-xs text-muted-foreground">
            {typeof hidden === "number" ? <Button size="lg" variant="quiet" className="px-1 text-xs" onClick={() => jump.current?.(hidden)}>Jump to first appearance</Button> : "Not visible here"}
          </span>}
          {!running && !showingProgress && status && <span role="status" className={`min-w-0 text-xs text-muted-foreground ${hidden === undefined ? "" : "sr-only"}`}>{status}</span>}
          {panel === "brand" && <Button type="submit" form="motion-brand" size="lg" disabled={busy || !brandDirty}>Apply brand</Button>}
          <IconButton label={inspecting ? "Clear selection" : "Close panel"} icon={X} size="lg" onClick={closePanel} />
        </div>
        <div ref={controls} className="min-h-0 overflow-y-auto overscroll-contain p-1">
          {(running || showingProgress) && status && <p role="status" className="mb-float text-sm font-medium">{status}</p>}
          {showingProgress && loop && <>
            {!unsure && <Seats progress={loop} models={models} running={running} />}
            {running && <p className="mb-stack text-xs text-muted-foreground">Editing is paused</p>}
            {!running && !phase && loop.version && <p className="mb-stack text-sm text-muted-foreground">Version {loop.version.revision} stored</p>}
          </>}
          {(error || unsure || failure || lineupError) && <p role="alert" className="mb-float text-sm leading-relaxed text-destructive">{[unsure, error].filter(Boolean).join(" ") || [failure, lineupError].filter(Boolean).join(" ")}
            {(error || unsure) && <Button size="lg" variant="quiet" onClick={() => load()}>Reload</Button>}</p>}
          {retryMissing && retry && <Field as="textarea" label="The original parts are gone. Select new parts to reuse this instruction." readOnly value={retry.instruction} />}
          {retry && !retryMissing && !sameRetry && <Button size="lg" variant="secondary" disabled={blocked || !!unsure || looking || !maker}
            onClick={() => { choose(retry.selection ?? []); request(retry.instruction, retry.selection ?? []); }}>Retry</Button>}
          {inspecting && drafts[""] && <p className="text-xs text-muted-foreground">Project draft kept</p>}
          {typeof hidden === "number" && <p className="text-xs text-muted-foreground">Selection isn’t visible here.</p>}
          {showingProgress && loop?.done?.note && !review?.label && <p className="text-sm">{loop.done.note}</p>}
          {(panel === "audit" || (showingProgress && (running || runVersion))) && review?.label && <Audit key={review.revision} review={review} inProgress={showingProgress} names={preview?.names} jump={f => {
            jump.current?.(f.t);
            if (!preview?.parents.has(f.part)) select([]);
            else if (historical || running) select([f.part]);
            else {
              auditScroll.current = { revision, top: controls.current?.scrollTop ?? 0 };
              choose([f.part]);
              ask.current?.focus();
            }
          }} />}
          {panel === "score" && score && <section aria-label="Measurement" className="grid gap-stack py-float text-sm leading-relaxed">
            <h3 className="text-base font-semibold">{scoreCounts(score)}</h3>
            {!!score.notes.length && <ul className="grid list-disc gap-stack pl-panel">
              {score.notes.map((note, i) => <li key={i}>{note}</li>)}
            </ul>}
          </section>}
          {panel === "report" && spec && <Report key={revision} spec={spec} version={current} original={original} unmeasured={original ? [] : project.unmeasured} />}
          {panel === "look" && <div className="grid gap-stack">
            <p className="text-sm text-muted-foreground">{original ? "The maker takes the look from these. They count from the next run." : "The maker takes the look from these and the motion from the video. They count from the next run."}</p>
            <Looks pictures={project.looks} disabled={looking || busy} add={files => void changeLooks(files.map(file => () => client.addLook(id, file)))}
              remove={look => void changeLooks([() => client.removeLook(id, look)])} />
            {lookError && <p role="alert" className="text-sm text-destructive">{lookError}</p>}
          </div>}
          {panel === "parts" && preview && <Parts preview={preview} selection={selection} select={choose} />}
          {panel === "brand" && spec && <Brand spec={spec} {...form} />}
          {panel === "lineup" && <fieldset disabled={busy}><Lineup fixRounds={fixRounds} setRounds={setRounds} maker={maker} auditor={auditor} models={models ?? []} change={(role, next) => {
            setModelError("");
            if (role === "maker") { setMakerId(next); if (auditorId === next) setAuditorId(""); }
            else setAuditorId(next);
          }} /></fieldset>}
          {inspecting && preview && <Inspector {...form} preview={preview} selection={selection} time={playhead.current} disabled={running} />}
        </div>
      </Surface>}
    </div>
    <div className="studio-dock grid shrink-0 grid-cols-1 gap-float pt-1 lg:pt-float">
      {!panel && !inspecting && collapsed && !!progress &&
        <Button variant="quiet" size="lg" aria-label="Show progress" className="justify-self-start text-sm" onClick={() => setPanel("progress")}><span role="status">{status || "Show progress"}</span></Button>}
      {historical ? <Surface variant="pill" className="w-full! justify-between gap-1 px-1">
        <p className="pl-3 text-sm max-sm:sr-only">Viewing version {revision}</p>
        <span aria-hidden className="pl-2 text-sm sm:hidden">V{revision}</span>
        <Button size="lg" className="ml-auto max-sm:px-2 max-sm:text-sm max-sm:[&_svg]:hidden" icon={RotateCcw} disabled={busy} onClick={() => save(base => client.restore(id, revision, base))}>Restore as new version</Button>
        <Button size="lg" variant="quiet" className="max-sm:px-2 max-sm:text-sm" disabled={busy} onClick={() => visit(project.revision)}>Back to latest</Button>
      </Surface> : <form className="min-w-0" onSubmit={e => {
        e.preventDefault();
        const instruction = draft.trim() || (sameRetry ? retry?.instruction : "");
        if (instruction || !revision) request(instruction || (original ? "Make the piece the request asks for." : "Recreate the motion in this video."), selection);
      }}>
        <Surface variant="pill" className="w-full! gap-1 px-1">
          {preview && <Button icon={ListTree} variant="quiet" size="lg" className="min-w-11 px-3 text-sm" pressed={panel === "parts"}
            onClick={() => setPanel(panel === "parts" ? undefined : "parts")}><span className="max-md:sr-only">Parts · {preview.names.size}</span></Button>}
          {spec && <Button icon={Palette} size="lg" variant="quiet" className="min-w-11 px-3 text-sm" pressed={panel === "brand"}
            onClick={() => setPanel(panel === "brand" ? undefined : "brand")}><span className="max-w-32 truncate max-md:sr-only">{spec.brand ? `Brand · ${spec.brand.name}` : "Brand"}</span></Button>}
          <input ref={ask} className="h-11 min-w-0 flex-1 truncate bg-transparent px-1 text-base outline-none placeholder:text-muted-foreground"
            aria-label={selection.length ? "Change only the selection" : revision ? "Ask for a change" : original ? "What should it make?" : "What should it recreate?"}
            placeholder={selection.length ? `Change ${name}…` : "Ask for a change…"}
            value={draft} readOnly={running} onChange={e => setDrafts(all => ({ ...all, [scope]: e.target.value }))} />
          <Button icon={SlidersHorizontal} size="lg" variant="quiet" className="min-w-11 px-3 text-sm" pressed={panel === "lineup"}
            onClick={() => setPanel(panel === "lineup" ? undefined : "lineup")}><span className="max-w-48 truncate max-md:sr-only">{maker?.label}{auditor && ` + ${auditor.label}`} · Lineup</span></Button>
          {running ? <Button size="lg" icon={Square} busy={phase === "Stopping"} onClick={stop}>Stop</Button> :
            <Button size="lg" type="submit" icon={ArrowUp} className="min-w-11 px-3 text-sm" disabled={busy || !!unsure || looking || !maker || (!draft.trim() && !sameRetry && !!revision)}>
              <span className="max-sm:sr-only">{sameRetry ? "Retry" : revision ? "Ask" : "Make component"}</span>
            </Button>}
        </Surface>
      </form>}
    </div>
  </div>;
}
