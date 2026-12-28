"use client";
import { LOCAL, setFrameMake } from "@stash/doc";
import { appPath } from "@stash/schema";
import { useEffect, useState, type ReactNode } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { Notes, PanelShell } from "../brand/ui";
import { makeActionsApi } from "../make-actions-api";
import type { MakerPanelProps } from "../types";

export function MakePanelShell({ props, testId, title, prefix, fallback, starting, children }: { props: MakerPanelProps; testId: string; title: string; prefix: string; fallback: string; starting: string; children: (makeId: string) => ReactNode }) {
  const [collapsed, setCollapsed] = useState(false), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (props.frame.makeId) return;
    let live = true;
    makeActionsApi.ensure(props.canvasId, props.frame).then((make) => live && setFrameMake(props.doc, props.frame.id, make.id, LOCAL)).catch((e: unknown) => live && setError(e instanceof Error ? e.message : fallback));
    return () => { live = false; };
  }, [props.canvasId, props.doc, props.frame, fallback]);
  return (
    <PanelShell testId={testId} title={title} subtitle={props.frame.name || undefined} collapsed={collapsed} onCollapsedChange={setCollapsed}>
      {props.frame.makeId ? children(props.frame.makeId) : <Notes testId={error ? `${prefix}-error` : `${prefix}-starting`} notes={[error ?? starting]} tone={error ? "error" : "muted"} />}
    </PanelShell>
  );
}

export const ExportStatus = ({ status, testId, linkTestId }: { status: { text: string; url?: string; error?: boolean } | null; testId: string; linkTestId: string }) => (
  <div aria-live="polite" data-testid={testId} className={cn("w-full text-xs empty:sr-only", status?.error ? "text-destructive" : "text-muted-foreground")}>
    {status?.text}{status?.url && <>{" · "}<ScopedAnchor href={status.url} target="_blank" rel="noreferrer" data-testid={linkTestId} className="inline-flex items-center text-white underline underline-offset-2 max-sm:min-h-11 max-sm:px-2 pointer-coarse:min-h-11 pointer-coarse:px-2">Open</ScopedAnchor></>}
  </div>
);

export async function postMakeExport(makeId: string, subpath: string, label: string, body?: unknown) {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}/${subpath}`), { method: "POST", ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const json: unknown = await res.json().catch(() => null), o = (json && typeof json === "object" ? json : {}) as { error?: unknown; url?: unknown; durationS?: unknown };
  if (!res.ok) throw new Error(typeof o.error === "string" ? o.error.slice(0, 300) : `The ${label} did not export (HTTP ${res.status}).`);
  if (typeof o.url !== "string") throw new Error(`The ${label} did not export.`);
  return { url: o.url, durationS: typeof o.durationS === "number" ? o.durationS : undefined };
}
