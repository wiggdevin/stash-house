import { applyMotionEdit, applyMotionUndo, exportMotionHtml, exportMotionReact, motionAssets, validateMotionSpec, type MotionAssetFile } from "@stash/maker/motion-studio";
import { MotionStudioEditSchema, type MotionStudioSpec, type MotionStudioUndo } from "@stash/schema";
import type { Model, MotionStudioClient, Project, RunEvent, Version } from "@/motion-ui/client";
import { card } from "../../../../packages/maker/test/fixtures/motion-studio";

function validate(input: MotionStudioSpec) {
  const result = validateMotionSpec(input);
  if (!result.ok) throw new Error(result.errors.map(e => e.message).join(" "));
  return result.spec;
}

interface Snapshot { spec: MotionStudioSpec; undo?: MotionStudioUndo }
interface Entry { project: Project; history: Map<number, Snapshot>; stack: MotionStudioUndo[] }

export function memoryClient(input = card()): MotionStudioClient {
  const initial = validate(input);
  const projects = new Map<string, Entry>();
  const uploads = new Map<string, { url: string; file: File }>();
  const models: Model[] = ["Claude", "Codex", "Antigravity", "DeepSeek"].map(label => ({
    id: label.toLowerCase(), label, provider: label, roles: label === "DeepSeek" ? ["maker"] : ["maker", "auditor"],
    available: true, reason: null,
  }));
  function entry(id: string, base?: number) {
    const e = projects.get(id);
    if (!e) throw new Error("Unknown project");
    if (base !== undefined && base !== e.project.revision) throw Object.assign(new Error("The project moved on"), { code: "stale" });
    return e;
  }
  function snapshot(e: Entry, revision = e.project.revision) {
    const version = e.history.get(revision);
    if (!version) throw new Error("Unknown version");
    return version;
  }
  function store(e: Entry, input: MotionStudioSpec, maker: string, undo?: MotionStudioUndo, warnings?: string[], undoing = false) {
    const spec = validate(input);
    const revision = e.project.revision + 1;
    const before = e.history.get(revision - 1);
    const inverse = undo ?? (before && { changes: [{ path: [], was: spec, value: before.spec }] });
    if (!undoing && inverse) e.stack.push(inverse);
    const v: Version = { revision, maker, canUndo: !!e.stack.length, score: null, warnings: warnings ?? [], check: null, audit: null, originalFootage: 0 };
    e.history.set(revision, { spec, undo: inverse });
    e.project = { ...e.project, revision, versions: [...e.project.versions, v] };
    return v;
  }
  type Live = { events: RunEvent[]; listeners: Set<(e: RunEvent) => void>; done: Promise<void> };
  const running = new Map<string, Live>(), runs = new Map<string, Live>();
  function listen(job: Live, on: (event: RunEvent) => void, signal: AbortSignal) {
    signal.throwIfAborted();
    job.events.forEach(on);
    job.listeners.add(on);
    return new Promise<void>((resolve, reject) => {
      const leave = () => { job.listeners.delete(on); resolve(); };
      signal.addEventListener("abort", leave, { once: true });
      job.done.then(leave, reject).finally(() => signal.removeEventListener("abort", leave));
    });
  }
  return {
    async list() { return [...projects.values()].map(({ project: { id, title, revision, request, mode, source } }) => ({ id, title, revision, request, mode, source })); },
    async create({ source, request, mode = "recreate", looks = [] }, on, signal) {
      signal.throwIfAborted();
      on({ phase: "upload", ratio: 1 });
      const id = String(projects.size + 1);
      const { width, height, durationMs } = initial;
      const file = "file" in source ? source.file : new File([], "item" in source ? source.item : source.url);
      const url = URL.createObjectURL?.(file) ?? `blob:reference-${id}`;
      const project: Project = { run: null, last: null, id, title: file.name, request, mode, revision: 0, versions: [], unmeasured: [],
        looks: looks.map((l, i) => ({ id: `look${i}`, name: l.name, url: `blob:look-${i}` })),
        shots: [{ startMs: 0, endMs: durationMs, label: "Shot 1" }], source: { width, height, durationMs, fps: 25, url, name: file.name, poster: null } };
      on({ phase: "measure", ratio: 1 });
      signal.throwIfAborted();
      projects.set(id, { project, history: new Map(), stack: [] });
      return project;
    },
    async open(id) { return entry(id).project; },
    async version(id, revision) {
      const { spec } = snapshot(entry(id), revision);
      const urls: Record<string, string> = {};
      for (const { key, media } of motionAssets(spec)) {
        if (media.root === "store" && uploads.has(media.path)) urls[key] = uploads.get(media.path)!.url;
      }
      return { spec, urls };
    },
    async addLook(id, file) {
      const e = entry(id);
      e.project = { ...e.project, looks: [...e.project.looks, { id: `look${e.project.looks.length}`, name: file.name, url: "blob:look" }] };
      return e.project.looks;
    },
    async removeLook(id, look) {
      const e = entry(id);
      e.project = { ...e.project, looks: e.project.looks.filter(l => l.id !== look) };
      return e.project.looks;
    },
    async models() { return models; },
    async run(id, input, on, signal, started) {
      const e = entry(id, input.baseRevision);
      const maker = models.find(m => m.id === input.lineup[0]?.model);
      if (!maker || input.lineup.some(s => s.role === "auditor" && s.model === "deepseek")) throw new Error("Invalid lineup");
      if (running.has(id)) throw new Error("Already running");
      const job: Live = { events: [], listeners: new Set(), done: Promise.resolve() };
      running.set(id, job);
      const loop = `loop${e.project.revision + 1}`;
      e.project = { ...e.project, run: { id: loop, input, startedAt: Date.now() }, last: { lineup: input.lineup, fixRounds: input.fixRounds } };
      runs.set(loop, job);
      started?.(loop);
      const emit = (event: RunEvent) => { job.events.push(event); job.listeners.forEach(fn => fn(event)); };
      job.done = (async () => {
        emit({ type: "phase", phase: "Building" });
        emit({ type: "seat", role: "maker", model: maker.id, status: "Working" });
        await Promise.resolve();
        if (running.get(id) !== job) return;
        const base = input.baseRevision ? snapshot(e).spec : initial;
        // A deterministic, scoped stand-in for a maker. No model calls.
        const result = input.selection ? applyMotionEdit(base, { op: "offset", parts: input.selection, by: { x: 1, y: 0 } }) : null;
        if (result && !result.ok) throw new Error(result.error);
        const v = store(entry(id, input.baseRevision), result?.spec ?? base, maker.label, result?.undo);
        emit({ type: "version", revision: v.revision, score: v.score });
        emit({ type: "seat", role: "maker", model: maker.id, status: "Done" });
        emit({ type: "done", check: null });
      })().finally(() => {
        if (running.get(id) === job) {
          running.delete(id);
          e.project = { ...e.project, run: null };
        }
      });
      return listen(job, on, signal);
    },
    async follow(id, run, on, signal) {
      const job = runs.get(run);
      if (job) await listen(job, on, signal);
      else on({ type: "error", code: "missing", message: "This project has no such run." });
    },
    async stop(id) { running.delete(id); const e = entry(id); e.project = { ...e.project, run: null }; return "stopped"; },
    async edit(id, { baseRevision, edit }) {
      const e = entry(id, baseRevision);
      const result = applyMotionEdit(snapshot(e).spec, MotionStudioEditSchema.parse(edit));
      if (!result.ok) throw new Error(result.error);
      return store(e, result.spec, "You", result.undo, result.warnings.map(w => w.message));
    },
    async restore(id, revision, baseRevision) {
      const e = entry(id, baseRevision);
      return store(e, snapshot(e, revision).spec, "You");
    },
    async undo(id, baseRevision) {
      const e = entry(id, baseRevision);
      const { spec } = snapshot(e), undo = e.stack.at(-1);
      if (!undo) throw new Error("Nothing to undo");
      const result = applyMotionUndo(spec, undo);
      if (!result.ok) throw new Error(result.error);
      e.stack.pop();
      return store(e, result.spec, "You", undefined, undefined, true);
    },
    async uploadMedia(id, file) {
      entry(id);
      const path = `uploads/${uploads.size}-${file.name}`, url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      uploads.set(path, { file, url });
      return { media: { root: "store", path }, url };
    },
    async exportFile(id, revision, kind, on, signal) {
      if (kind === "mp4") throw new Error("MP4 requires the server renderer.");
      signal.throwIfAborted();
      on(0);
      const { spec } = snapshot(entry(id), revision);
      const files: Record<string, MotionAssetFile> = {};
      for (const { key, media } of motionAssets(spec)) {
        const upload = media.root === "store" && uploads.get(media.path);
        if (upload) files[key] = { bytes: new Uint8Array(await upload.file.arrayBuffer()), mime: upload.file.type };
      }
      const result = (kind === "react" ? exportMotionReact : exportMotionHtml)(spec, files, { inlineBytes: Infinity });
      on(1);
      return new Blob([String(result.files[0]!.content)], { type: kind === "html" ? "text/html" : "text/plain" });
    },
  };
}
