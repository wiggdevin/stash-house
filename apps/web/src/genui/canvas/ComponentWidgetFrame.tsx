"use client";
import { appPath, ComponentArtifactSchema, mediaUrl, type ComponentArtifact, type MediaRef, type StashItem } from "@stash/schema";
import { Check, Code2, Copy, Film, RefreshCw, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { cn } from "@/lib/cn";
import { Button, Field, IconButton, Swatch, Tooltip } from "@/ui";
import { fetchLibraryItem } from "../lib/panel-ui";
import {
  buildSandboxSrcDoc,
  extractPropFields,
  formatExportSource,
  isSafePropKey,
  SANDBOX_CSP,
  sanitizePropsRecord,
  type PropFieldDescriptor,
} from "./widget-sandbox";

export { buildSandboxSrcDoc, SANDBOX_CSP } from "./widget-sandbox";

export interface ComponentWidgetFrameProps {
  artifactId?: string;
  artifact?: ComponentArtifact;
  title?: string;
  initialProps?: Record<string, unknown>;
  onPropsChange?: (next: Record<string, unknown>) => void;
  onEvent?: (event: string, payload?: unknown) => void;
  readOnly?: boolean;
  height?: number | string;
  className?: string;
}

const COLOR_SWATCHES = ["#f4f4f5", "#6366f1", "#10b981", "#f59e0b", "#ef4444", "#0ea5e9"] as const;
function normalizeHexColor(val: unknown): string {
  if (typeof val !== "string") return "#6366f1";
  const s = val.trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return "#6366f1";
}

function sourceMediaOf(item: StashItem): { kind: "video" | "image"; media: MediaRef; poster?: MediaRef | null; durationS?: number | null } | null {
  if (item.kind === "video") {
    return { kind: "video", media: item.payload.media, poster: item.payload.poster, durationS: item.payload.durationS };
  }
  if (item.kind === "motion" && item.payload.media) {
    return { kind: "video", media: item.payload.media, poster: item.payload.poster, durationS: item.payload.durationS };
  }
  if (item.kind === "image" || item.kind === "gif") {
    return { kind: "image", media: item.payload.media };
  }
  if (item.cover?.media) {
    return { kind: "image", media: item.cover.media };
  }
  return null;
}

function summarizeInteractionModel(model: Record<string, unknown> | null | undefined): Array<{ label: string; value: string }> {
  if (!model || typeof model !== "object") return [];
  const rows: Array<{ label: string; value: string }> = [];
  for (const [k, v] of Object.entries(model)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      const preview = v.slice(0, 4).map((x) => (typeof x === "string" || typeof x === "number" ? String(x) : (x && typeof x === "object" && "name" in x ? String((x as { name: unknown }).name) : ""))).filter(Boolean);
      rows.push({ label: k, value: preview.length ? `${v.length} (${preview.join(", ")})` : `${v.length} items` });
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      rows.push({ label: k, value: String(v) });
    }
    if (rows.length >= 6) break;
  }
  return rows;
}

