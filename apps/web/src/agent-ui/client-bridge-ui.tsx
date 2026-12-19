"use client";
import { appPath, unscopedPath, type ClientCommand } from "@stash/schema";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { selection } from "@/library/stores";
import { createStore, lsGet, lsSet, useStore } from "./shared";
import { openItem, registerClientCommandExecutor } from "./store";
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

export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

export interface ClientCommandEventDetail {
  commandId: string;
  command: ClientCommand;
  respond: (res: { ok: boolean; result?: unknown; error?: string }) => void;
}

export async function postClientAck(commandId: string, payload: ClientCommandAckPayload): Promise<boolean> {
  if (typeof fetch !== "function") return false;
  try {
    const res = await fetch(appPath("/api/agent/client-ack"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        commandId,
        ok: payload.ok,
        ...(payload.result !== undefined ? { result: payload.result } : {}),
        ...(payload.error !== undefined ? { error: payload.error } : {}),
        ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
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
    return {
      ok: false,
      error: command.targetId ? `Preview not found for ${command.targetId}.` : "No active preview is mounted on this page.",
    };
  }

  const { container, iframe } = found;
  if (iframe) {
    if (command.action === "resize") {
      if (command.width !== undefined) iframe.style.width = `${command.width}px`;
      if (command.height !== undefined) iframe.style.height = `${command.height}px`;
    }
    const targetWindow = iframe.contentWindow;
    if (!targetWindow || typeof targetWindow.postMessage !== "function") {
      return { ok: false, error: "Preview iframe is not ready for interaction." };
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
        if (data.ok === false) {
          finishAck({
            ok: false,
            error: typeof data.error === "string" && data.error ? data.error : "Preview interaction failed.",
          });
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
        finishAck({ ok: false, error: "Preview did not acknowledge interaction." });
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
        finishAck({ ok: false, error: err instanceof Error ? err.message : "Unable to message preview iframe." });
      }
    });
  }

  let target: Element | null = container;
  if (command.selector) {
    try {
      target = container.querySelector(command.selector);
    } catch (err) {
      return { ok: false, error: `Invalid selector: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!target) return { ok: false, error: `Selector "${command.selector}" not found in preview.` };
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

export async function executeClientCommand(
  commandId: string,
  command: ClientCommand,
  env: {
    router: CommandRouterLike;
    pathname: string;
    getRevision?: () => number;
    delegatedTimeoutMs?: number;
    navigationWaitMs?: number;
    previewAckTimeoutMs?: number;
  },
): Promise<ClientCommandAckPayload> {
  const readRevision = () => env.getRevision?.() ?? getWorkspaceRevision();
  const finish = async (payload: ClientCommandAckPayload) => {
    const full: ClientCommandAckPayload = { ...payload, revision: payload.revision ?? readRevision() };
    await postClientAck(commandId, full);
    return full;
  };

  try {
    switch (command.type) {
      case "navigate": {
        if (!isSafeInternalHref(command.href)) {
          return finish({ ok: false, error: "Only in-app paths are allowed" });
        }
        const target = appPath(unscopedPath(command.href) ?? command.href);
        if (!isSafeInternalHref(target)) {
          return finish({ ok: false, error: "Only in-app paths are allowed" });
        }
        if (!getFollowAgent()) {
          return finish({ ok: true, result: { skipped: true, reason: "follow_off", href: command.href } });
        }
        const beforeLoc = typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}` : "";
        const beforeRev = readRevision();
        env.router.push(target);
        await waitForNavigationSettle(beforeLoc, target, beforeRev, readRevision, env.navigationWaitMs);
        return finish({ ok: true, result: { navigated: target } });
      }
      case "apply_filters": {
        const current = unscopedPath(env.pathname) ?? "/";
        const href = buildFilterHref(command.query, current);
        const target = appPath(href);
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
        const target = appPath(`/i/${encodeURIComponent(command.id)}`);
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
          return finish({ ok: false, error: "Window is not available." });
        }
        const timeoutMs = env.delegatedTimeoutMs ?? 4000;
        const response = await new Promise<CommandResponse>((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve({ ok: false, error: `No active workspace view handled ${command.type}.` });
          }, timeoutMs);
          const respond = (res: CommandResponse) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
          };
          const detail: ClientCommandEventDetail = { commandId, command, respond };
          const event = new CustomEvent<ClientCommandEventDetail>("stash:client-command", { detail, cancelable: true });
          window.dispatchEvent(event);
          if (!settled && !event.defaultPrevented && !isCanvasHostMounted()) {
            const fallback = handleNonCanvasClientCommand(commandId, command, {
              previewAckTimeoutMs: env.previewAckTimeoutMs,
            });
            if (fallback) {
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
    return finish({ ok: false, error: message });
  }
}

export function ClientCommandBridge() {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const live = useRef({ router, pathname });
  live.current = { router, pathname };

  useEffect(() => {
    const offExecutor = registerClientCommandExecutor((commandId, command) => {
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
