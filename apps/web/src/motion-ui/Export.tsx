import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { validateMotionSpec } from "@stash/maker/motion-studio";
import type { MotionStudioSpec } from "@stash/schema";
import { Button, Row, Surface } from "@/ui";
import { percent, problem, type ExportKind, type MotionStudioClient } from "./client";

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

export function Export({ client, id, revision, saving, spec, onImport, importDisabled }: {
  client: MotionStudioClient;
  id: string;
  revision: number;
  saving: boolean;
  spec?: MotionStudioSpec;
  onImport?: (spec: MotionStudioSpec) => Promise<string | null>;
  importDisabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState<number | null>();
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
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
  function downloadJson() {
    if (!spec) return;
    trigger.current?.focus();
    setOpen(false);
    setError("");
    let href: string | undefined;
    let revokeLater = false;
    try {
      const blob = new Blob([JSON.stringify(spec, null, 2)], { type: "application/json" });
      href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `motion-v${revision}.json`;
      link.click();
      revokeLater = true;
    } catch (e) {
      setError(`Export failed. ${problem(e)} Try exporting again.`);
    } finally {
      if (href) {
        if (revokeLater) setTimeout(() => URL.revokeObjectURL(href!), 30000);
        else URL.revokeObjectURL(href);
      }
    }
  }
  async function handleImport(file: File) {
    setError("");
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        setError("Import failed. The file is larger than 2 MB.");
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(await file.text()); }
      catch { setError("Import failed. The file is not valid JSON."); return; }
      const checked = validateMotionSpec(parsed);
      if (!checked.ok) {
        const summary = checked.errors.slice(0, 3).map(err => err.message).join(" ");
        setError(`Import failed. ${summary}${checked.errors.length > 3 ? ` (+${checked.errors.length - 3} more)` : ""}`);
        return;
      }
      if (!onImport) return;
      const msg = await onImport(checked.spec);
      if (msg) setError(msg);
    } catch (e) {
      setError(`Import failed. ${problem(e)}`);
    }
  }
  return <div className="relative" onKeyDown={e => { if (open && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus(); } }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
    <input ref={fileInput} type="file" tabIndex={-1} accept=".json,application/json" aria-label="Import JSON spec" className="sr-only"
      disabled={saving || importDisabled}
      onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void handleImport(file);
      }} />
    <div>
      {progress === undefined ? <Button ref={trigger} size="lg" icon={Download} variant="primary" className="max-sm:size-11 max-sm:p-0"
        busy={saving} aria-expanded={open} onClick={() => setOpen(!open)}><span className="max-sm:sr-only">{saving ? "Saving before export…" : "Export"}</span></Button>
        : <Button ref={trigger} size="lg" variant="secondary" onClick={() => { active.current?.abort(); active.current = null; setProgress(undefined); }}>Cancel{percent(progress)}</Button>}
      {open && <Surface variant="raised" className="absolute right-0 top-full z-20 mt-2 w-44 p-1">
        {(["react", "html", "mp4"] as const).map(kind => <Row key={kind} disabled={saving} onClick={() => download(kind)}>
          {kind === "react" ? "React" : kind.toUpperCase()}
        </Row>)}
        {spec && <Row disabled={saving} onClick={downloadJson}>Download JSON</Row>}
        {onImport && <Row disabled={saving || importDisabled} onClick={() => { setOpen(false); fileInput.current?.click(); }}>Import JSON</Row>}
      </Surface>}
    </div>
    {error && <p role="alert" className="max-w-sm text-sm text-destructive">{error}</p>}
  </div>;
}