function PropControl({
  field,
  value,
  disabled,
  onChange,
}: {
  field: PropFieldDescriptor;
  value: unknown;
  disabled: boolean;
  onChange: (next: unknown) => void;
}) {
  const { label } = field;
  const withHint = (control: ReactElement) => field.description ? <Tooltip label={field.description}>{control}</Tooltip> : control;

  if (field.kind === "boolean") {
    return (
      <label className="flex min-h-row items-center justify-between gap-stack text-sm text-foreground">
        <span className="truncate">{label}</span>
        {withHint(
          <input type="checkbox" disabled={disabled} checked={Boolean(value)}
            onChange={(e) => onChange(e.target.checked)}
            className="size-5 shrink-0 cursor-pointer accent-white disabled:cursor-not-allowed" />,
        )}
      </label>
    );
  }

  if (field.kind === "number") {
    const num = typeof value === "number" && Number.isFinite(value) ? value : Number(field.defaultValue) || 0;
    const min = field.min ?? (num < 0 ? Math.floor(num * 2) : 0);
    const max = field.max ?? Math.max(100, Math.ceil(Math.abs(num) * 2) || 100);
    const step = field.step ?? (Number.isInteger(num) && Number.isInteger(min) && Number.isInteger(max) ? 1 : 0.1);
    const commit = (text: string) => {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) onChange(parsed);
    };
    return (
      <div className="grid min-w-0 gap-2">
        {withHint(
          <Field label={label} type="number" disabled={disabled} min={field.min} max={field.max} step={step} value={num}
            onChange={(e) => commit(e.target.value)} className="w-full tabular-nums" />,
        )}
        <input type="range" disabled={disabled} min={min} max={max} step={step} value={Math.min(max, Math.max(min, num))}
          aria-label={`${label} slider`} onChange={(e) => commit(e.target.value)}
          className="w-full cursor-pointer accent-white disabled:cursor-not-allowed max-sm:min-h-11 pointer-coarse:min-h-11" />
      </div>
    );
  }

  if (field.kind === "color") {
    const strVal = typeof value === "string" ? value : String(field.defaultValue ?? "#6366f1");
    return (
      <div className="grid min-w-0 gap-2">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
          {withHint(
            <Field label={label} type="text" disabled={disabled} value={strVal}
              onChange={(e) => onChange(e.target.value)} className="w-full font-mono" />,
          )}
          <input type="color" disabled={disabled} value={normalizeHexColor(strVal)} aria-label={`${label} color picker`}
            onChange={(e) => onChange(e.target.value)}
            className="size-control cursor-pointer rounded-row border border-white/10 bg-field p-1 max-sm:size-11 pointer-coarse:size-11" />
        </div>
        <div className="flex flex-wrap gap-1">
          {COLOR_SWATCHES.map((hex) => (
            <Tooltip key={hex} label={hex}>
              <Button size="sm" variant="quiet" disabled={disabled} aria-label={`Set ${label} to ${hex}`}
                pressed={strVal.toLowerCase() === hex} onClick={() => onChange(hex)} className="px-1">
                <Swatch color={hex} />
              </Button>
            </Tooltip>
          ))}
        </div>
      </div>
    );
  }

  if (field.kind === "enum" && field.options?.length) {
    return withHint(
      <Field as="select" label={label} disabled={disabled} className="w-full truncate"
        value={value !== undefined && value !== null ? String(value) : field.options[0]!}
        onChange={(e) => onChange(e.target.value)}>
        {field.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
      </Field>,
    );
  }

  if (field.kind === "json") {
    const serialized = typeof value === "string" ? value : JSON.stringify(value ?? field.defaultValue ?? {});
    return withHint(
      <Field key={serialized} label={label} type="text" disabled={disabled} defaultValue={serialized} className="w-full font-mono"
        onBlur={(e) => {
          try { onChange(JSON.parse(e.target.value)); } catch { /* keep last valid JSON */ }
        }} />,
    );
  }

  return withHint(
    <Field label={label} type="text" disabled={disabled} className="w-full"
      value={value !== undefined && value !== null ? String(value) : ""} onChange={(e) => onChange(e.target.value)} />,
  );
}

const MESSAGE = "flex min-h-40 flex-1 flex-col items-center justify-center gap-stack p-4 text-center text-sm text-muted-foreground";
const REFERENCE = "max-h-56 w-full rounded-row bg-page object-contain";

