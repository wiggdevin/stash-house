"use client";
import type { ClientCommand } from "@stash/schema";
import type { ClientCommandResponse } from "./chrome-config";

type InteractPreviewCmd = Extract<ClientCommand, { type: "interact_preview" }>;

export function escapeAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

function findContainerById(root: Document | HTMLElement | null, id: string): HTMLElement | null {
  if (!root) return null;
  const esc = escapeAttr(id);
  return (
    root.querySelector<HTMLElement>(`[data-node-id="${esc}"]`) ??
    root.querySelector<HTMLElement>(`[data-live-panel-id="${esc}"]`) ??
    root.querySelector<HTMLElement>(`[data-testid="canvas-live-panel-${esc}"]`) ??
    root.querySelector<HTMLElement>(`[data-testid="maker-frame-${esc}"]`) ??
    root.querySelector<HTMLElement>(`[data-testid="canvas-node-${esc}"]`)
  );
}

const PREVIEW_IFRAME_SELECTOR =
  'iframe[data-stash-preview], iframe[data-testid="component-widget-iframe"], iframe[data-testid="widget-iframe"], [data-testid="site-editor"] iframe, [data-live-panel-id] iframe';

function findPreviewContainer(
  host: HTMLElement | null,
  targetId: string | undefined,
  selectedIds: readonly string[],
): HTMLElement | null {
  const doc = host?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (targetId) {
    return findContainerById(host, targetId) ?? findContainerById(doc, targetId);
  }
  for (const id of selectedIds) {
    const el = findContainerById(host, id) ?? findContainerById(doc, id);
    if (el && (el instanceof HTMLIFrameElement || el.querySelector(PREVIEW_IFRAME_SELECTOR) || el.hasAttribute("data-live-panel-id"))) {
      return el;
    }
  }
  const hostIframe = host?.querySelector<HTMLIFrameElement>(PREVIEW_IFRAME_SELECTOR);
  if (hostIframe) return hostIframe;
  const docIframe = doc?.querySelector<HTMLIFrameElement>(PREVIEW_IFRAME_SELECTOR);
  if (docIframe) return docIframe;
  if (selectedIds[0]) {
    return findContainerById(host, selectedIds[0]) ?? findContainerById(doc, selectedIds[0]);
  }
  return null;
}

