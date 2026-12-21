"use client";
import { appPath, CLIENT_ACK_BROWSER_REASONS, unscopedPath, type ClientCommand } from "@stash/schema";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { selection } from "@/library/stores";
import { createStore, lsGet, lsSet, useStore } from "./shared";
import {
  clientCommandRefusal,
  openItem,
  registerClientCommandExecutor,
  type ClientCommandMeta,
  type ClientCommandRefusal,
} from "./store";
import { getWorkspaceRevision } from "./workspace-context";

const FOLLOW_KEY = "stash:agent:follow";
const readInitialFollow = () => {
  const stored = lsGet(FOLLOW_KEY);
  return stored === null ? true : stored !== "0";
};

export const followAgent = createStore<boolean>(true);
let followHydrated = false;
function ensureFollowHydrated() {
  if (!followHydrated && typeof window !== "undefined") {
    followHydrated = true;
    followAgent.set(readInitialFollow());
  }
}
export function useFollowAgent(): boolean {
  ensureFollowHydrated();
  return useStore(followAgent, true);
}
export function getFollowAgent(): boolean {
  ensureFollowHydrated();
  return followAgent.get();
}
export function setFollowAgent(on: boolean): void {
  followHydrated = true;
  followAgent.set(on);
  lsSet(FOLLOW_KEY, on ? "1" : "0");
}
export function toggleFollowAgent(): void {
  setFollowAgent(!getFollowAgent());
}
export function __resetClientBridge(): void {
  followHydrated = false;
  followAgent.set(true);
}

/**
 * The acknowledgement this tab reports. On the wire (ClientCommandAckBodySchema) a negative ack also carries its
 * reason at the top level; the details, including the reason for older servers, stay in `result`.
 */
export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

/** Reasons this tab sends with a negative acknowledgement: the shared list from @stash/schema. */
export type ClientAckReason = (typeof CLIENT_ACK_BROWSER_REASONS)[number];
const ACK_REASONS: ReadonlySet<string> = new Set(CLIENT_ACK_BROWSER_REASONS);

/**
 * What became of the acknowledgement POST. `stale`: the server no longer waits for this command (it timed out, the
 * run ended, or it was already acknowledged). `rejected`: the server refused the body. `failed`: network or server
 * error. `not_sent`: the run was stopped or has ended before the command finished, and the server has already settled it.
 */
export type AckDelivery = "delivered" | "stale" | "rejected" | "failed" | "not_sent";

/** What executeClientCommand reports: the acknowledgement that was sent, and what became of it. */
export interface ClientCommandOutcome extends ClientCommandAckPayload {
  delivery: AckDelivery;
}

export interface ClientCommandEventDetail {
  commandId: string;
  command: ClientCommand;
  respond: (res: { ok: boolean; result?: unknown; error?: string; revision?: number }) => void;
}

const MAX_ACK_ERROR_CHARS = 4000;
const MAX_ACK_BODY_BYTES = 120 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ackReasonOf(result: unknown): ClientAckReason | null {
  const reason = isRecord(result) ? result.reason : undefined;
  return typeof reason === "string" && ACK_REASONS.has(reason) ? (reason as ClientAckReason) : null;
}

function serializeAck(commandId: string, payload: ClientCommandAckPayload): string {
  const ok = payload.ok === true;
  const base: Record<string, unknown> = { commandId, ok };
  if (typeof payload.error === "string") base.error = payload.error.slice(0, MAX_ACK_ERROR_CHARS);
  if (typeof payload.revision === "number" && Number.isSafeInteger(payload.revision) && payload.revision >= 0) {
    base.revision = payload.revision;
  }
  const reason = ok ? null : ackReasonOf(payload.result);
  if (reason) base.reason = reason;
  const shrunk = (why: "truncated" | "unserializable") => ({ ...(reason ? { reason } : {}), [why]: true });
  if (payload.result === undefined) return JSON.stringify(base);
  let body: string;
  try {
    body = JSON.stringify({ ...base, result: payload.result });
  } catch {
    return JSON.stringify({ ...base, result: shrunk("unserializable") });
  }
  // The route caps the body at 128 KiB. An oversized result would be refused and the server would only see a timeout.
  return new TextEncoder().encode(body).length > MAX_ACK_BODY_BYTES
    ? JSON.stringify({ ...base, result: shrunk("truncated") })
    : body;
}

