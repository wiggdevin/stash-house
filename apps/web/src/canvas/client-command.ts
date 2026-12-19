"use client";
import type { ClientCommand } from "@stash/schema";
import type { ClientCommandResponse } from "./chrome-config";

type InteractPreviewCmd = Extract<ClientCommand, { type: "interact_preview" }>;

function escapeAttr(value: string): string {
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
    if (el && (el instanceof HTMLIFrameElement || el.querySelector("iframe") || el.hasAttribute("data-live-panel-id"))) {
      return el;
    }
  }
  const hostIframe = host?.querySelector<HTMLIFrameElement>("iframe");
  if (hostIframe) return hostIframe;
  const docIframe = doc?.querySelector<HTMLIFrameElement>(
    '[data-testid="site-editor"] iframe, [data-live-panel-id] iframe, [data-node-id] iframe, iframe',
  );
  if (docIframe) return docIframe;
  if (selectedIds[0]) {
    return findContainerById(host, selectedIds[0]) ?? findContainerById(doc, selectedIds[0]);
  }
  return null;
}

function performDomAction(
  el: Element,
  cmd: InteractPreviewCmd,
  win: Window | null,
): void {
  const scope = win as (Window & typeof globalThis) | null;
  const MouseEv = scope?.MouseEvent ?? MouseEvent;
  const KeyboardEv = scope?.KeyboardEvent ?? KeyboardEvent;
  const Ev = scope?.Event ?? Event;
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const clientX = cmd.x ?? rect.left + rect.width / 2;
  const clientY = cmd.y ?? rect.top + rect.height / 2;

  if (cmd.action === "click") {
    el.dispatchEvent(new MouseEv("mousedown", { bubbles: true, cancelable: true, clientX, clientY }));
    el.dispatchEvent(new MouseEv("mouseup", { bubbles: true, cancelable: true, clientX, clientY }));
    if (el instanceof HTMLElement && typeof el.click === "function") {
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
    if (el instanceof HTMLElement) {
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
    if (el instanceof HTMLElement && typeof el.focus === "function") el.focus();
    const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (isInput) {
      const field = el as HTMLInputElement | HTMLTextAreaElement;
      const proto = Object.getPrototypeOf(field);
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc?.set) desc.set.call(field, text);
      else field.value = text;
      field.dispatchEvent(new Ev("input", { bubbles: true }));
      field.dispatchEvent(new Ev("change", { bubbles: true }));
    } else if (el instanceof HTMLElement && el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Ev("input", { bubbles: true }));
    }
    el.dispatchEvent(new KeyboardEv("keydown", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
    el.dispatchEvent(new KeyboardEv("keyup", { bubbles: true, key: text.slice(-1) || "Unidentified" }));
  }
}

export function interactWithPreview(
  host: HTMLElement | null,
  cmd: InteractPreviewCmd,
  opts?: {
    selectedIds?: readonly string[];
    resizeNode?: (id: string, width?: number, height?: number) => boolean;
    commandId?: string;
  },
): ClientCommandResponse {
  const container = findPreviewContainer(host, cmd.targetId, opts?.selectedIds ?? []);
  const iframe = container
    ? container instanceof HTMLIFrameElement
      ? container
      : container.querySelector<HTMLIFrameElement>("iframe")
    : null;

  if (cmd.action === "resize") {
    let docResized = false;
    if (cmd.targetId && opts?.resizeNode && (cmd.width !== undefined || cmd.height !== undefined)) {
      docResized = opts.resizeNode(cmd.targetId, cmd.width, cmd.height);
    }
    if (!container && !docResized) {
      return { ok: false, error: cmd.targetId ? `Preview not found for ${cmd.targetId}` : "No active preview found on canvas" };
    }
    if (iframe) {
      if (!docResized) {
        if (cmd.width !== undefined) iframe.style.width = `${cmd.width}px`;
        if (cmd.height !== undefined) iframe.style.height = `${cmd.height}px`;
      }
      try {
        iframe.contentWindow?.postMessage(
          { type: "stash:preview-interact", commandId: opts?.commandId, action: "resize", width: cmd.width, height: cmd.height },
          "*",
        );
      } catch {
        // Ignore cross-origin postMessage failures.
      }
    } else if (container && !docResized) {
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
        hasIframe: !!iframe,
      },
    };
  }

  if (!container && !iframe) {
    return { ok: false, error: cmd.targetId ? `Preview not found for ${cmd.targetId}` : "No active preview found on canvas" };
  }

  if (iframe) {
    let domActed = false;
    let selectorError: string | null = null;
    try {
      const idoc = iframe.contentDocument;
      if (idoc && idoc.body) {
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
          domActed = true;
        }
      }
    } catch {
      // Cross-origin iframe; fall back to postMessage below.
    }

    let posted = false;
    try {
      if (iframe.contentWindow && typeof iframe.contentWindow.postMessage === "function") {
        iframe.contentWindow.postMessage(
          {
            type: "stash:preview-interact",
            commandId: opts?.commandId,
            action: cmd.action,
            selector: cmd.selector,
            x: cmd.x,
            y: cmd.y,
            text: cmd.text,
          },
          "*",
        );
        posted = true;
      }
    } catch {
      // Ignore postMessage failure.
    }

    if (!domActed && !posted) {
      return { ok: false, error: cmd.selector ? `Selector "${cmd.selector}" not found in preview` : "Unable to interact with preview iframe" };
    }
    return {
      ok: true,
      result: {
        action: cmd.action,
        targetId: cmd.targetId ?? null,
        selector: cmd.selector ?? null,
        via: domActed ? "iframe-dom" : "iframe-postMessage",
      },
    };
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
  if (!target) return { ok: false, error: "Preview element not found" };
  performDomAction(target, cmd, host?.ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null));
  return {
    ok: true,
    result: {
      action: cmd.action,
      targetId: cmd.targetId ?? null,
      selector: cmd.selector ?? null,
      via: "dom",
    },
  };
}
