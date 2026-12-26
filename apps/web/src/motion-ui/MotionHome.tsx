"use client";

import { ArrowRight, LayoutGrid, Upload } from "lucide-react";
import { appPath } from "@stash/schema";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useScopedPath } from "@/lib/auth/scoped-tags";
import { api } from "@/library/api-client";
import { Button, Field, MediaGrid, Row, SectionHeader, Surface, focusRing } from "@/ui";
import { motionClient, percent, problem, type CreationProgress, type Model, type MotionStudioClient, type ProjectSummary, type VideoSource } from "./client";
import { launchPath, projectPath, projectTitle } from "./launch";
import { defaultMaker, Lineup } from "./Lineup";
import { Looks, LOOKS_MAX } from "./Looks";
import { videoItem, VideoPicker, type VideoItem } from "./VideoPicker";

const isVideo = (f: File) => f.type.startsWith("video/") || (!f.type && /\.(mp4|mov|webm|m4v)$/i.test(f.name));
const isPicture = (f: File) => f.type.startsWith("image/");
const skipped = (files: File[], why: string) => files.length ? `Skipped ${files.slice(0, 3).map(f => f.name).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}. ${why}` : "";
type Picture = { id: string; name: string; url: string; file: File };

/** `item` is a video of the library to start with. `links`: whether the server fetches videos by address. */
export function MotionHome({ client = motionClient, item: start, links = true }: { client?: MotionStudioClient; item?: string; links?: boolean }) {
  const router = useRouter();
  const scoped = useScopedPath();
  const [projects, setProjects] = useState<ProjectSummary[]>();
  const [listError, setListError] = useState("");
  const [models, setModels] = useState<Model[] | null>();
  const [maker, setMaker] = useState<Model>();
  const [auditor, setAuditor] = useState<Model>();
  const [fixRounds, setRounds] = useState(1);
  const [file, setFile] = useState<File>();
  const [item, setItem] = useState<VideoItem>();
  const [link, setLink] = useState("");
  const [picking, setPicking] = useState(false);
  const [looks, setLooks] = useState<Picture[]>([]);
  const [request, setRequest] = useState("");
  const [original, setOriginal] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<CreationProgress>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    let current = true;
    client.models().then(rows => {
      if (!current) return;
      setModels(rows);
      setMaker(defaultMaker(rows));
    }, () => { if (current) setModels(null); });
    client.list().then(rows => { if (current) setProjects(rows); }, e => { if (current) setListError(problem(e)); });
    return () => { current = false; active.current?.abort(); };
  }, [client]);

  /** Only a creation that ended without a project leaves something to retry. */
  function say(message: string, retry = false) { setError(message); setFailed(retry); }
  const choice = useRef(0);
  function choose(video?: File) {
    if (!video || active.current) return;
    const valid = isVideo(video);
    say(valid ? "" : "Choose a video file to begin.");
    setFile(valid ? video : undefined);
    if (valid) { choice.current++; setItem(undefined); setLink(""); }
  }
  function chooseItem(next: VideoItem) { choice.current++; setItem(next); setFile(undefined); setLink(""); say(""); setPicking(false); }
  /** Takes the pictures there is room for and says what it left. */
  function addLooks(files: File[]) {
    const pictures = files.filter(isPicture), room = LOOKS_MAX - looks.length;
    setLooks([...looks, ...pictures.slice(0, room).map(file => ({ id: crypto.randomUUID(), name: file.name, url: URL.createObjectURL(file), file }))]);
    return [skipped(files.filter(file => !pictures.includes(file)), "Choose a picture."), skipped(pictures.slice(room), `Use at most ${LOOKS_MAX} pictures for the look.`)].filter(Boolean).join(" ");
  }
  const kept = useRef(looks);
  kept.current = looks;
  useEffect(() => () => kept.current.forEach(l => URL.revokeObjectURL(l.url)), []);
  useEffect(() => {
    if (!start) return;
    const lookup = ++choice.current;
    api.item(start).then(found => {
      if (lookup !== choice.current) return;
      const media = found.kind === "video" || found.kind === "motion" ? found.payload.media : null;
      if (media) chooseItem(videoItem({ id: found.id, title: found.title, playable: media }));
      else say("This item has no video. Choose another one.");
    }, e => { if (lookup === choice.current) say(`Couldn’t open this item. ${problem(e)} Choose a video instead.`); });
    return () => { choice.current++; };
  }, [start]);
  const source: VideoSource | undefined = link.trim() ? { url: link.trim() } : item ? { item: item.id } : file && { file };

  function take(files: File[]) {
    if (active.current || !files.length) return;
    const video = files.find(isVideo), pictures = files.filter(isPicture), left = files.filter(f => f !== video && !isPicture(f));
    if (video) choose(video);
    const looksLeft = addLooks(pictures);
    say(video || pictures.length ? [skipped(left, "Drop one video and pictures for its look."), looksLeft].filter(Boolean).join(" ") : "Choose a video file to begin.");
  }
  const dropped = useRef(take);
  dropped.current = take;
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!file || !URL.createObjectURL) return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  useEffect(() => {
    const over = (e: DragEvent) => { e.preventDefault(); setDragging(true); };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setDragging(false); };
    const drop = (e: DragEvent) => {
      e.preventDefault(); setDragging(false);
      dropped.current([...e.dataTransfer?.files ?? []]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, []);

  async function create() {
    if (!source || (original && !request.trim()) || (models && !maker) || active.current) return;
    const job = new AbortController();
    active.current = job;
    say("");
    setProgress({ phase: "file" in source ? "upload" : "fetch", ratio: null });
    try {
      const project = await client.create({ source, request: request.trim(), ...(original && { mode: "original" as const }), looks: looks.map(l => l.file) }, p => {
        if (!job.signal.aborted) setProgress(p);
      }, job.signal);
      if (job.signal.aborted) return;
      // The project is there: nothing is left to stop, and nothing to make twice.
      setOpening(true);
      router.push(launchPath(project.id, { maker, auditor, fixRounds }));
    } catch (e) {
      if (!job.signal.aborted) {
        say(`Couldn’t start the project. ${problem(e)} Try again or choose another video.`, true);
        active.current = null;
        setProgress(undefined);
      }
    }
  }

  const shown = link.trim() ? undefined : item ? { name: item.title, url: item.url && scoped(item.url) } : file && { name: file.name, url };
  return <div className="mx-auto grid max-w-5xl grid-cols-1 gap-8 px-1 pt-block [&_:is(button,input,select,a)]:scroll-mb-28">
    <form className="grid min-w-0 gap-panel" onSubmit={e => { e.preventDefault(); void create(); }}>
      <header className="space-y-1">
        <h1 className="text-3xl font-medium tracking-tight">Motion studio</h1>
        <p className="text-sm2 text-muted-foreground">Turn a reference video into an editable component.</p>
      </header>
      <Surface className="grid gap-panel md:grid-cols-2">
        <label className={`relative flex min-h-44 min-w-0 cursor-pointer flex-col items-center justify-center gap-stack rounded-row border border-dashed p-stack text-center focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-foreground ${dragging ? "border-foreground bg-raised" : "border-white/20 hover:bg-raised"}`}>
          <input type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v" aria-label="Reference video" disabled={!!progress}
            className={`absolute inset-0 size-full cursor-pointer opacity-0 ${focusRing}`}
            onChange={e => { choose(e.target.files?.[0]); e.target.value = ""; }} />
          {shown?.url ? <video key={shown.url} src={shown.url} muted playsInline preload="auto" className="max-h-36 w-full md:max-h-44 lg:max-h-64 rounded-row object-contain" aria-label="First frame" /> : <Upload aria-hidden />}
          <span className="max-w-full truncate text-lg font-medium">{shown?.name ?? <><span className="pointer-coarse:hidden">Drop a video here</span><span className="hidden pointer-coarse:inline">Choose a video</span></>}</span>
          <span className="text-sm text-muted-foreground">{shown ? "Choose another file" : <><span className="pointer-coarse:hidden">Or choose a file · </span>MP4, MOV or WebM, up to 2 minutes</>}</span>
        </label>
        <div className="grid min-w-0 grid-cols-1 content-center gap-stack">
          <div className="flex flex-wrap items-end gap-2">
            <Button size="lg" variant="secondary" icon={LayoutGrid} disabled={!!progress} onClick={() => setPicking(true)}>From your library</Button>
            {links && <div className="min-w-48 flex-1"><Field type="url" inputMode="url" label="Or a link to a video file" disabled={!!progress}
              value={link} onChange={e => { choice.current++; setLink(e.target.value); say(""); }} className="min-h-11 bg-page" /></div>}
            <Looks pictures={looks} add={files => say(addLooks(files))} disabled={!!progress} remove={id => setLooks(looks.filter(l => {
              if (l.id === id) URL.revokeObjectURL(l.url);
              return l.id !== id;
            }))} />
          </div>
          <div role="group" aria-label="What to make" className="flex flex-wrap gap-2">
            {([[false, "Recreate the video"], [true, "Make something original"]] as const).map(([value, label]) => <Button key={label} size="lg" variant={original === value ? "secondary" : "quiet"} pressed={original === value}
              disabled={!!progress} onClick={() => setOriginal(value)}>{label}</Button>)}
          </div>
          {original && <p className="text-sm text-muted-foreground">The video is a reference for how it moves. No logo, brand or words are copied.</p>}
          <Field label={original ? "What should it make?" : "What should it recreate?"} placeholder={original ? "A launch card for our new app, with a button to try it." : "Keep the headline reveal."} required={original}
            value={request} onChange={e => setRequest(e.target.value)} disabled={!!progress} className="min-h-11 bg-page" />
          {progress ? <div className="flex items-center justify-between gap-float">
            <span role="status" className="mr-auto text-sm2">{opening ? "Opening the project" : <>{progress.phase === "upload" ? "Uploading" : progress.phase === "fetch" ? "Fetching the video" : progress.waiting ? "Waiting for another video" : "Measuring motion"}{percent(progress.ratio)}</>}</span>
            {!opening && <Button size="lg" variant="secondary" onClick={() => {
              active.current?.abort(); active.current = null; setProgress(undefined); say("Stopped. Your video is still here.", true);
            }}>Stop</Button>}
          </div> : <div className="grid grid-cols-2 items-end gap-float lg:grid-cols-[1fr_1fr_auto]">
            {models && <Lineup compact models={models} maker={maker} auditor={auditor} fixRounds={fixRounds} setRounds={setRounds}
              change={(role, id) => {
                const next = models.find(m => m.id === id);
                if (role === "auditor") setAuditor(next);
                else { setMaker(next); if (id === auditor?.id) setAuditor(undefined); }
              }} />}
            <Button type="submit" icon={ArrowRight} className="col-span-full row-start-2 flex-row-reverse px-3 text-sm lg:col-span-1 lg:col-start-3 lg:row-start-1"
              disabled={!source || (original && !request.trim()) || (!!models && !maker)} size="lg">{failed && source ? "Retry" : "Make component"}</Button>
          </div>}
          {models && !maker && <p role="status" className="text-sm text-muted-foreground">No maker is available. Connect a maker to start.</p>}
          {models === null && <p role="status" className="text-sm text-muted-foreground">Couldn’t load makers. The studio will use the default maker.</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
      </Surface>
    </form>
    {picking && <VideoPicker choose={chooseItem} close={() => setPicking(false)} />}
    <section className="min-w-0 space-y-2">
      <SectionHeader>Projects</SectionHeader>
      {listError && <p className="text-sm text-muted-foreground">Couldn’t load projects. {listError} Reload to try again.</p>}
      {!listError && !projects?.length && <p role="status" className="text-sm text-muted-foreground">{projects ? "Your first project will appear here." : "Loading projects…"}</p>}
      <MediaGrid className="max-w-none grid-cols-1 gap-panel sm:grid-cols-2 lg:grid-cols-3">
        {projects?.map(p => <ProjectTile key={p.id} project={p} />)}
      </MediaGrid>
    </section>
  </div>;
}

function ProjectTile({ project }: { project: ProjectSummary }) {
  const [posterFailed, setPosterFailed] = useState(false);
  const { source, request, revision, mode } = project;
  if (!source) return <Surface className="grid grid-cols-1 gap-1 self-start p-stack">
    <span className="truncate font-medium text-foreground">{projectTitle(project)}</span>
    <span className="text-sm text-muted-foreground">This project can’t be read.</span>
  </Surface>;
  return <Row href={projectPath(project.id)} className="grid min-w-0 grid-cols-1 gap-float self-start overflow-hidden rounded-card bg-surface p-0 pb-stack">
    {source.poster && !posterFailed
      ? <img alt="" loading="lazy" src={appPath(source.poster)} onError={() => setPosterFailed(true)} className="aspect-video w-full object-contain" />
      : <video aria-hidden muted playsInline preload="metadata" src={appPath(source.url.split("#")[0]!) + "#t=0.001"} className="aspect-video w-full object-contain" />}
    <span className="grid grid-cols-1 gap-1 px-stack">
      <span className="flex items-baseline gap-float">
        <span className="truncate font-medium text-foreground">{projectTitle(project)}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{mode === "original" && "Original · "}{revision ? `Version ${revision}` : "Draft"}</span>
      </span>
      {request && <span className="truncate text-sm text-muted-foreground">{request}</span>}
    </span>
  </Row>;
}