const workspaceOf = (pathname: string) => /^\/w\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1] ?? null;

/** An in-app path under `base` ("/" or "/w/<id>"), whatever workspace the tab shows now. */
function underBase(base: string, path: string): string {
  const workspace = workspaceOf(base);
  return workspace ? appPath(path, { workspaceId: workspace }) : path;
}

/** The scope appPath needs for `base`; an empty workspace id leaves the address unprefixed. */
const scopeOfBase = (base: string) => ({ workspaceId: workspaceOf(base) ?? "" });

/**
 * Posts the acknowledgement. With `base`, it goes to that workspace's API (the workspace the run was started from),
 * never to the one the tab has moved to since.
 */
export async function deliverClientAck(commandId: string, payload: ClientCommandAckPayload, base?: string): Promise<AckDelivery> {
  if (typeof fetch !== "function") return "failed";
  try {
    const res = await fetch(appPath("/api/agent/client-ack", base === undefined ? undefined : scopeOfBase(base)), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: serializeAck(commandId, payload),
    });
    if (res.ok) return "delivered";
    if (res.status === 404) return "stale";
    if (res.status >= 400 && res.status < 500) return "rejected";
    return "failed";
  } catch {
    return "failed";
  }
}

export async function postClientAck(commandId: string, payload: ClientCommandAckPayload, base?: string): Promise<boolean> {
  return (await deliverClientAck(commandId, payload, base)) === "delivered";
}

function failure(reason: ClientAckReason, error: string, details?: Record<string, unknown>): ClientCommandAckPayload {
  return { ok: false, error, result: { ...details, reason } };
}

const handled = (result: unknown): CommandResponse => ({ ok: true, result });

/** Only an explicit `ok: true` is a success; anything else becomes a negative ack with a known reason. */
function normalizeResponse(res: unknown): ClientCommandAckPayload {
  if (!isRecord(res)) return failure("client_error", "The workspace view returned no usable response.");
  const revision = typeof res.revision === "number" ? { revision: res.revision } : {};
  if (res.ok === true) return { ok: true, result: res.result, ...revision };
  const reason = ackReasonOf(res.result) ?? "client_error";
  const error = typeof res.error === "string" && res.error.trim() ? res.error : "Client command failed.";
  const details = isRecord(res.result) ? res.result : res.result !== undefined ? { detail: res.result } : {};
  return { ...failure(reason, error, details), ...revision };
}

export function buildFilterHref(query: Record<string, unknown>, currentPath = "/"): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "boolean") {
      if (value) params.set(key, "1");
    } else if (Array.isArray(value)) {
      const joined = value.map((v) => String(v).trim()).filter(Boolean).join(",");
      if (joined) params.set(key, joined);
    } else {
      const text = String(value).trim();
      if (text) params.set(key, text);
    }
  }
  const qs = params.toString();
  const base = /^\/b\/[^/]+$/.test(currentPath) && !params.has("q") && !params.has("board") ? currentPath : "/search";
  return qs ? `${base}?${qs}` : base;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const FALLBACK_ORIGIN = "http://stash.local";

function locationOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
    ? window.location.origin
    : FALLBACK_ORIGIN;
}

function parseHref(href: string): URL | null {
  try {
    return new URL(href, locationOrigin());
  } catch {
    return null;
  }
}

function isSafeInternalHref(href: string): boolean {
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\") || CONTROL_CHARS_RE.test(href)) {
    return false;
  }
  return parseHref(href)?.origin === locationOrigin();
}

