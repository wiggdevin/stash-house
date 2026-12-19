"use client";
import { appPath, unscopedPath, type ClientCommand } from "@stash/schema";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { selection } from "@/library/stores";
import { createStore, lsGet, lsSet, useStore } from "./shared";
import { openItem, registerClientCommandExecutor } from "./store";
import { getWorkspaceRevision, parseSearchQuery } from "./workspace-context";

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
  navigationEpoch = 0;
  executedCommandIds.clear();
}

/** The acknowledgement sent to /api/agent/client-ack. The route body is strict, so nothing else goes on the wire. */
export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

/**
 * Reasons for a negative acknowledgement, sent as `result.reason` beside `ok: false`. Keep in step with
 * CLIENT_FAILURE_REASONS in apps/web/src/agent-server/client-bridge.ts, which maps them to a status.
 */
export const CLIENT_ACK_REASONS = [
  "invalid_href",
  "navigation_mismatch",
  "filters_mismatch",
  "item_not_open",
  "modal_still_open",
  "superseded",
  "no_handler",
  "handler_timeout",
  "preview_not_found",
  "preview_timeout",
  "preview_failed",
  "unavailable",
  "client_error",
] as const;
export type ClientAckReason = (typeof CLIENT_ACK_REASONS)[number];
const ACK_REASONS: ReadonlySet<string> = new Set(CLIENT_ACK_REASONS);

/**
 * What became of the acknowledgement POST. `stale`: the server no longer waits for this command (it timed out, the
 * run ended, or it was already acknowledged). `rejected`: the server refused the body. `failed`: network or server error.
 */
export type AckDelivery = "delivered" | "stale" | "rejected" | "failed";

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