export function ComponentWidgetFrame({
  artifactId,
  artifact: inlineArtifact,
  title,
  initialProps,
  onPropsChange,
  onEvent,
  readOnly = false,
  height,
  className = "",
}: ComponentWidgetFrameProps) {
  const reactId = useId();
  const channelId = useMemo(() => `stash_w_${reactId.replace(/[^A-Za-z0-9_-]/g, "")}`, [reactId]);
  const activeArtifactId = artifactId ?? inlineArtifact?.id;

  const [fetchedArtifact, setFetchedArtifact] = useState<ComponentArtifact | null>(null);
  const [loading, setLoading] = useState<boolean>(() => !inlineArtifact && Boolean(artifactId));
  const [error, setError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const [showProps, setShowProps] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [showCompare, setShowCompare] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const [sourceItem, setSourceItem] = useState<StashItem | null>(null);
  const [sourceLoading, setSourceLoading] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const onPropsChangeRef = useRef(onPropsChange);
  onPropsChangeRef.current = onPropsChange;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const matchedFetched = fetchedArtifact && (!activeArtifactId || fetchedArtifact.id === activeArtifactId) ? fetchedArtifact : null;
  const artifact =
    inlineArtifact && matchedFetched
      ? inlineArtifact.version >= matchedFetched.version
        ? inlineArtifact
        : matchedFetched
      : matchedFetched ?? inlineArtifact ?? null;

  // Fetch component artifact when artifactId is provided (or reloaded via custom event)
  useEffect(() => {
    if (!artifactId) return;
    if (inlineArtifact && reloadSeq === 0) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = await fetch(appPath(`/api/components/${encodeURIComponent(artifactId)}`), { signal: ctrl.signal });
        if (!res.ok) {
          if (!ctrl.signal.aborted) setError(`Failed to load component (${res.status})`);
          return;
        }
        const raw = (await res.json()) as { artifact?: unknown };
        const parsed = ComponentArtifactSchema.safeParse(raw?.artifact ?? raw);
        if (!parsed.success) {
          if (!ctrl.signal.aborted) setError("Invalid component artifact response");
          return;
        }
        if (!ctrl.signal.aborted) {
          setFetchedArtifact(parsed.data);
          setRuntimeError(null);
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load component");
        }
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, [artifactId, inlineArtifact, reloadSeq]);

  // Auto-reload when host dispatches "stash:component-updated"
  useEffect(() => {
    if (!activeArtifactId || typeof window === "undefined") return;
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ artifactId?: string }>).detail;
      if (!detail?.artifactId || detail.artifactId === activeArtifactId) {
        setReloadSeq((n) => n + 1);
      }
    };
    window.addEventListener("stash:component-updated", onUpdated);
    return () => window.removeEventListener("stash:component-updated", onUpdated);
  }, [activeArtifactId]);

  // Fetch source reference item lazily when Original MP4 comparison is opened
  useEffect(() => {
    const sourceId = artifact?.sourceItemId;
    setSourceItem(null);
    if (!showCompare || !sourceId) {
      setSourceLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setSourceLoading(true);
    fetchLibraryItem(sourceId, ctrl.signal)
      .then((item) => { if (!ctrl.signal.aborted) setSourceItem(item); })
      .catch(() => { if (!ctrl.signal.aborted) setSourceItem(null); })
      .finally(() => { if (!ctrl.signal.aborted) setSourceLoading(false); });
    return () => ctrl.abort();
  }, [showCompare, artifact?.sourceItemId]);

  // Merge artifact.defaultProps + external initialProps
  const externalMerged = useMemo(
    () => ({ ...sanitizePropsRecord(artifact?.defaultProps), ...sanitizePropsRecord(initialProps) }),
    [artifact?.defaultProps, initialProps],
  );
  const externalKey = useMemo(() => JSON.stringify(externalMerged), [externalMerged]);

  const [propsState, setPropsState] = useState<Record<string, unknown>>(() => externalMerged);
  const [docProps, setDocProps] = useState<Record<string, unknown>>(() => externalMerged);
  const propsStateRef = useRef(propsState);
  propsStateRef.current = propsState;
  const lastExternalKeyRef = useRef(externalKey);

  useEffect(() => {
    if (lastExternalKeyRef.current === externalKey) return;
    lastExternalKeyRef.current = externalKey;
    const currentKey = JSON.stringify(propsStateRef.current);
    if (currentKey !== externalKey) {
      setPropsState(externalMerged);
      setDocProps(externalMerged);
    }
  }, [externalKey, externalMerged]);

  // Listen to postMessage bridge from sandboxed iframe
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data.source !== "stash-widget") return;
      const win = iframeRef.current?.contentWindow;
      if (win && ev.source && ev.source !== win) return;
      if (typeof data.channelId === "string" && data.channelId !== channelId) return;
      if (typeof data.artifactId === "string" && activeArtifactId && data.artifactId !== activeArtifactId) return;

      if (data.type === "setProp" && typeof data.key === "string" && isSafePropKey(data.key)) {
        const key = data.key;
        const value = data.value;
        const next = { ...propsStateRef.current, [key]: value };
        propsStateRef.current = next;
        setPropsState(next);
        onPropsChangeRef.current?.(next);
      } else if (data.type === "setProps" && data.props && typeof data.props === "object") {
        const patch = sanitizePropsRecord(data.props);
        if (!Object.keys(patch).length) return;
        const next = { ...propsStateRef.current, ...patch };
        propsStateRef.current = next;
        setPropsState(next);
        onPropsChangeRef.current?.(next);
      } else if (data.type === "emit" && typeof data.event === "string") {
        onEventRef.current?.(data.event, data.payload);
      } else if (data.type === "error" && typeof data.message === "string") {
        setRuntimeError(data.message);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [activeArtifactId, channelId]);

  const updateHostProp = useCallback((key: string, value: unknown) => {
    if (readOnly || !isSafePropKey(key)) return;
    const next = { ...propsStateRef.current, [key]: value };
    propsStateRef.current = next;
    setPropsState(next);
    try {
      iframeRef.current?.contentWindow?.postMessage({ source: "stash-host", channelId, type: "props", props: next }, "*");
    } catch { /* iframe may still be loading */ }
    onPropsChangeRef.current?.(next);
  }, [channelId, readOnly]);

  const resetProps = useCallback(() => {
    if (readOnly) return;
    const defaults = sanitizePropsRecord(artifact?.defaultProps);
    propsStateRef.current = defaults;
    setPropsState(defaults);
    try {
      iframeRef.current?.contentWindow?.postMessage({ source: "stash-host", channelId, type: "props", props: defaults }, "*");
    } catch { /* iframe may still be loading */ }
    onPropsChangeRef.current?.(defaults);
  }, [artifact?.defaultProps, channelId, readOnly]);

  const copySource = useCallback(async () => {
    if (!artifact) return;
    const text = formatExportSource(artifact);
    let next: "copied" | "failed" = "failed";
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        next = "copied";
      }
    } catch { /* reported by the button */ }
    setCopyState(next);
    window.setTimeout(() => setCopyState("idle"), 1800);
  }, [artifact]);

  const srcDoc = useMemo(
    () => (artifact ? buildSandboxSrcDoc(artifact, propsStateRef.current, { channelId }) : ""),
    // Deliberately keyed on artifact/docProps/channelId so live prop edits keep srcDoc stable while refreshes preserve current propsState.
    [artifact, docProps, channelId],
  );

  const propFields = useMemo(
    () => (artifact ? extractPropFields(artifact.propsSchema, artifact.defaultProps, propsState) : []),
    [artifact, propsState],
  );

  const displayTitle = title || artifact?.title || "Interactive widget";
  const hasSourceCompare = Boolean(artifact?.sourceItemId);
  const sourceMedia = sourceItem ? sourceMediaOf(sourceItem) : null;
  const interactionSummary = useMemo(() => summarizeInteractionModel(artifact?.interactionModel), [artifact?.interactionModel]);

  // An open editor adds its own height, so the preview keeps its size.
  const expanded = showProps || showSource || showCompare;
  const canReset = !readOnly && Object.keys(artifact?.defaultProps ?? {}).length > 0;

  const renderIframe = () => (
    <iframe
      ref={iframeRef}
      data-testid="widget-iframe"
      data-stash-preview="widget"
      data-stash-channel={channelId}
      sandbox="allow-scripts"
      title={displayTitle}
      srcDoc={srcDoc}
      className="theme-dark block size-full min-h-45 flex-1 border-0 bg-surface"
    />
  );

  return (
    <div
      data-testid="component-widget-frame"
      data-artifact-id={activeArtifactId}
      className={cn("@container flex min-h-0 flex-col overflow-hidden text-foreground", className)}
      style={height === undefined ? undefined : expanded ? { minHeight: height } : { height }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 py-1 pr-1 pl-3">
        <h3 className="min-w-0 truncate text-sm font-medium text-white" title={displayTitle}>{displayTitle}</h3>
        {artifact && (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton data-testid="widget-toggle-props" label="Props" icon={SlidersHorizontal} pressed={showProps} onClick={() => setShowProps((v) => !v)} />
            <IconButton data-testid="widget-toggle-source" label="Source" icon={Code2} pressed={showSource} onClick={() => setShowSource((v) => !v)} />
            {hasSourceCompare && <IconButton data-testid="widget-toggle-compare" label="Compare with original" icon={Film} pressed={showCompare} onClick={() => { setDocProps(propsStateRef.current); setShowCompare((v) => !v); }} />}
          </div>
        )}
      </header>

      {loading && !artifact ? (
        <div data-testid="widget-loading" className={MESSAGE}>Loading component…</div>
      ) : error && !artifact ? (
        <div data-testid="widget-error" role="alert" className={MESSAGE}>
          <p>{error}</p>
          {artifactId && <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => setReloadSeq((n) => n + 1)}>Retry</Button>}
        </div>
      ) : !artifact ? (
        <div className={MESSAGE}>No component selected.</div>
      ) : (
        <div data-panel-scroll className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {showProps && (
            <div data-testid="widget-props-editor" data-panel-scroll className="max-h-64 shrink-0 overflow-auto border-t border-white/10 p-stack">
              {propFields.length === 0 ? <p className="text-sm text-muted-foreground">No editable props.</p> : (
                <div className="grid grid-cols-1 items-start gap-stack @sm:grid-cols-2">
                  {propFields.map((field) => (
                    <PropControl key={field.key} field={field} value={propsState[field.key]} disabled={readOnly} onChange={(next) => updateHostProp(field.key, next)} />
                  ))}
                </div>
              )}
              {canReset && <Button size="sm" variant="quiet" icon={RotateCcw} data-testid="widget-reset-props" onClick={resetProps} className="mt-stack">Reset</Button>}
            </div>
          )}

          {showSource && (
            <div data-testid="widget-source-view" data-panel-scroll className="max-h-64 shrink-0 overflow-auto border-t border-white/10 p-stack">
              <div className="mb-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{artifact.runtime} · v{artifact.version}</span>
                <Button size="sm" variant="secondary" icon={copyState === "copied" ? Check : Copy} data-testid="widget-copy-source" onClick={copySource}>
                  {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy source"}
                </Button>
              </div>
              <pre className="overflow-x-auto rounded-row bg-page p-stack font-mono text-xs text-foreground">
                <code>{formatExportSource(artifact)}</code>
              </pre>
            </div>
          )}

          {runtimeError && <p role="alert" data-testid="widget-runtime-error" className="shrink-0 bg-destructive/10 px-3 py-2 text-xs text-destructive">{runtimeError}</p>}

          {showCompare && hasSourceCompare ? (
            <div data-testid="widget-compare-view" className="grid flex-1 grid-cols-1 gap-stack border-t border-white/10 p-stack @sm:grid-cols-2">
              <div data-testid="widget-compare-source" data-panel-scroll className="flex min-h-45 min-w-0 flex-col gap-2 overflow-auto">
                <p className="truncate text-xs text-muted-foreground">Original{sourceItem && <> · <span className="text-foreground">{sourceItem.title}</span></>}</p>
                {sourceLoading ? (
                  <div className="grid flex-1 place-items-center text-sm text-muted-foreground">Loading original…</div>
                ) : sourceMedia?.kind === "video" ? (
                  <video
                    src={mediaUrl(sourceMedia.media)}
                    poster={sourceMedia.poster ? mediaUrl(sourceMedia.poster) : undefined}
                    controls
                    loop
                    muted
                    playsInline
                    className={REFERENCE}
                  />
                ) : sourceMedia?.kind === "image" ? (
                  <img src={mediaUrl(sourceMedia.media)} alt={sourceItem?.title ?? "Original"} className={REFERENCE} />
                ) : (
                  <p className="text-xs text-muted-foreground">Original not found: <span className="font-mono break-all">{artifact.sourceItemId}</span></p>
                )}
                {interactionSummary.length > 0 && (
                  <dl className="grid grid-cols-2 gap-2 text-xs">
                    {interactionSummary.map((row) => (
                      <div key={row.label} className="min-w-0">
                        <dt className="truncate text-muted-foreground">{row.label}</dt>
                        <dd className="truncate text-foreground">{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
              <div data-testid="widget-compare-live" className="flex min-h-45 min-w-0 flex-col gap-2">
                <p className="text-xs text-muted-foreground">Rebuilt</p>
                {renderIframe()}
              </div>
            </div>
          ) : (
            <div className="flex min-h-45 flex-1 flex-col">
              {renderIframe()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