function normalizePathname(pathname: string): string {
  let out = pathname;
  try {
    out = decodeURIComponent(pathname);
  } catch {
    // Keep the raw path when it is not valid percent-encoding.
  }
  return out.length > 1 ? out.replace(/\/+$/, "") || "/" : out;
}

const locationAddress = () => (typeof window === "undefined" ? null : `${window.location.pathname}${window.location.search}`);

/** Acknowledges a refusal: the command did not run (expired, displaced, or for another workspace or canvas). */
function refusalFailure(refusal: ClientCommandRefusal, meta: ClientCommandMeta): ClientCommandAckPayload {
  return failure(refusal.reason, refusal.error, {
    base: meta.base,
    ...(meta.workspaceId !== null ? { workspaceId: meta.workspaceId } : {}),
    ...(meta.canvasId !== null ? { canvasId: meta.canvasId } : {}),
    actual: locationAddress(),
  });
}

/**
 * Paths the app serves from route handlers or as files, not pages: the proxy's data paths (api, media, export, _next),
 * the other handler folders (auth, ingest) and a published site's files under /makes/site/<id>/<rev>. The site's own
 * page, /makes/site/<id>, is a page.
 */
const isRouteHandlerPath = (path: string) =>
  /^\/(?:api|media|export|_next|auth|ingest)(?:\/|$)/.test(path) || /^\/makes\/site\/[^/]+\/[^/]+(?:\/|$)/.test(path);

/**
 * The address a navigate command goes to, in the run's own workspace. An explicit /w/<id> prefix is kept as it is and
 * must be the run's workspace; another workspace is refused, never rewritten to this one. A tab without workspace
 * prefixes (one local workspace) drops a prefix that names the run's workspace.
 */
function navigationTarget(href: string, meta: ClientCommandMeta): { target: string } | { refused: ClientCommandAckPayload } {
  const url = isSafeInternalHref(href) ? parseHref(href) : null;
  if (!url) return { refused: failure("invalid_href", "Only in-app paths are allowed") };
  // A route handler is not a page: Next would leave the app to load it (a file, an export, a sign-in), and the tab
  // would unload before it could acknowledge anything.
  if (isRouteHandlerPath(normalizePathname(unscopedPath(url.pathname) ?? url.pathname))) {
    return { refused: failure("invalid_href", "Only in-app pages are allowed, not API, media, export or other non-page addresses.", { requested: href }) };
  }
  const requested = workspaceOf(url.pathname);
  const baseWorkspace = workspaceOf(meta.base);
  if (requested === null) return { target: underBase(meta.base, `${url.pathname}${url.search}${url.hash}`) };
  const own = baseWorkspace ?? meta.workspaceId;
  if (own !== null && requested !== own) {
    return {
      refused: failure("workspace_mismatch", `${href} is in another workspace than the one this run belongs to.`, {
        requested: href,
        workspaceId: own,
      }),
    };
  }
  return { target: baseWorkspace ? href : `${unscopedPath(url.pathname)}${url.search}${url.hash}` };
}

export interface CommandRouterLike {
  push: (href: string, options?: { scroll?: boolean }) => void;
  back: () => void;
}

type InteractPreviewCommand = Extract<ClientCommand, { type: "interact_preview" }>;
type CommandResponse = { ok: boolean; result?: unknown; error?: string };

const nextFrame = () =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 16);
    }
  });