export async function deliverClientAck(commandId: string, payload: ClientCommandAckPayload): Promise<AckDelivery> {
  if (typeof fetch !== "function") return "failed";
  try {
    const res = await fetch(appPath("/api/agent/client-ack"), {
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

export async function postClientAck(commandId: string, payload: ClientCommandAckPayload): Promise<boolean> {
  return (await deliverClientAck(commandId, payload)) === "delivered";
}

function failure(reason: ClientAckReason, error: string, details?: Record<string, unknown>): ClientCommandAckPayload {
  return { ok: false, error, result: { reason, ...details } };
}

/** Only an explicit `ok: true` is a success; anything else becomes a negative ack with a known reason. */
function normalizeResponse(res: unknown, fallbackReason: ClientAckReason = "client_error"): ClientCommandAckPayload {
  if (!isRecord(res)) return failure("client_error", "The workspace view returned no usable response.");
  const revision = typeof res.revision === "number" ? { revision: res.revision } : {};
  if (res.ok === true) {
    return { ok: true, ...(res.result !== undefined ? { result: res.result } : {}), ...revision };
  }
  const reason = ackReasonOf(res.result) ?? fallbackReason;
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

function isSafeInternalHref(href: string): boolean {
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\") || CONTROL_CHARS_RE.test(href)) {
    return false;
  }
  const origin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "http://stash.local";
  try {
    return new URL(href, origin).origin === origin;
  } catch {
    return false;
  }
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

// ---------- verified navigation ----------
// A navigation command is acknowledged as done only once the browser is really there. The wait stays under the
// server's default 15 s timeout so the browser's own verdict, success or failure, reaches the agent first.
const DEFAULT_NAVIGATION_VERIFY_MS = 8000;
const MAX_NAVIGATION_VERIFY_MS = 60_000;
const VERIFY_POLL_MS = 25;

/** Bumped by every navigation-type command. A command that sees a newer epoch has been superseded. */
let navigationEpoch = 0;

type VerifyOutcome = "matched" | "superseded" | "timeout";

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

function currentUrl(): URL | null {
  if (typeof window === "undefined") return null;
  return parseHref(`${window.location.pathname}${window.location.search}`);
}

function displayLocation(url: URL | null): string | null {
  return url ? `${url.pathname}${url.search}` : null;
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

const workspaceOf = (pathname: string) => /^\/w\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1] ?? null;

/** Same route, also when the app adds the workspace prefix the request left out. */
function samePath(actual: URL, expected: URL): boolean {
  const a = normalizePathname(actual.pathname);
  const e = normalizePathname(expected.pathname);
  if (a === e) return true;
  const expectedWorkspace = workspaceOf(e);
  if (expectedWorkspace !== null && workspaceOf(a) !== expectedWorkspace) return false;
  return unscopedPath(a) === unscopedPath(e);
}

/** Every requested query parameter is present with the same values. The page may add others. */
function paramsInclude(actual: URLSearchParams, expected: URLSearchParams): boolean {
  for (const key of new Set(expected.keys())) {
    const a = actual.getAll(key).sort();
    const e = expected.getAll(key).sort();
    if (a.length !== e.length || a.some((v, i) => v !== e[i])) return false;
  }
  return true;
}

function filterState(url: URL): Record<string, unknown> {
  const parsed = parseSearchQuery(url.search) ?? {};
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(parsed).sort()) {
    const value = (parsed as Record<string, unknown>)[key];
    out[key] = Array.isArray(value) ? [...value].sort() : value;
  }
  return out;
}

/** The filter state the agent reads back as context (parseSearchQuery) is the one that was requested. */
function sameFilters(actual: URL, expected: URL): boolean {
  return JSON.stringify(filterState(actual)) === JSON.stringify(filterState(expected));
}

function clampVerifyMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_NAVIGATION_VERIFY_MS;
  return Math.max(0, Math.min(MAX_NAVIGATION_VERIFY_MS, Math.floor(ms)));
}

/**
 * Polls until `matches` holds, a newer navigation command starts, or `waitMs` runs out. The check runs at least
 * once after a frame, so an instant or already-true state succeeds even with a zero wait.
 */
async function awaitState(matches: () => boolean, epoch: number, waitMs: number): Promise<VerifyOutcome> {
  const deadline = Date.now() + waitMs;
  await nextFrame();
  for (;;) {
    if (matches()) return "matched";
    if (epoch !== navigationEpoch) return "superseded";
    if (Date.now() >= deadline) return "timeout";
    await new Promise<void>((resolve) => setTimeout(resolve, VERIFY_POLL_MS));
  }
}

/** Gives the workspace context a moment to publish the post-navigation revision for the ack. */
async function settleRevision(beforeRev: number, readRevision: () => number): Promise<void> {
  for (let i = 0; i < 3 && readRevision() === beforeRev; i++) await nextFrame();
}

function isItemModalOpen(): boolean {
  const url = currentUrl();
  const onItemRoute = url !== null && unscopedPath(url.pathname).startsWith("/i/");
  const modalInDom = typeof document !== "undefined" && !!document.querySelector('[data-testid="item-modal"]');
  return openItem.get() !== null || modalInDom || onItemRoute;
}

function supersededFailure(what: string, expected: string | null): ClientCommandAckPayload {
  return failure("superseded", `A newer UI command replaced this one before ${what} was confirmed.`, {
    ...(expected !== null ? { expected } : {}),
    actual: displayLocation(currentUrl()),
  });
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
        finishAck({
          ok: true,
          result:
            data.result !== undefined
              ? data.result
              : {
                  action: command.action,
                  targetId: command.targetId ?? null,
                  selector: command.selector ?? null,
                  via: "iframe-postMessage",
                },
        });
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
  return {
    ok: true,
    result: {
      action: command.action,
      targetId: command.targetId ?? null,
      selector: command.selector ?? null,
      via: "dom",
    },
  };
}

export function handleNonCanvasClientCommand(
  commandId: string,
  command: ClientCommand,
  opts?: { previewAckTimeoutMs?: number },
): CommandResponse | Promise<CommandResponse> | null {
  if (typeof window === "undefined") return null;
  if (command.type === "activate_action" && command.actionId === "chrome:refresh") {
    window.dispatchEvent(new CustomEvent("stash:chrome-updated"));
    return { ok: true, result: { actionId: command.actionId, refreshed: true } };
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
  /** How long to wait for the browser to reach the requested address or state before a negative ack (default 8 s). */
  navigationWaitMs?: number;
  previewAckTimeoutMs?: number;
}

const DEFAULT_DELEGATED_TIMEOUT_MS = 4000;

/**
 * Runs one agent UI command in this tab and acknowledges it. A success is sent only after the resulting state has
 * been checked: the address and query for navigation, the agent-visible filter state for filters, the item route
 * for open_item and the closed modal for close_modal. Failures, timeouts and superseded commands send `ok: false`
 * with a `result.reason` from CLIENT_ACK_REASONS.
 */
export async function executeClientCommand(
  commandId: string,
  command: ClientCommand,
  env: ExecuteClientCommandEnv,
): Promise<ClientCommandOutcome> {
  const readRevision = () => env.getRevision?.() ?? getWorkspaceRevision();
  const finish = async (payload: ClientCommandAckPayload): Promise<ClientCommandOutcome> => {
    const full: ClientCommandAckPayload = { ...payload, revision: payload.revision ?? readRevision() };
    const delivery = await deliverClientAck(commandId, full);
    return { ...full, delivery };
  };
  const waitMs = clampVerifyMs(env.navigationWaitMs);

  try {
    switch (command.type) {
      case "navigate": {
        if (!isSafeInternalHref(command.href)) {
          return finish(failure("invalid_href", "Only in-app paths are allowed"));
        }
        const target = appPath(unscopedPath(command.href) ?? command.href);
        const expected = isSafeInternalHref(target) ? parseHref(target) : null;
        if (!expected) {
          return finish(failure("invalid_href", "Only in-app paths are allowed"));
        }
        if (!getFollowAgent()) {
          return finish({ ok: true, result: { skipped: true, reason: "follow_off", href: command.href } });
        }
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const epoch = ++navigationEpoch;
        const beforeRev = readRevision();
        env.router.push(target);
        const outcome = await awaitState(
          () => {
            const now = currentUrl();
            return now !== null && samePath(now, expected) && paramsInclude(now.searchParams, expected.searchParams);
          },
          epoch,
          waitMs,
        );
        if (outcome === "superseded") return finish(supersededFailure(`navigation to ${target}`, target));
        if (outcome === "timeout") {
          const actual = displayLocation(currentUrl());
          return finish(
            failure("navigation_mismatch", `Navigation to ${target} was not confirmed; the page is at ${actual ?? "an unknown address"}.`, {
              expected: target,
              actual,
            }),
          );
        }
        await settleRevision(beforeRev, readRevision);
        return finish({ ok: true, result: { navigated: target, location: displayLocation(currentUrl()) } });
      }
      case "apply_filters": {
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const current = unscopedPath(currentUrl()?.pathname ?? env.pathname) ?? "/";
        const href = buildFilterHref(command.query, current);
        const target = appPath(href);
        const expected = isSafeInternalHref(target) ? parseHref(target) : null;
        if (!expected) return finish(failure("invalid_href", "Filters did not produce an in-app address"));
        const epoch = ++navigationEpoch;
        const beforeRev = readRevision();
        env.router.push(target);
        const outcome = await awaitState(
          () => {
            const now = currentUrl();
            return (
              now !== null &&
              samePath(now, expected) &&
              paramsInclude(now.searchParams, expected.searchParams) &&
              sameFilters(now, expected)
            );
          },
          epoch,
          waitMs,
        );
        if (outcome === "superseded") return finish(supersededFailure("the filters", target));
        if (outcome === "timeout") {
          const now = currentUrl();
          return finish(
            failure("filters_mismatch", `Filters were not applied; the page is at ${displayLocation(now) ?? "an unknown address"}.`, {
              expected: target,
              actual: displayLocation(now),
              expectedFilters: filterState(expected),
              actualFilters: now ? filterState(now) : null,
            }),
          );
        }
        await settleRevision(beforeRev, readRevision);
        const now = currentUrl();
        return finish({ ok: true, result: { href: target, filters: now ? filterState(now) : filterState(expected) } });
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
        if (typeof window === "undefined") return finish(failure("unavailable", "Window is not available."));
        const target = appPath(`/i/${encodeURIComponent(command.id)}`);
        const expected = parseHref(target);
        if (!expected) return finish(failure("invalid_href", "Item address is not valid"));
        const epoch = ++navigationEpoch;
        const beforeRev = readRevision();
        env.router.push(target, { scroll: false });
        const outcome = await awaitState(
          () => {
            const now = currentUrl();
            return now !== null && samePath(now, expected);
          },
          epoch,
          waitMs,
        );
        if (outcome === "superseded") return finish(supersededFailure(`opening item ${command.id}`, target));
        if (outcome === "timeout") {
          const actual = displayLocation(currentUrl());
          return finish(
            failure("item_not_open", `Item ${command.id} did not open; the page is at ${actual ?? "an unknown address"}.`, {
              id: command.id,
              expected: target,
              actual,
            }),
          );
        }
        await settleRevision(beforeRev, readRevision);
        return finish({ ok: true, result: { id: command.id, href: target } });
      }
      case "close_modal": {
        if (!isItemModalOpen()) return finish({ ok: true, result: { closed: false } });
        const epoch = ++navigationEpoch;
        const beforeRev = readRevision();
        env.router.back();
        const outcome = await awaitState(() => !isItemModalOpen(), epoch, waitMs);
        if (outcome === "superseded") return finish(supersededFailure("closing the item", null));
        if (outcome === "timeout") {
          return finish(
            failure("modal_still_open", "The item view is still open.", { actual: displayLocation(currentUrl()) }),
          );
        }
        await settleRevision(beforeRev, readRevision);
        return finish({ ok: true, result: { closed: true } });
      }
      case "focus_nodes":
      case "set_viewport":
      case "open_inspector":
      case "activate_action":
      case "interact_preview": {
        if (typeof window === "undefined") {
          return finish(failure("unavailable", "Window is not available."));
        }
        const timeoutMs = env.delegatedTimeoutMs ?? DEFAULT_DELEGATED_TIMEOUT_MS;
        const response = await new Promise<ClientCommandAckPayload>((resolve) => {
          let settled = false;
          let claimed = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve(
              claimed || isCanvasHostMounted()
                ? failure("handler_timeout", `The workspace view did not finish ${command.type} in time.`)
                : failure("no_handler", `No active workspace view handled ${command.type}.`),
            );
          }, timeoutMs);
          // A late or repeated reply after the first one, or after the timeout, is ignored.
          const respond = (res: CommandResponse) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(normalizeResponse(res));
          };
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
  } catch (err) {
    const message = err instanceof Error ? err.message : "Client command failed.";
    return finish(failure("client_error", message));
  }
  return finish(failure("client_error", "Unknown client command."));
}

/** Command ids already run in this tab: a replayed stream event must not navigate twice or acknowledge twice. */
const MAX_REMEMBERED_COMMANDS = 256;
const executedCommandIds = new Set<string>();

function claimCommandId(commandId: string): boolean {
  if (executedCommandIds.has(commandId)) return false;
  executedCommandIds.add(commandId);
  if (executedCommandIds.size > MAX_REMEMBERED_COMMANDS) {
    const oldest = executedCommandIds.values().next().value;
    if (oldest !== undefined) executedCommandIds.delete(oldest);
  }
  return true;
}

export function ClientCommandBridge() {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const live = useRef({ router, pathname });
  live.current = { router, pathname };

  useEffect(() => {
    const offExecutor = registerClientCommandExecutor((commandId, command) => {
      if (!claimCommandId(commandId)) return;
      void executeClientCommand(commandId, command, {
        router: live.current.router,
        pathname: live.current.pathname,
      });
    });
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