export function performDomAction(
  el: Element,
  cmd: InteractPreviewCmd,
  win: Window | null,
  opts?: { allowResize?: boolean; useNativeSetter?: boolean },
): void {
  const scope = (el.ownerDocument?.defaultView ?? win) as (Window & typeof globalThis) | null;
  const HtmlEl = scope?.HTMLElement ?? HTMLElement;
  const HtmlInput = scope?.HTMLInputElement ?? HTMLInputElement;
  const HtmlTextArea = scope?.HTMLTextAreaElement ?? HTMLTextAreaElement;
  const MouseEv = scope?.MouseEvent ?? MouseEvent;
  const KeyboardEv = scope?.KeyboardEvent ?? KeyboardEvent;
  const Ev = scope?.Event ?? Event;
  if (opts?.allowResize && cmd.action === "resize" && el instanceof HtmlEl) {
    if (cmd.width !== undefined) el.style.width = `${cmd.width}px`;
    if (cmd.height !== undefined) el.style.height = `${cmd.height}px`;
    return;
  }
  const rect = typeof el.getBoundingClientRect === "function"
    ? el.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };
  const clientX = cmd.x ?? rect.left + rect.width / 2;
  const clientY = cmd.y ?? rect.top + rect.height / 2;

  if (cmd.action === "click") {
    el.dispatchEvent(new MouseEv("mousedown", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEv("mouseup", { bubbles: true, cancelable: true, clientX, clientY }));
    if (el instanceof HtmlEl && typeof el.click === "function") {
      el.click();
    } else {
      el.dispatchEvent(new MouseEv("click", { bubbles: true, cancelable: true, clientX, clientY }));
    }
    return;
  }

  if (cmd.action === "hover") {
    el.dispatchEvent(new MouseEv("mouseover", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEv("mouseenter", { bubbles: false, cancelable: false, clientX, clientY }));
    el.dispatchEvent(new MouseEv("mousemove", { bubbles: true, cancelable: true, clientX, clientY }));
    return;
  }

  if (cmd.action === "scroll") {
    const left = cmd.x ?? 0;
    const top = cmd.y ?? 0;
    if (el instanceof HtmlEl) {
      if (typeof el.scrollTo === "function") {
        try {
          el.scrollTo({ left, top });
        } catch {
          el.scrollLeft = left;
          el.scrollTop = top;
        }
      } else {
        el.scrollLeft = left;
        el.scrollTop = top;
      }
    }
    el.dispatchEvent(new Ev("scroll", { bubbles: true }));
    return;
  }

  if (cmd.action === "type") {
    const text = cmd.text ?? "";
    if (el instanceof HtmlEl && typeof el.focus === "function") el.focus();
    const isInput = el instanceof HtmlInput || el instanceof HtmlTextArea
      || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (isInput) {
      const field = el as HTMLInputElement | HTMLTextAreaElement;
      const proto = Object.getPrototypeOf(field);
      const desc = opts?.useNativeSetter !== false ? Object.getOwnPropertyDescriptor(proto, "value") : undefined;
      if (desc?.set) desc.set.call(field, text);
      else field.value = text;
      field.dispatchEvent(new Ev("input", { bubbles: true }));
      field.dispatchEvent(new Ev("change", { bubbles: true }));
    } else if (el instanceof HtmlEl && el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Ev("input", { bubbles: true }));
    }
    el.dispatchEvent(new KeyboardEv("keydown", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
    el.dispatchEvent(new KeyboardEv("keyup", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
  }
}

const DEFAULT_INTERACT_TIMEOUT_MS = 1500;
let interactSeq = 0;

function nextInteractCommandId(preferred?: string): string {
  const trimmed = preferred?.trim();
  if (trimmed && trimmed !== "macro") return trimmed;
  interactSeq += 1;
  return `pi_${Date.now().toString(36)}_${interactSeq}_${Math.random().toString(36).slice(2, 8)}`;
}

interface PreviewInteractAck {
  source?: unknown;
  type?: unknown;
  commandId?: unknown;
  ok?: unknown;
  tagName?: unknown;
  error?: unknown;
}

export interface PreviewInteractPayload {
  type: "stash:preview-interact";
  source?: "stash-host";
  commandId: string;
  channelId?: string;
  action: InteractPreviewCmd["action"];
  selector?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
}

export function postAndAwaitIframeAck(
  iframe: HTMLIFrameElement,
  payload: PreviewInteractPayload,
  win: Window | null,
  timeoutMs: number,
  targetId: string | undefined,
  opts?: {
    acceptTypes?: readonly string[];
    requireWidgetSource?: boolean;
    timeoutError?: string;
    readyError?: string;
    postError?: string;
  },
): Promise<ClientCommandResponse & { timedOut?: boolean }> {
  const targetWindow = iframe.contentWindow;
  if (!targetWindow || typeof targetWindow.postMessage !== "function" || !win) {
    return Promise.resolve({
      ok: false,
      error: opts?.readyError ?? "Preview iframe is not ready for interaction",
    });
  }
  const acceptTypes = opts?.acceptTypes ?? ["preview-interact-ack"];
  const requireWidgetSource = opts?.requireWidgetSource ?? true;

  return new Promise<ClientCommandResponse & { timedOut?: boolean }>((resolve) => {
    let settled = false;
    const cleanup = () => {
      win.removeEventListener("message", onMessage);
      clearTimeout(timer);
    };
    const finish = (res: ClientCommandResponse & { timedOut?: boolean }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as (PreviewInteractAck & { result?: unknown }) | null;
      if (!data || typeof data !== "object") return;
      if (typeof data.type !== "string" || !acceptTypes.includes(data.type)) return;
      if (requireWidgetSource && data.source !== "stash-widget") return;
      if (data.commandId !== payload.commandId) return;
      if (!ev.source || ev.source !== targetWindow) return;
      if (data.ok !== true) {
        finish({
          ok: false,
          error: typeof data.error === "string" && data.error.trim() ? data.error : "Preview interaction failed",
        });
        return;
      }
      finish({
        ok: true,
        result: data.result !== undefined
          ? data.result
          : {
            action: payload.action,
            targetId: targetId ?? null,
            selector: payload.selector ?? null,
            ...(typeof data.tagName === "string" ? { tagName: data.tagName } : requireWidgetSource ? { tagName: null } : {}),
            via: "iframe-postMessage",
          },
      });
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        timedOut: true,
        error: opts?.timeoutError ?? `Preview iframe did not acknowledge "${payload.action}" within ${timeoutMs}ms`,
      });
    }, timeoutMs);

    win.addEventListener("message", onMessage);
    try {
      targetWindow.postMessage(payload, "*");
    } catch (err) {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : (opts?.postError ?? "Failed to post interaction to preview iframe"),
      });
    }
  });
}