async function waitForNavigationSettle(
  beforeLoc: string,
  target: string,
  beforeRev: number,
  readRevision: () => number,
  maxMs = 500,
): Promise<void> {
  if (typeof window === "undefined") return;
  const readLoc = () => `${window.location.pathname}${window.location.search}`;
  await nextFrame();
  if (beforeLoc === target) return;
  const deadline = Date.now() + Math.max(0, maxMs);
  while (Date.now() < deadline) {
    const locChanged = readLoc() !== beforeLoc;
    const revChanged = readRevision() !== beforeRev;
    if (locChanged && revChanged) return;
    if (locChanged) {
      await nextFrame();
      if (readRevision() === beforeRev) await nextFrame();
      return;
    }
    if (revChanged) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

function escapeAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

function isCanvasHostMounted(): boolean {
  return typeof document !== "undefined" && document.querySelector('[data-testid="canvas-host"]') !== null;
}

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

function findNonCanvasPreview(targetId?: string): { container: HTMLElement; iframe: HTMLIFrameElement | null } | null {
  if (typeof document === "undefined") return null;
  if (targetId) {
    const esc = escapeAttr(targetId);
    const el =
      document.querySelector<HTMLElement>(`[data-artifact-id="${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-node-id="${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-live-panel-id="${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-testid="site-preview-${esc}"]`) ??
      document.querySelector<HTMLElement>(`[data-testid="${esc}"]`);
    if (!el || !isElementVisible(el)) return null;
    if (el instanceof HTMLIFrameElement) return { container: el, iframe: el };
    const iframe = [...el.querySelectorAll<HTMLIFrameElement>("iframe")].find(isElementVisible) ?? null;
    return { container: el, iframe };
  }

  const iframeSelectors = [
    "iframe[data-stash-preview]",
    'iframe[data-testid="component-widget-iframe"]',
    '[data-testid="component-widget-frame"] iframe',
    'iframe[data-testid="widget-iframe"]',
    '[data-testid="site-editor"] iframe',
    'iframe[data-testid^="site-preview-"]',
    "[data-artifact-id] iframe",
    "[data-live-panel-id] iframe",
  ];
  for (const selector of iframeSelectors) {
    const iframe = [...document.querySelectorAll<HTMLIFrameElement>(selector)].find(isElementVisible);
    if (iframe) return { container: iframe, iframe };
  }

  const container = [...document.querySelectorAll<HTMLElement>('[data-testid="component-widget-frame"], [data-artifact-id], [data-live-panel-id]')].find(isElementVisible);
  return container ? { container, iframe: null } : null;
}

function performNonCanvasDomAction(el: Element, cmd: InteractPreviewCommand): void {
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const clientX = cmd.x ?? rect.left + rect.width / 2;
  const clientY = cmd.y ?? rect.top + rect.height / 2;
  if (cmd.action === "resize" && el instanceof HTMLElement) {
    if (cmd.width !== undefined) el.style.width = `${cmd.width}px`;
    if (cmd.height !== undefined) el.style.height = `${cmd.height}px`;
    return;
  }
  if (cmd.action === "click") {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX, clientY }));
    if (el instanceof HTMLElement && typeof el.click === "function") el.click();
    else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX, clientY }));
    return;
  }
  if (cmd.action === "hover") {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: false, clientX, clientY }));
    el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX, clientY }));
    return;
  }
  if (cmd.action === "scroll") {
    if (el instanceof HTMLElement) {
      el.scrollLeft = cmd.x ?? 0;
      el.scrollTop = cmd.y ?? 0;
    }
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
    return;
  }
  if (cmd.action === "type") {
    const text = cmd.text ?? "";
    if (el instanceof HTMLElement && typeof el.focus === "function") el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el instanceof HTMLElement && el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
    el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
  }
}

