"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MOTION_MODEL_REGISTRY } from "@stash/schema";
import { ArrowLeft, ArrowUp, ListChecks, History, Images, RotateCcw, Square, ListTree, Palette, X, SlidersHorizontal, ChevronDown, Undo2 } from "lucide-react";
import { Button, Field, FilterRow, IconButton, Surface } from "@/ui";
import { isStale, motionClient, problem, scoreCounts, scoreText, scoreVerdict, type Look, type Model, type MotionStudioClient, type RunEvent, type RunInput } from "./client";
import { Brand, brandFields, checkedEdit, Inspector, Parts, type Save, type Drafts } from "./Inspector";
import { defaultMaker, eligible, Lineup } from "./Lineup";
import { Export } from "./Export";
import { Looks } from "./Looks";
import { Report } from "./Report";
import { visibility } from "./properties";
import { Stage } from "./Stage";
import { activity, advance, Seats, type Progress } from "./Progress";
import { Audit, auditFor } from "./Audit";
import { projectTitle, takeLaunch } from "./launch";
import { RENEW_MS, useProject } from "./useProject";

type Job = { controller: AbortController; input: RunInput; run?: string };

export function MotionStudio({ client = motionClient, id }: { client?: MotionStudioClient; id: string }) {
  const { view, loading, saving, save, load, refresh, updateLooks, error, selection, select, scores, rememberScores, readScores } = useProject(client, id);
  const [collapsed, setCollapsed] = useState(false);
  const [panel, setPanel] = useState<"parts" | "brand" | "lineup" | "report" | "score" | "look" | "audit" | "progress">();
  const [changes, setChanges] = useState<Drafts>({});
  const [, setTime] = useState(0);
  const jump = useRef<((t: number) => void) | null>(null);
  const ask = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [renewal, setRenewal] = useState({ generation: 0, delay: 1000 });
  const startOnOpen = useRef(false);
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
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pendingScores, setPendingScores] = useState<number[]>([]);
  const [moveNotice, setMoveNotice] = useState<{ revision: number; text: string }>();
  const [runMode, setRunMode] = useState<"sent" | "following">();
  const running = !!runMode;
  const [phase, setPhase] = useState("");
  const [loop, setLoop] = useState<Progress>();
  const [failure, setFailure] = useState("");
  const [retry, setRetry] = useState<RunInput>();
  const [looking, setLooking] = useState(false);
  const [lookError, setLookError] = useState("");
  const active = useRef<Job | null>(null);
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
    if (error || modelError) setCollapsed(false);
  }, [error, modelError]);

  const runScope = (loop?.input.selection ?? []).join(",");
  const dirty = saving || Object.keys(changes).length > 0 ||
    Object.entries(drafts).some(([key, text]) => text.trim() && (runMode !== "sent" || key !== runScope));
  useEffect(() => {
    const block = (e: DragEvent) => { if (e.dataTransfer?.files?.length || e.dataTransfer?.types?.includes("Files")) e.preventDefault(); };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => { window.removeEventListener("dragover", block); window.removeEventListener("drop", block); };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    const leave = (e: MouseEvent) => {
      const link = e.target instanceof Element && e.target.closest("a[href]");
      if (link && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.shiftKey && link.getAttribute("target") !== "_blank" &&
          !link.hasAttribute("download") && !window.confirm("Leave and discard your unsaved changes?")) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", leave, true);
    return () => { window.removeEventListener("beforeunload", warn); document.removeEventListener("click", leave, true); };
  }, [dirty]);

  useEffect(() => {
    let current = true;
    function ready(rows: Model[] | null, error?: unknown) {
      if (!current) return;
      const launch = takeLaunch(id);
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
      const first = defaultMaker(rows);
      if (!first) return setModelError("No maker is available. Check the lineup and reconnect a maker.");
      const selected = launch?.maker;
      if (selected && !rows.some(m => m.id === selected.id && m.available && eligible(m, "maker"))) {
        showFailure(`${selected.label} is no longer available. Choose another maker in Lineup.`);
        return;
      }
      setMakerId(current => current || selected?.id || first.id);
      const check = launch?.auditor;
      if (check && !rows.some(m => m.id === check.id && m.available && eligible(m, "auditor") && m.id !== (selected ?? first).id)) {
        showFailure(`${check.label} can’t audit this run. Review the lineup before starting.`);
        return;
      }
      if (launch) {
        setAuditorId(launch.auditor?.id ?? "");
        setRounds(launch.fixRounds);
        startOnOpen.current = true;
      }
    }
    client.models().then(rows => ready(rows), e => ready(null, e));
    return () => { current = false; active.current?.controller.abort(); active.current = null; };
  }, [client, id]);

  const maker = models?.find(m => m.id === makerId && m.available && eligible(m, "maker"));
  const auditor = models?.find(m => m.id === auditorId && m.available && eligible(m, "auditor") && m.id !== makerId);
  const draft = running && loop && runScope === scope ? loop.input.instruction :
    drafts[scope] ?? (!scope && view?.project.revision === 0 ? view.project.request : "");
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

  async function stop() {
    const job = active.current;
    if (!job || job.controller.signal.aborted) return;
    job.controller.abort();
    setPhase("Stopping");
    try {
      const result = await client.stop(id, job.run);
      if (active.current !== job) return;
      let saved = await load();
      while (result === "stopping" && saved?.project.run && (!job.run || saved.project.run.id === job.run) && active.current === job) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (active.current !== job) return;
        saved = await load();
      }
      if (active.current !== job) return;
      if (result === "stopped") stopped(job.input, saved?.revision);
      else {
        setPanel("progress");
        setPhase(result === "ended" ? "The run had already ended." : "Stopping. The run has ended but cleanup may still be in progress.");
        setRetry(job.input);
      }
    } catch (e) {
      showFailure(`Couldn’t confirm the stop. ${problem(e)} Reload to check the project before another run.`);
    } finally {
      if (active.current === job) { active.current = null; setRunMode(undefined); ask.current?.focus(); }
    }
  }

  async function run(instruction: string, parts: string[], live?: NonNullable<typeof view>["project"]["run"]) {
    if ((!live && (!maker || looking)) || !view || historical || busy || active.current) return;
    if (!live && parts.some(p => !view.preview?.parents.has(p))) {
      showFailure("The selected parts changed. Select them again before retrying.");
      return;
    }
    const input: RunInput = live?.input ?? {
      instruction, fixRounds: auditor ? fixRounds : 1, selection: parts.length ? parts : null, baseRevision: view.revision,
      lineup: [{ model: maker!.id, role: "maker" }],
    };
    if (!live && auditor) input.lineup.push({ model: auditor.id, role: "auditor" });
    const controller = new AbortController();
    const job: Job = { controller, input, run: live?.id };
    active.current = job;
    setMoveNotice(undefined);
    const following = !!live;
    if (!following) setDrafts(all => ({ ...all, [parts.join(",")]: instruction }));
    setCollapsed(false);
    setRunMode(following ? "following" : "sent"); setFailure(""); setRetry(undefined);
    setPhase(""); setPanel(undefined);
    let progress: Progress = { input, phase: live ? "Reconnecting" : "Starting", seats: {}, audits: {}, checks: 0 };
    setLoop(progress);
    let opened = view.revision;
    const pending = new Set<number>();
    let failure: Error | undefined;
    const on = (e: RunEvent) => {
      if (active.current !== job || controller.signal.aborted || failure) return;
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
    let refreshed: Awaited<ReturnType<typeof load>>;
    try {
      // Only POST once. A follow replays the whole log, including findings.
      for (let delay = 1000; ; delay = Math.min(delay * 2, 30_000)) {
        try {
          if (live) await client.follow(id, on, controller.signal);
          else await client.run(id, input, on, controller.signal, run => { job.run = run; });
          if (controller.signal.aborted) return;
          if (failure) throw failure;
          if (!progress.done) throw new Error("The connection ended before the run did.");
          break;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (!live && e && typeof e === "object" && "code" in e && e.code === "busy") {
            showFailure(problem(e), input);
            return;
          }
          refreshed = await load();
          if (controller.signal.aborted) return;
          if (failure || isStale(e) || !refreshed) throw e;
          if (!refreshed.project.run) {
            if (refreshed.revision <= input.baseRevision) throw e;
            // A cut can race the final store. Require a version from this stream
            // or its replay before treating the newer project as our result.
            if (!progress.version) {
              opened = refreshed.revision;
              progress = { input, phase: "Reconnecting", seats: {}, audits: {}, checks: 0 };
              await client.follow(id, on, controller.signal);
              if (controller.signal.aborted) return;
              if (failure) throw failure;
              if (!progress.version) throw e;
            }
            break;
          }
          // Ours is over and another one works here. It is followed as what it is, and this draft stays.
          if (job.run && refreshed.project.run.id !== job.run) return;
          live = refreshed.project.run;
          job.run = live.id;
          opened = Math.max(opened, refreshed.revision);
          setPhase("Reconnecting…");
          await new Promise(resolve => setTimeout(resolve, delay));
          if (controller.signal.aborted) return;
          setPhase("");
          failure = undefined;
          progress = { input, phase: "Reconnecting", seats: {}, audits: {}, checks: 0 };
        }
      }
      const stored = progress.version?.revision;
      const next = await load();
      if (controller.signal.aborted) return;
      if (stored === undefined || stored <= input.baseRevision || (next && next.revision < stored)) {
        showFailure("No new version was stored. Your instruction is here to retry.", input);
        return;
      }
      if (next && next.revision > stored) setPendingScores([...pending]);
      if (progress.done?.check === "unfinished") {
        setPanel("progress");
        setRetry(input);
        setPhase(`Version ${stored} is saved. Retry to run the maker and auditor again.`);
        return;
      }
      // Without a preview the run was still good: the error offers Reload, never a second run.
      if (!next || progress.done?.note) setPanel("progress");
      if (!following) setDrafts(all => ({ ...all, [parts.join(",")]: "" }));
      setPhase("");
    } catch (e) {
      if (controller.signal.aborted) return;
      if (isStale(e)) setPendingScores([...pending]);
      if (refreshed && e && typeof e === "object" && "code" in e && e.code === "stopped") {
        stopped(input, refreshed.revision);
        return;
      }
      // Cut off and the project can't be read: the run may be good, so only Reload is offered.
      if (!refreshed && !failure && !isStale(e)) return showFailure("");
      showFailure(!refreshed ? "" : isStale(e) ? "The project changed. Review the latest version and retry. Your instruction is saved here."
        : `Run failed. ${problem(e)} Check the instruction or lineup and retry.`, input);
    } finally {
      if (active.current === job && !controller.signal.aborted) {
        active.current = null; setRunMode(undefined);
      }
    }
  }

  // A human edit can end the stream while the previous version is still being
  // measured. Recheck metadata in the background up to the server's four-minute limit.
  const waiting = pendingScores.some(at => !scores[at] &&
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
    // A launch waits for pictures that are still being added, so that its run sees them all.
    if (!view || busy || (!view.project.run && (!maker || looking))) return;
    const launch = startOnOpen.current;
    startOnOpen.current = false;
    const live = view.project.run;
    if (live && !error && !failure && !historical) {
      setRounds(live.input.fixRounds);
      setMakerId(live.input.lineup.find(s => s.role === "maker")?.model ?? "");
      setAuditorId(live.input.lineup.find(s => s.role === "auditor")?.model ?? "");
      const parts = live.input.selection ?? [];
      select(parts.filter(p => view.preview?.parents.has(p)));
      void run(live.input.instruction, parts, live);
      return;
    }
    if (launch && maker && !live && !view.revision) {
      void run((drafts[""] ?? view.project.request).trim() || "Recreate the motion in this video.", []);
    }
  }, [view, maker, busy, looking, id, error, failure]);

  if (!view) return <div className="mx-auto grid max-w-2xl gap-stack py-12">
    <Button href="/motion" variant="quiet" size="lg" icon={ArrowLeft} className="justify-self-start">Projects</Button>
    {error ? <><p role="alert">{error}</p><Button size="lg" onClick={() => load()}>Retry</Button></> : <p role="status">Opening project…</p>}
  </div>;

  const { project, preview, revision } = view;
  const versions = [...project.versions].sort((a,b) => b.revision - a.revision);
  const current = versions.find(v => v.revision === revision);
  const runVersion = loop?.version?.revision === revision;
  const score = current?.score ?? scores[revision] ?? null;
  const measuring = running && !loop?.done && loop?.measuring === revision;
  const edited = current?.maker === "You" || current?.maker === "Another person" || preview?.spec.rebranded;
  const verdict = !score && !measuring && edited ? "Not checked after editing" : scoreVerdict(score, measuring);
  const review = auditRevision ? auditFor(auditRevision, versions, loop, models) : undefined;
  const spec = preview?.spec;
  const report = spec?.report;
  const blocked = busy || historical;
  const sameRetry = retry && (retry.selection ?? []).join(",") === scope;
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
        const before = versions.find(v => v.revision === baseRevision)?.warnings ?? [];
        const text = version.warnings.filter(w => !before.includes(w)).join(" ");
        if (text) setMoveNotice({ revision: version.revision, text });
      }
      return version;
    });
    if (ok) clearRun();
    else setMoveNotice(undefined);
    return ok;
  };
  const form = {
    drafts: changes, save: apply, busy,
    set: (key: string, value: string | File) => setChanges(all => ({ ...all, [key]: value })),
    clear: (keys: string[], expected?: string | File) => setChanges(all => {
      const next = { ...all };
      for (const key of keys) if (next[key] === (expected ?? changes[key])) delete next[key];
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
  const reportLabel = missing ? `${missing} ${missing === 1 ? "thing" : "things"} not recreated` : "Recreation report";
  const status = running && loop ? phase || activity(loop, models) :
    saving ? "Saving…" : loading ? "Opening version…" : phase;
  const brandDirty = !!spec && brandFields(spec, changes).dirty;
  const inspecting = !panel && !!selection.length && !historical && !running;
  const name = selection.map(p => preview?.names.get(p)).join(", ");
  const hidden = inspecting && preview ? selection.map(id => visibility(preview, id, playhead.current)).find(t => t !== undefined) : undefined;
  const title = panel ? { parts: "Parts", brand: "Brand", lineup: "Lineup", report: "Recreation report", score: `Measurement · V${revision}`, look: "Pictures for the look", progress: "Progress", audit: `Audit · V${revision}` }[panel] :
    inspecting ? name : "Progress";
  const progress = running || error || failure || retry || modelError;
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
        {missing ? <><span className="sm:hidden">{missing} not recreated</span><span className="max-sm:hidden">{reportLabel}</span></> : reportLabel}
      </Button>}
      <IconButton icon={Images} label="Pictures for the look" size="lg" pressed={panel === "look"} onClick={(e: React.MouseEvent<HTMLButtonElement>) => toggle("look", e.currentTarget)} />
      {current && <Export client={client} id={id} revision={revision} saving={saving} />}
    </header>
    <div className="contents lg:flex lg:flex-1 lg:gap-stack">
      <div className="contents min-w-0 lg:flex lg:flex-1 lg:flex-col">
        <Stage project={project} preview={preview} generation={view.generation} playhead={playhead} selection={selection}
          refresh={refresh} jump={jump} onTime={ms => { if (selection.length) setTime(ms); }}
          select={choose} move={historical || running ? undefined : edit => apply(async () => edit)}
          score={current && <div aria-live="polite" className="text-xs text-muted-foreground">
            {score ? <Button ref={measurementButton} size="lg" variant="quiet" icon={ChevronDown} pressed={panel === "score"}
              aria-label={scoreText(score)} className="flex-row-reverse gap-1 px-2 text-xs"
              onClick={() => setPanel(panel === "score" ? undefined : "score")}>
              <span>{verdict}<span className="hidden font-normal @xl:inline"> · {scoreCounts(score)}</span></span>
            </Button> : verdict}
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
            <Seats progress={loop} models={models} running={running} />
            {running && <p className="mb-stack text-xs text-muted-foreground">Editing is paused</p>}
            {!running && !phase && loop.version && <p className="mb-stack text-sm text-muted-foreground">Version {loop.version.revision} stored</p>}
          </>}
          {(error || failure || modelError) && <p role="alert" className="mb-float text-sm leading-relaxed text-destructive">{error || failure || modelError}
            {error && <Button size="lg" variant="quiet" onClick={() => load()}>Reload</Button>}</p>}
          {retryMissing && retry && <Field as="textarea" label="The original parts are gone. Select new parts to reuse this instruction." readOnly value={retry.instruction} />}
          {retry && !retryMissing && !sameRetry && <Button size="lg" variant="secondary" disabled={blocked || looking || !maker}
            onClick={() => { choose(retry.selection ?? []); void run(retry.instruction, retry.selection ?? []); }}>Retry</Button>}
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
          {panel === "report" && spec && <Report key={revision} spec={spec} version={current} unmeasured={project.unmeasured} />}
          {panel === "look" && <div className="grid gap-stack">
            <p className="text-sm text-muted-foreground">The maker takes the look from these and the motion from the video. They count from the next run.</p>
            <Looks pictures={project.looks} disabled={looking || busy} add={files => void changeLooks(files.map(file => () => client.addLook(id, file)))}
              remove={look => void changeLooks([() => client.removeLook(id, look)])} />
            {lookError && <p role="alert" className="text-sm text-destructive">{lookError}</p>}
          </div>}
          {panel === "parts" && preview && <Parts preview={preview} selection={selection} select={choose} />}
          {panel === "brand" && spec && <Brand spec={spec} {...form} />}
          {panel === "lineup" && <fieldset disabled={busy}><Lineup fixRounds={fixRounds} setRounds={setRounds} maker={maker} auditor={auditor} models={models ?? []} change={(role, next) => {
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
        if (instruction || !revision) void run(instruction || "Recreate the motion in this video.", selection);
      }}>
        <Surface variant="pill" className="w-full! gap-1 px-1">
          {preview && <Button icon={ListTree} variant="quiet" size="lg" className="min-w-11 px-3 text-sm" pressed={panel === "parts"}
            onClick={() => setPanel(panel === "parts" ? undefined : "parts")}><span className="max-md:sr-only">Parts · {preview.names.size}</span></Button>}
          {spec && <Button icon={Palette} size="lg" variant="quiet" className="min-w-11 px-3 text-sm" pressed={panel === "brand"}
            onClick={() => setPanel(panel === "brand" ? undefined : "brand")}><span className="max-w-32 truncate max-md:sr-only">{spec.brand ? `Brand · ${spec.brand.name}` : "Brand"}</span></Button>}
          <input ref={ask} className="h-11 min-w-0 flex-1 truncate bg-transparent px-1 text-base outline-none placeholder:text-muted-foreground"
            aria-label={selection.length ? "Change only the selection" : revision ? "Ask for a change" : "What should it recreate?"}
            placeholder={selection.length ? `Change ${name}…` : "Ask for a change…"}
            value={draft} readOnly={running} onChange={e => setDrafts({ ...drafts, [scope]: e.target.value })} />
          <Button icon={SlidersHorizontal} size="lg" variant="quiet" className="min-w-11 px-3 text-sm" pressed={panel === "lineup"}
            onClick={() => setPanel(panel === "lineup" ? undefined : "lineup")}><span className="max-w-48 truncate max-md:sr-only">{maker?.label}{auditor && ` + ${auditor.label}`} · Lineup</span></Button>
          {running ? <Button size="lg" icon={Square} busy={phase === "Stopping"} onClick={stop}>Stop</Button> :
            <Button size="lg" type="submit" icon={ArrowUp} className="min-w-11 px-3 text-sm" disabled={busy || looking || !maker || (!draft.trim() && !sameRetry && !!revision)}>
              <span className="max-sm:sr-only">{sameRetry ? "Retry" : revision ? "Ask" : "Make component"}</span>
            </Button>}
        </Surface>
      </form>}
    </div>
  </div>;
}