const resizeSeqByEl = new WeakMap<Element, number>();
const resizeSeqById = new Map<string, number>();

export async function interactWithPreview(
  host: HTMLElement | null,
  cmd: InteractPreviewCmd,
  opts?: {
    selectedIds?: readonly string[];
    resizeNode?: (id: string, width?: number, height?: number) => boolean;
    commandId?: string;
    timeoutMs?: number;
  },
): Promise<ClientCommandResponse> {
  const container = findPreviewContainer(host, cmd.targetId, opts?.selectedIds ?? []);
  const iframe = container
    ? container instanceof HTMLIFrameElement
      ? container
      : container.querySelector<HTMLIFrameElement>("iframe")
    : null;
  const win =
    host?.ownerDocument?.defaultView ??
    iframe?.ownerDocument?.defaultView ??
    (typeof window !== "undefined" ? window : null);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_INTERACT_TIMEOUT_MS;
  const commandId = nextInteractCommandId(opts?.commandId);
  const channelId = iframe?.dataset.stashChannel;

  if (cmd.action === "resize") {
    const canResizeDoc = Boolean(cmd.targetId && opts?.resizeNode && (cmd.width !== undefined || cmd.height !== undefined));
    if (!container && !canResizeDoc) {
      return { ok: false, error: "No matching preview mounted" };
    }
    if (iframe) {
      const seqEl: Element = iframe;
      const seqId = cmd.targetId;
      const nextSeq = Math.max(
        seqId ? (resizeSeqById.get(seqId) ?? 0) : 0,
        resizeSeqByEl.get(seqEl) ?? 0,
      ) + 1;
      if (seqId) resizeSeqById.set(seqId, nextSeq);
      resizeSeqByEl.set(seqEl, nextSeq);
      const ack = await postAndAwaitIframeAck(
        iframe,
        {
          type: "stash:preview-interact",
          commandId,
          ...(channelId ? { channelId } : {}),
          action: "resize",
          selector: cmd.selector,
          width: cmd.width,
          height: cmd.height,
        },
        win,
        timeoutMs,
        cmd.targetId,
      );
      if (!ack.ok) return ack;
      if ((seqId !== undefined && resizeSeqById.get(seqId) !== nextSeq) || resizeSeqByEl.get(seqEl) !== nextSeq) {
        return { ok: false, error: "Superseded by a newer resize request" };
      }
      const docResized = canResizeDoc ? opts!.resizeNode!(cmd.targetId!, cmd.width, cmd.height) : false;
      if (!docResized) {
        if (cmd.width !== undefined) iframe.style.width = `${cmd.width}px`;
        if (cmd.height !== undefined) iframe.style.height = `${cmd.height}px`;
      }
      const ackResult = (ack.result && typeof ack.result === "object" ? ack.result : {}) as Record<string, unknown>;
      return {
        ok: true,
        result: {
          ...ackResult,
          action: "resize",
          targetId: cmd.targetId ?? null,
          width: cmd.width ?? null,
          height: cmd.height ?? null,
          docResized,
          hasIframe: true,
        },
      };
    }
    const docResized = canResizeDoc ? opts!.resizeNode!(cmd.targetId!, cmd.width, cmd.height) : false;
    if (!container && !docResized) {
      return { ok: false, error: "No matching preview mounted" };
    }
    if (container && !docResized) {
      if (cmd.width !== undefined) container.style.width = `${cmd.width}px`;
      if (cmd.height !== undefined) container.style.height = `${cmd.height}px`;
    }
    return {
      ok: true,
      result: {
        action: "resize",
        targetId: cmd.targetId ?? null,
        width: cmd.width ?? null,
        height: cmd.height ?? null,
        docResized,
        hasIframe: false,
      },
    };
  }

  if (!container && !iframe) {
    return { ok: false, error: "No matching preview mounted" };
  }

  if (iframe) {
    const sandboxAttr = iframe.getAttribute("sandbox");
    const isOpaqueSandbox = sandboxAttr !== null && !/\ballow-same-origin\b/i.test(sandboxAttr);

    if (!isOpaqueSandbox) {
      let selectorError: string | null = null;
      try {
        const idoc = iframe.contentDocument;
        if (idoc && idoc.body && idoc.body.childElementCount > 0) {
          let target: Element | null = null;
          if (cmd.selector) {
            try {
              target = idoc.querySelector(cmd.selector);
            } catch (err) {
              selectorError = `Invalid selector: ${err instanceof Error ? err.message : String(err)}`;
            }
          } else if (cmd.x !== undefined && cmd.y !== undefined && typeof idoc.elementFromPoint === "function") {
            target = idoc.elementFromPoint(cmd.x, cmd.y) ?? idoc.body;
          } else {
            target = idoc.body;
          }
          if (selectorError) return { ok: false, error: selectorError };
          if (target) {
            performDomAction(target, cmd, idoc.defaultView);
            if (cmd.action === "scroll" && typeof iframe.contentWindow?.scrollTo === "function") {
              try {
                iframe.contentWindow.scrollTo(cmd.x ?? 0, cmd.y ?? 0);
              } catch {
                // Ignore in jsdom if scrollTo is unimplemented.
              }
            }
            return {
              ok: true,
              result: {
                action: cmd.action,
                targetId: cmd.targetId ?? null,
                selector: cmd.selector ?? null,
                tagName: target.tagName,
                via: "iframe-dom",
              },
            };
          }
        }
      } catch {
        // Cross-origin iframe; fall through to verified postMessage below.
      }
    }

    return postAndAwaitIframeAck(
      iframe,
      {
        type: "stash:preview-interact",
        commandId,
        ...(channelId ? { channelId } : {}),
        action: cmd.action,
        selector: cmd.selector,
        x: cmd.x,
        y: cmd.y,
        text: cmd.text,
      },
      win,
      timeoutMs,
      cmd.targetId,
    );
  }

  let target: Element | null = container;
  if (cmd.selector && container) {
    try {
      target = container.querySelector(cmd.selector);
    } catch (err) {
      return { ok: false, error: `Invalid selector: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!target) return { ok: false, error: `Selector "${cmd.selector}" not found in preview` };
  }
  if (!target) return { ok: false, error: "No matching preview mounted" };
  performDomAction(target, cmd, host?.ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null));
  return {
    ok: true,
    result: {
      action: cmd.action,
      targetId: cmd.targetId ?? null,
      selector: cmd.selector ?? null,
      tagName: target.tagName,
      via: "dom",
    },
  };
}