async function interactWithNonCanvasPreview(
  commandId: string,
  command: InteractPreviewCommand,
  ackTimeoutMs = 1500,
): Promise<CommandResponse> {
  const found = findNonCanvasPreview(command.targetId);
  if (!found) {
    return failure(
      "preview_not_found",
      command.targetId ? `Preview not found for ${command.targetId}.` : "No active preview is mounted on this page.",
    );
  }

  const { container, iframe } = found;
  if (iframe) {
    if (command.action === "resize") {
      if (command.width !== undefined) iframe.style.width = `${command.width}px`;
      if (command.height !== undefined) iframe.style.height = `${command.height}px`;
    }
    const targetWindow = iframe.contentWindow;
    if (!targetWindow || typeof targetWindow.postMessage !== "function") {
      return failure("preview_failed", "Preview iframe is not ready for interaction.");
    }
    return new Promise<CommandResponse>((resolve) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
      };
      const finishAck = (res: CommandResponse) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(res);
      };
      const onMessage = (ev: MessageEvent) => {
        const data = ev.data as Record<string, unknown> | null;
        if (!data || typeof data !== "object") return;
        if (data.type !== "preview-interact-ack" && data.type !== "stash:preview-interact-ack") return;
        if (!ev.source || ev.source !== targetWindow || data.commandId !== commandId) return;
        if (data.ok !== true) {
          finishAck(
            failure(
              "preview_failed",
              typeof data.error === "string" && data.error ? data.error : "Preview interaction failed.",
            ),
          );
          return;
        }
        finishAck(
          handled(
            data.result !== undefined
              ? data.result
              : {
                  action: command.action,
                  targetId: command.targetId ?? null,
                  selector: command.selector ?? null,
                  via: "iframe-postMessage",
                },
          ),
        );
      };
      const timer = setTimeout(() => {
        finishAck(failure("preview_timeout", "Preview did not acknowledge interaction."));
      }, ackTimeoutMs);
      window.addEventListener("message", onMessage);
      const channelId = iframe.dataset.stashChannel;
      try {
        targetWindow.postMessage(
          {
            type: "stash:preview-interact",
            source: "stash-host",
            commandId,
            ...(channelId ? { channelId } : {}),
            action: command.action,
            selector: command.selector,
            x: command.x,
            y: command.y,
            width: command.width,
            height: command.height,
            text: command.text,
          },
          "*",
        );
      } catch (err) {
        finishAck(failure("preview_failed", err instanceof Error ? err.message : "Unable to message preview iframe."));
      }
    });
  }

  let target: Element | null = container;
  if (command.selector) {
    try {
      target = container.querySelector(command.selector);
    } catch (err) {
      return failure("preview_failed", `Invalid selector: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!target) return failure("preview_not_found", `Selector "${command.selector}" not found in preview.`);
  }
  performNonCanvasDomAction(target, command);
  return handled({
    action: command.action,
    targetId: command.targetId ?? null,
    selector: command.selector ?? null,
    via: "dom",
  });
}


export function handleNonCanvasClientCommand(
  commandId: string,
  command: ClientCommand,
  opts?: { previewAckTimeoutMs?: number },
): CommandResponse | Promise<CommandResponse> | null {
  if (typeof window === "undefined") return null;
  if (command.type === "activate_action" && command.actionId === "chrome:refresh") {
    window.dispatchEvent(new CustomEvent("stash:chrome-updated"));
    return handled({ actionId: command.actionId, refreshed: true });
  }
  if (command.type === "interact_preview") {
    return interactWithNonCanvasPreview(commandId, command, opts?.previewAckTimeoutMs);
  }
  return null;
}

export interface ExecuteClientCommandEnv {
  router: CommandRouterLike;
  pathname: string;
  getRevision?: () => number;
  /** How long a canvas or preview handler may take to answer (default 4 s). */
  delegatedTimeoutMs?: number;
  /** How long to wait for the address or revision to change after a push before acknowledging (default 500 ms). */
  navigationWaitMs?: number;
  previewAckTimeoutMs?: number;
  /** Where the command came from and its deadline (from the chat store). Without it: this page's workspace, no deadline. */
  origin?: ClientCommandMeta;
}

const DEFAULT_DELEGATED_TIMEOUT_MS = 4000;
const pastDeadline = (expiresAt: number | null) => expiresAt !== null && Date.now() >= expiresAt;

function pageMeta(): ClientCommandMeta {
  const base = appPath("/");
  return { base, expiresAt: null, workspaceId: workspaceOf(base), canvasId: null };
}

/**
 * Runs one agent UI command in this tab and acknowledges it to the workspace the command came from (`origin.base`).
 * A navigation is acknowledged once it has been pushed and the address or revision has had a moment to change; the
 * bridge does not check where the tab ended up (that check is split out to its own PR). A command refused by the store's
 * checks (deadline, workspace, canvas) sends `ok: false` with that reason. A command whose run is stopped or ends
 * before it answers sends nothing: the server has already settled it.
 */
export async function executeClientCommand(
  commandId: string,
  command: ClientCommand,
  env: ExecuteClientCommandEnv,
): Promise<ClientCommandOutcome> {
  const meta = env.origin ?? pageMeta();
  const readRevision = () => env.getRevision?.() ?? getWorkspaceRevision();
  const cancelled = () => meta.signal?.aborted === true;
  const finish = async (payload: ClientCommandAckPayload): Promise<ClientCommandOutcome> => {
    const full: ClientCommandAckPayload = { ...payload, revision: payload.revision ?? readRevision() };
    if (cancelled()) return { ...full, delivery: "not_sent" };
    return { ...full, delivery: await deliverClientAck(commandId, full, meta.base) };
  };

  if (cancelled()) return { ok: false, error: "The run was stopped or has ended.", result: { reason: "run_ended" }, revision: readRevision(), delivery: "not_sent" };
  const refusal = clientCommandRefusal(command, meta);
  if (refusal) return finish(refusalFailure(refusal, meta));

  try {
    switch (command.type) {
      case "navigate": {
        const resolved = navigationTarget(command.href, meta);
        if ("refused" in resolved) return finish(resolved.refused);
        const { target } = resolved;
        if (!isSafeInternalHref(target)) return finish(failure("invalid_href", "Only in-app paths are allowed"));
        if (!getFollowAgent()) {
          return finish({ ok: true, result: { skipped: true, reason: "follow_off", href: command.href } });
        }
        const beforeLoc = locationAddress() ?? "";
        const beforeRev = readRevision();
        env.router.push(target);
        await waitForNavigationSettle(beforeLoc, target, beforeRev, readRevision, env.navigationWaitMs);
        return finish({ ok: true, result: { navigated: target } });
      }
      case "apply_filters": {
        const current = unscopedPath(env.pathname) ?? "/";
        const target = underBase(meta.base, buildFilterHref(command.query, current));
        env.router.push(target);
        return finish({ ok: true, result: { href: target } });
      }
      case "select_items": {
        const mode = command.mode ?? "replace";
        if (mode === "clear" || (mode === "replace" && command.ids.length === 0)) {
          selection.set({ active: false, ids: [] });
        } else if (mode === "add") {
          selection.set((s) => {
            const next = [...new Set([...s.ids, ...command.ids])];
            return { ...s, active: next.length > 0, ids: next };
          });
        } else {
          const next = [...new Set(command.ids)];
          selection.set({ active: next.length > 0, ids: next });
        }
        return finish({ ok: true, result: { ids: [...selection.get().ids] } });
      }
      case "open_item": {
        const target = underBase(meta.base, `/i/${encodeURIComponent(command.id)}`);
        env.router.push(target, { scroll: false });
        return finish({ ok: true, result: { id: command.id, href: target } });
      }
      case "close_modal": {
        const current = unscopedPath(env.pathname) ?? "/";
        const modalOpen =
          openItem.get() !== null ||
          (typeof document !== "undefined" && !!document.querySelector('[data-testid="item-modal"]')) ||
          current.startsWith("/i/");
        if (modalOpen) env.router.back();
        return finish({ ok: true, result: { closed: modalOpen } });
      }
      case "focus_nodes":
      case "set_viewport":
      case "open_inspector":
      case "activate_action":
      case "interact_preview": {
        if (typeof window === "undefined") {
          return finish(failure("unavailable", "Window is not available."));
        }
        // A handler never gets longer than the command's deadline leaves.
        const timeoutMs = Math.max(
          0,
          Math.min(env.delegatedTimeoutMs ?? DEFAULT_DELEGATED_TIMEOUT_MS, meta.expiresAt === null ? Infinity : meta.expiresAt - Date.now()),
        );
        const response = await new Promise<ClientCommandAckPayload>((resolve) => {
          let settled = false;
          let claimed = false;
          const done = (res: ClientCommandAckPayload) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
          };
          const timer = setTimeout(() => {
            done(
              claimed || isCanvasHostMounted()
                ? failure("handler_timeout", `The workspace view did not finish ${command.type} in time.`)
                : failure("no_handler", `No active workspace view handled ${command.type}.`),
            );
          }, timeoutMs);
          // A reply past the deadline (timers run late in a busy or background tab) fails as expired: the server has
          // already settled the command as timed out.
          const respond = (res: CommandResponse) =>
            done(pastDeadline(meta.expiresAt) ? failure("expired", `The command's deadline passed before the workspace view answered ${command.type}.`) : normalizeResponse(res));
          const detail: ClientCommandEventDetail = { commandId, command, respond };
          const event = new CustomEvent<ClientCommandEventDetail>("stash:client-command", { detail, cancelable: true });
          window.dispatchEvent(event);
          claimed = event.defaultPrevented;
          if (!settled && !event.defaultPrevented && !isCanvasHostMounted()) {
            const fallback = handleNonCanvasClientCommand(commandId, command, {
              previewAckTimeoutMs: env.previewAckTimeoutMs,
            });
            if (fallback) {
              claimed = true;
              void Promise.resolve(fallback).then(respond, (err) =>
                respond({ ok: false, error: err instanceof Error ? err.message : "Client command failed." }),
              );
            }
          }
        });
        return finish(response);
      }
    }
    return finish(failure("client_error", "Unknown client command."));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Client command failed.";
    return finish(failure("client_error", message));
  }
}

