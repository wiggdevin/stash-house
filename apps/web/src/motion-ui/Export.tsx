import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { Button, Row, Surface } from "@/ui";
import { percent, problem, type ExportKind, type MotionStudioClient } from "./client";

export function Export({ client, id, revision, saving }: { client: MotionStudioClient; id: string; revision: number; saving: boolean }) {
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState<number | null>();
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  // A failure belongs to the version it was for.
  useEffect(() => setError(""), [revision]);
  async function download(kind: ExportKind) {
    trigger.current?.focus();
    setOpen(false);
    if (active.current) return;
    const job = new AbortController();
    active.current = job;
    setProgress(null);
    setError("");
    try {
      const blob = await client.exportFile(id, revision, kind, ratio => {
        if (!job.signal.aborted) setProgress(ratio);
      }, job.signal);
      if (job.signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      const ext = blob.type.includes("zip") ? "zip" : kind === "react" ? "tsx" : kind;
      link.download = `motion-v${revision}.${ext}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (e) {
      if (!job.signal.aborted) setError(`Export failed. ${problem(e)} Try exporting again.`);
    } finally {
      if (!job.signal.aborted) { active.current = null; setProgress(undefined); }
    }
  }
  return <div className="relative" onKeyDown={e => { if (open && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus(); } }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
    <div>
      {progress === undefined ? <Button ref={trigger} size="lg" icon={Download} variant="primary" className="max-sm:size-11 max-sm:p-0"
        busy={saving} aria-expanded={open} onClick={() => setOpen(!open)}><span className="max-sm:sr-only">{saving ? "Saving before export…" : "Export"}</span></Button>
        : <Button ref={trigger} size="lg" variant="secondary" onClick={() => { active.current?.abort(); active.current = null; setProgress(undefined); }}>Cancel{percent(progress)}</Button>}
      {open && <Surface variant="raised" className="absolute right-0 top-full z-20 mt-2 w-44 p-1">
        {(["react", "html", "mp4"] as const).map(kind => <Row key={kind} disabled={saving} onClick={() => download(kind)}>
          {kind === "react" ? "React" : kind.toUpperCase()}
        </Row>)}
      </Surface>}
    </div>
    {error && <p role="alert" className="max-w-sm text-sm text-destructive">{error}</p>}
  </div>;
}
