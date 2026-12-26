import { useCallback, useEffect, useRef, useState } from "react";
import { isStale, problem, type MotionStudioClient, type Project, type Score, type Version } from "./client";
import { buildPreview, type Preview } from "./preview";

interface View { project: Project; revision: number; preview?: Preview; urlsExpireAt?: number; generation: number }
// Media addresses are asked for again this long before they end.
export const RENEW_MS = 2 * 60_000;
// Edits that a page left behind, by project.
const leftover = new Map<string, Promise<boolean>>();

export function useProject(client: MotionStudioClient, id: string) {
  const [view, setView] = useState<View>();
  const latest = useRef<View | undefined>(undefined);
  // An event can arrive before the preview, or while an older snapshot is in flight.
  // A null snapshot must never erase a completed measurement.
  const [scores, setScores] = useState<Record<number, NonNullable<Score>>>({});
  const rememberScores = useCallback((rows: Pick<Version, "revision" | "score">[]) => {
    const measured = rows.filter(v => v.score);
    if (measured.length) setScores(old => ({ ...old, ...Object.fromEntries(measured.map(v => [v.revision, v.score!])) }));
  }, []);
  const readScores = useCallback(async () => {
    try { rememberScores((await client.open(id)).versions); }
    catch { /* Optional refresh. The normal project load reports connection errors. */ }
  }, [client, id, rememberScores]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Why nobody knows what became of a run. Only a fresh project says more.
  const [unsure, setUnsure] = useState("");
  const [selection, select] = useState<string[]>([]);
  const sequence = useRef(0);
  const opening = useRef(false);
  const failed = useRef(false);
  const queue = useRef<Promise<boolean> | null>(null);
  const load = useCallback(async (known?: Project, revision?: number) => {
    const n = ++sequence.current;
    opening.current = true;
    const oldLooks = latest.current?.project.looks;
    setLoading(true);
    try {
      const snapshot = known ?? await client.open(id);
      const projectNow = () => latest.current && latest.current.project.looks !== oldLooks
        ? { ...snapshot, looks: latest.current.project.looks } : snapshot;
      const at = revision ?? snapshot.revision;
      if (n !== sequence.current) return;
      if (!known) setUnsure("");
      // A fresh project read also brings audit and score changes. Only an explicit
      // media refresh needs a new document for an already displayed revision.
      if (!known && !failed.current && latest.current?.revision === at && (!at || latest.current.preview)) {
        const next = { ...latest.current, project: projectNow() };
        latest.current = next;
        setView(next);
        setError("");
        return next;
      }
      const version = at ? await client.version(id, at) : undefined;
      if (n !== sequence.current) return;
      const preview = version && buildPreview(version);
      // Parts, findings and selection share this map. Keep supplied labels and split words intact.
      if (preview) for (const [id, name] of preview.names) {
        if (name === id && /[-_]/.test(id)) preview.names.set(id, id.charAt(0).toUpperCase() + id.slice(1).replace(/[-_]+/g, " "));
      }
      const next = { project: projectNow(), revision: at, preview, urlsExpireAt: version && Object.keys(version.urls).length ? version.urlsExpireAt : undefined, generation: n };
      latest.current = next;
      failed.current = false;
      setView(next);
      select(ids => ids.every(p => preview?.parents.has(p)) ? ids : []);
      setError("");
      return next;
    } catch (e) {
      if (n !== sequence.current) return;
      if (known) failed.current = true; // This revision may be on screen with a dead frame, so Reload builds it again.
      setError(`Couldn’t open this version. ${problem(e)} Try reloading the project.`);
    } finally {
      if (n === sequence.current) { opening.current = false; setLoading(false); }
    }
  }, [client, id]);

  const refresh = useCallback(async (generation: number) => {
    const current = latest.current;
    if (!current || current.generation !== generation || opening.current) return;
    return (await load(current.project, current.revision))?.generation;
  }, [load]);
  function updateLooks(looks: Project["looks"]) {
    const current = latest.current;
    if (!current) return;
    latest.current = { ...current, project: { ...current.project, looks } };
    setView(latest.current);
  }

  useEffect(() => {
    let current = true;
    void load();
    // Edits that are still queued finish after the page is left, each on the version before it.
    void leftover.get(id)?.then(() => { if (current) void load(); });
    return () => { current = false; if (!queue.current) sequence.current++; };
  }, [load, id]);
  useEffect(() => {
    const clear = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]"))) return;
      select([]);
    };
    window.addEventListener("keydown", clear);
    return () => window.removeEventListener("keydown", clear);
  }, []);

  // A drag may finish while the previous edit is saving. Resolve its base
  // only when the queue reaches it. Never replay across a failed write.
  function save(action: (base: number, preview?: Preview) => Promise<Version | undefined>) {
    const previous = queue.current ?? Promise.resolve(true);
    setSaving(true);
    const result = previous.then(async ok => {
      const base = latest.current;
      if (!base || !ok) return false;
      setError("");
      try {
        const version = await action(base.project.revision, base.preview);
        if (!version) return true;
        const current = latest.current;
        if (!current || current.project.revision >= version.revision) return true;
        // The write is final. Keep the last frame while the new document opens.
        const project = { ...current.project, revision: version.revision, versions: [...current.project.versions, version] };
        const saved = { ...current, project, revision: version.revision, urlsExpireAt: undefined };
        latest.current = saved;
        setView(saved);
        if (!await load(project) && latest.current?.generation === saved.generation && !opening.current) {
          latest.current = { ...latest.current, preview: undefined };
          setView(latest.current);
          select([]);
        }
        return true;
      } catch (e) {
        if (isStale(e)) {
          if (await load()) setError("The project changed. Check the latest version and apply your change again.");
        } else setError(`Couldn’t save. ${problem(e)}`);
        return false;
      }
    });
    queue.current = result;
    leftover.set(id, result);
    return result.finally(() => {
      if (leftover.get(id) === result) leftover.delete(id);
      if (queue.current !== result) return;
      queue.current = null;
      setSaving(false);
    });
  }
  return { view, loading, saving, save, load, refresh, updateLooks, error, unsure, setUnsure, selection, select, scores, rememberScores, readScores };
}