/** Acknowledges a command refused before it ran (expired, displaced, or for another workspace or canvas). */
export function refuseClientCommand(commandId: string, refusal: ClientCommandRefusal, meta: ClientCommandMeta): Promise<AckDelivery> {
  return deliverClientAck(commandId, { ...refusalFailure(refusal, meta), revision: getWorkspaceRevision() }, meta.base);
}

export function ClientCommandBridge() {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const live = useRef({ router, pathname });
  live.current = { router, pathname };

  useEffect(() => {
    // The store checks each command (replay, stopped run, deadline, workspace and canvas) before calling either one.
    const offExecutor = registerClientCommandExecutor(
      (commandId, command, meta) => {
        void executeClientCommand(commandId, command, {
          router: live.current.router,
          pathname: live.current.pathname,
          origin: meta,
        });
      },
      (commandId, _command, refusal, meta) => {
        void refuseClientCommand(commandId, refusal, meta);
      },
    );
    const onFallbackCommand = (ev: Event) => {
      if (ev.defaultPrevented || isCanvasHostMounted()) return;
      const detail = (ev as CustomEvent<ClientCommandEventDetail | undefined>).detail;
      if (!detail || !detail.command || typeof detail.respond !== "function") return;
      const fallback = handleNonCanvasClientCommand(detail.commandId, detail.command);
      if (!fallback) return;
      ev.preventDefault();
      void Promise.resolve(fallback).then(detail.respond, (err) =>
        detail.respond({ ok: false, error: err instanceof Error ? err.message : "Client command failed." }),
      );
    };
    window.addEventListener("stash:client-command", onFallbackCommand);
    return () => {
      offExecutor();
      window.removeEventListener("stash:client-command", onFallbackCommand);
    };
  }, []);

  return null;
}
