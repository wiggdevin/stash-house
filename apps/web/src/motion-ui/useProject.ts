import { useCallback, useEffect, useRef, useState } from "react";
import { isStale, problem, type MotionStudioClient, type Project, type Score, type Version } from "./client";
import { buildPreview, type Preview } from "./preview";

interface View { project: Project; revision: number; preview?: Preview; urlsExpireAt?: number; generation: number }
// Media addresses are asked for again this long before they end.
export const RENEW_MS = 2 * 60_000;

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
  const [selection, select] = useState<string[]>([]);
  const sequence = useRef(0);
  const queue = useRef(Promise.resolve(true));
  const load = useCallback(async (known?: Project, revision?: number) => {
    const n = ++sequence.current;
    setLoading(true);
    try {
      const project = known ?? await client.open(id);
      const at = revision ?? project.revision;
      if (n !== sequence.current) return;
      // A fresh project read also brings audit and score changes. Only an explicit
      // media refresh needs a new document for an already displayed revision.
      if (!known && latest.current?.revision === at) {
        const next = { ...latest.current, project };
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
      const next = { project, revision: at, preview, urlsExpireAt: version && Object.keys(version.urls).length ? version.urlsExpireAt : undefined, generation: n };
      latest.current = next;
      setView(next);
      select(ids => ids.every(p => preview?.parents.has(p)) ? ids : []);
      setError("");
      return next;
    } catch (e) {
      if (n === sequence.current) setError(`Couldn’t open this version. ${problem(e)} Try reloading the project.`);
    } finally {
      if (n === sequence.current) setLoading(false);
    }
  }, [client, id]);

  useEffect(() => {
    void load();
    return () => { sequence.current++; latest.current = undefined; };
  }, [load]);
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
  function save(action: (base: number) => Promise<Version>) {
    const previous = queue.current;
    const queued = saving;
    setSaving(true);
    const result = previous.then(async ok => {
      const base = latest.current;
      if (!base || (queued && !ok)) return false;
      setError("");
      const n = sequence.current;
      try {
        const version = await action(base.revision);
        if (n !== sequence.current) return false;
        return !!await load({ ...base.project, revision: version.revision, versions: [...base.project.versions, version] });
      } catch (e) {
        if (n !== sequence.current) return false;
        if (isStale(e)) {
          if (await load()) setError("The project changed. Check the latest version and apply your change again.");
        } else setError(`Couldn’t save. ${problem(e)}`);
        return false;
      }
    });
    queue.current = result;
    return result.finally(() => { if (queue.current === result) setSaving(false); });
  }
  return { view, loading, saving, save, load, error, selection, select, scores, rememberScores, readScores };
}
