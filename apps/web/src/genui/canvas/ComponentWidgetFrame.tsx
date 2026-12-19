"use client";
import { appPath, ComponentArtifactSchema, mediaUrl, type ComponentArtifact, type MediaRef, type StashItem } from "@stash/schema";
import { Check, Code2, Copy, Film, RefreshCw, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
const BTN_TOGGLE =
  "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30";
const BTN_IDLE = "border-gray-800 bg-gray-900/70 text-gray-300 hover:border-gray-700 hover:bg-gray-800 hover:text-gray-100";
const BTN_ACTIVE = "border-gray-600 bg-gray-800 text-gray-100";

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
  const inputId = useId();

  if (field.kind === "boolean") {
    return (
      <label htmlFor={inputId} className="flex items-center justify-between gap-2 text-xs text-gray-200">
        <span className="truncate text-gray-300" title={field.description}>{field.label}</span>
        <input
          id={inputId}
          type="checkbox"
          disabled={disabled}
          checked={Boolean(value)}
          aria-label={field.label}
          onChange={(e) => onChange(e.target.checked)}
          className="size-3.5 cursor-pointer accent-gray-200 disabled:cursor-not-allowed"
        />
      </label>
    );
  }

  if (field.kind === "number") {
    const num = typeof value === "number" && Number.isFinite(value) ? value : Number(field.defaultValue) || 0;
    const min = field.min ?? (num < 0 ? Math.floor(num * 2) : 0);
    const max = field.max ?? Math.max(100, Math.ceil(Math.abs(num) * 2) || 100);
    const step = field.step ?? (Number.isInteger(num) && Number.isInteger(min) && Number.isInteger(max) ? 1 : 0.1);
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className="truncate text-[11px] text-gray-300" title={field.description}>{field.label}</label>
          <input
            id={inputId}
            type="number"
            disabled={disabled}
            min={field.min}
            max={field.max}
            step={step}
            value={num}
            aria-label={field.label}
            onChange={(e) => {
              const parsed = Number(e.target.value);
              if (Number.isFinite(parsed)) onChange(parsed);
            }}
            className="w-16 rounded border border-gray-700 bg-gray-950 px-1.5 py-0.5 text-right text-[11px] text-gray-100 focus:border-gray-500 focus:outline-none"
          />
        </div>
        <input
          type="range"
          disabled={disabled}
          min={min}
          max={max}
          step={step}
          value={Math.min(max, Math.max(min, num))}
          aria-label={`${field.label} slider`}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            if (Number.isFinite(parsed)) onChange(parsed);
          }}
          className="h-1.5 w-full cursor-pointer accent-gray-200 disabled:cursor-not-allowed"
        />
      </div>
    );
  }

  if (field.kind === "color") {
    const strVal = typeof value === "string" ? value : String(field.defaultValue ?? "#6366f1");
    const pickerVal = normalizeHexColor(strVal);
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className="truncate text-[11px] text-gray-300" title={field.description}>{field.label}</label>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              disabled={disabled}
              value={pickerVal}
              aria-label={`${field.label} color picker`}
              onChange={(e) => onChange(e.target.value)}
              className="size-5 cursor-pointer rounded border border-gray-700 bg-transparent p-0"
            />
            <input
              id={inputId}
              type="text"
              disabled={disabled}
              value={strVal}
              aria-label={field.label}
              onChange={(e) => onChange(e.target.value)}
              className="w-20 rounded border border-gray-700 bg-gray-950 px-1.5 py-0.5 font-mono text-[11px] text-gray-100 focus:border-gray-500 focus:outline-none"
            />
          </div>
        </div>
        <div className="flex items-center gap-1">
          {COLOR_SWATCHES.map((hex) => (
            <button
              key={hex}
              type="button"
              disabled={disabled}
              title={hex}
              aria-label={`Set ${field.label} to ${hex}`}
              onClick={() => onChange(hex)}
              className="size-4 rounded-sm border border-white/20 transition-transform hover:scale-110 disabled:opacity-40"
              style={{ backgroundColor: hex }}
            />
          ))}
        </div>
      </div>
    );
  }

  if (field.kind === "enum" && field.options?.length) {
    const strVal = value !== undefined && value !== null ? String(value) : field.options[0]!;
    return (
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="truncate text-[11px] text-gray-300" title={field.description}>{field.label}</label>
        <select
          id={inputId}
          disabled={disabled}
          value={strVal}
          aria-label={field.label}
          onChange={(e) => onChange(e.target.value)}
          className="max-w-[140px] rounded border border-gray-700 bg-gray-950 px-2 py-1 text-[11px] text-gray-100 focus:border-gray-500 focus:outline-none"
        >
          {field.options.map((opt) => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
      </div>
    );
  }

  if (field.kind === "json") {
    const serialized = typeof value === "string" ? value : JSON.stringify(value ?? field.defaultValue ?? {});
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="truncate text-[11px] text-gray-300" title={field.description}>{field.label}</label>
        <input
          id={inputId}
          type="text"
          disabled={disabled}
          defaultValue={serialized}
          key={serialized}
          aria-label={field.label}
          onBlur={(e) => {
            try { onChange(JSON.parse(e.target.value)); } catch { /* keep last valid JSON */ }
          }}
          className="w-full rounded border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-[11px] text-gray-100 focus:border-gray-500 focus:outline-none"
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="truncate text-[11px] text-gray-300" title={field.description}>{field.label}</label>
      <input
        id={inputId}
        type="text"
        disabled={disabled}
        value={value !== undefined && value !== null ? String(value) : ""}
        aria-label={field.label}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100 focus:border-gray-500 focus:outline-none"
      />
    </div>
  );
}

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
  const [copied, setCopied] = useState(false);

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
        setDocProps((p) => ({ ...p, [key]: value }));
        onPropsChangeRef.current?.(next);
      } else if (data.type === "setProps" && data.props && typeof data.props === "object") {
        const patch = sanitizePropsRecord(data.props);
        if (!Object.keys(patch).length) return;
        const next = { ...propsStateRef.current, ...patch };
        propsStateRef.current = next;
        setPropsState(next);
        setDocProps((p) => ({ ...p, ...patch }));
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
    setDocProps(next);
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
    setDocProps(defaults);
    onPropsChangeRef.current?.(defaults);
  }, [artifact?.defaultProps, readOnly]);

  const copySource = useCallback(async () => {
    if (!artifact) return;
    const text = formatExportSource(artifact);
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }, [artifact]);

  const srcDoc = useMemo(
    () => (artifact ? buildSandboxSrcDoc(artifact, docProps, { channelId }) : ""),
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

  const renderIframe = () => (
    <iframe
      ref={iframeRef}
      data-testid="widget-iframe"
      data-stash-preview="widget"
      data-stash-channel={channelId}
      sandbox="allow-scripts"
      title={displayTitle}
      srcDoc={srcDoc}
      className="block size-full min-h-[180px] flex-1 border-0 bg-[#111113]"
    />
  );

  return (
    <div
      data-testid="component-widget-frame"
      data-artifact-id={activeArtifactId}
      className={`flex min-h-0 flex-col overflow-hidden bg-gray-950 text-gray-200 ${className}`}
      style={height !== undefined ? { height } : undefined}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-gray-800 bg-gray-900/95 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-medium text-gray-100" title={displayTitle}>{displayTitle}</span>
          {artifact && (
            <span className="shrink-0 rounded border border-gray-800 bg-gray-950 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-gray-400">
              {artifact.runtime}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {artifact && (
            <>
              <button
                type="button"
                data-testid="widget-toggle-props"
                aria-pressed={showProps}
                onClick={() => setShowProps((v) => !v)}
                className={`${BTN_TOGGLE} ${showProps ? BTN_ACTIVE : BTN_IDLE}`}
              >
                <SlidersHorizontal className="size-3" aria-hidden />
                <span>Props</span>
              </button>
              <button
                type="button"
                data-testid="widget-toggle-source"
                aria-pressed={showSource}
                onClick={() => setShowSource((v) => !v)}
                className={`${BTN_TOGGLE} ${showSource ? BTN_ACTIVE : BTN_IDLE}`}
              >
                <Code2 className="size-3" aria-hidden />
                <span>Source</span>
              </button>
              {hasSourceCompare && (
                <button
                  type="button"
                  data-testid="widget-toggle-compare"
                  aria-pressed={showCompare}
                  onClick={() => setShowCompare((v) => !v)}
                  className={`${BTN_TOGGLE} ${showCompare ? BTN_ACTIVE : BTN_IDLE}`}
                >
                  <Film className="size-3" aria-hidden />
                  <span>Original MP4</span>
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {loading && !artifact ? (
        <div data-testid="widget-loading" className="grid min-h-[160px] flex-1 place-items-center p-4 text-xs text-gray-400">
          Loading component…
        </div>
      ) : error && !artifact ? (
        <div data-testid="widget-error" role="alert" className="flex min-h-[160px] flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-gray-400">
          <p>{error}</p>
          {artifactId && (
            <button
              type="button"
              onClick={() => setReloadSeq((n) => n + 1)}
              className={`${BTN_TOGGLE} ${BTN_IDLE}`}
            >
              <RefreshCw className="size-3" aria-hidden />
              <span>Retry</span>
            </button>
          )}
        </div>
      ) : !artifact ? (
        <div className="grid min-h-[160px] flex-1 place-items-center p-4 text-xs text-gray-400">
          No component artifact selected.
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {showProps && (
            <div
              data-testid="widget-props-editor"
              data-panel-scroll
              className="max-h-52 shrink-0 overflow-auto border-b border-gray-800 bg-gray-900/80 px-3 py-2.5"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[10px] font-medium uppercase tracking-wider text-gray-400">Props</span>
                {!readOnly && artifact.defaultProps && Object.keys(artifact.defaultProps).length > 0 && (
                  <button
                    type="button"
                    data-testid="widget-reset-props"
                    onClick={resetProps}
                    className="inline-flex items-center gap-1 text-[11px] text-gray-400 hover:text-gray-200"
                  >
                    <RotateCcw className="size-3" aria-hidden />
                    <span>Reset</span>
                  </button>
                )}
              </div>
              {propFields.length === 0 ? (
                <p className="text-xs text-gray-500">No editable props defined.</p>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {propFields.map((field) => (
                    <PropControl
                      key={field.key}
                      field={field}
                      value={propsState[field.key]}
                      disabled={readOnly}
                      onChange={(next) => updateHostProp(field.key, next)}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {showSource && (
            <div
              data-testid="widget-source-view"
              data-panel-scroll
              className="max-h-56 shrink-0 overflow-auto border-b border-gray-800 bg-[#0c0c0e] px-3 py-2"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-[10px] font-medium uppercase tracking-wider text-gray-400">
                  {artifact.runtime} · v{artifact.version}
                </span>
                <button
                  type="button"
                  data-testid="widget-copy-source"
                  onClick={copySource}
                  className={`${BTN_TOGGLE} ${BTN_IDLE}`}
                >
                  {copied ? <Check className="size-3 text-emerald-400" aria-hidden /> : <Copy className="size-3" aria-hidden />}
                  <span>{copied ? "Copied" : "Copy source"}</span>
                </button>
              </div>
              <pre className="m-0 overflow-x-auto rounded border border-gray-800/80 bg-black/50 p-2 font-mono text-[11px] leading-relaxed text-gray-200">
                <code>{formatExportSource(artifact)}</code>
              </pre>
            </div>
          )}

          {runtimeError && (
            <div role="alert" data-testid="widget-runtime-error" className="shrink-0 border-b border-red-900/50 bg-red-950/40 px-3 py-1.5 text-[11px] text-red-200">
              {runtimeError}
            </div>
          )}

          {showCompare && hasSourceCompare ? (
            <div data-testid="widget-compare-view" className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-gray-800 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
              <div data-testid="widget-compare-source" data-panel-scroll className="flex min-h-[180px] flex-col gap-2 overflow-auto bg-[#0e0e11] p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-wider text-gray-400">Original MP4</span>
                  {sourceItem && <span className="truncate text-[11px] text-gray-300">{sourceItem.title}</span>}
                </div>
                {sourceLoading ? (
                  <div className="grid flex-1 place-items-center text-xs text-gray-500">Loading reference…</div>
                ) : sourceMedia?.kind === "video" ? (
                  <video
                    src={mediaUrl(sourceMedia.media)}
                    poster={sourceMedia.poster ? mediaUrl(sourceMedia.poster) : undefined}
                    controls
                    loop
                    muted
                    playsInline
                    className="max-h-56 w-full rounded-md border border-gray-800 bg-black object-contain"
                  />
                ) : sourceMedia?.kind === "image" ? (
                  <img
                    src={mediaUrl(sourceMedia.media)}
                    alt={sourceItem?.title ?? "Original reference"}
                    className="max-h-56 w-full rounded-md border border-gray-800 bg-black object-contain"
                  />
                ) : (
                  <div className="rounded-md border border-dashed border-gray-800 bg-gray-900/40 p-3 text-xs text-gray-400">
                    Reference item: <span className="font-mono text-gray-300">{artifact.sourceItemId}</span>
                  </div>
                )}
                {interactionSummary.length > 0 && (
                  <dl className="grid grid-cols-2 gap-1.5 rounded-md border border-gray-800/80 bg-gray-900/50 p-2 text-[11px]">
                    {interactionSummary.map((row) => (
                      <div key={row.label} className="min-w-0">
                        <dt className="truncate text-[10px] uppercase tracking-wide text-gray-500">{row.label}</dt>
                        <dd className="truncate text-gray-200">{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
              <div data-testid="widget-compare-live" className="flex min-h-[180px] flex-col">
                <div className="border-b border-gray-800/80 bg-gray-900/50 px-2.5 py-1 text-[10px] font-medium uppercase tracking-wider text-gray-400">
                  Reconstructed component
                </div>
                {renderIframe()}
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              {renderIframe()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
