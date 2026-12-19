"use client";
import { useCallback } from "react";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { previewUrl } from "./client";
import { getActivePreview, postHighlights, registerActiveFrame, registerView, sameTarget, useActivePreview, type PreviewTarget } from "./interact";
import { getSiteSelection } from "./selection-store";

function focusFrame(el: HTMLIFrameElement) {
  if (document.activeElement === el) el.blur();
  el.focus(); el.contentWindow?.focus();
}

export function CanvasPreview({ target, file, title, width, height, testid }: { target: PreviewTarget; file: string; title: string; width: number; height: number; testid: string }) {
  const active = useActivePreview();
  const on = !!active && sameTarget(active, target), gen = on ? active.gen : 0;
  const { canvasId, frameId, makeId, page, rev, device } = target;
  const viewId = `${frameId}:${device}`;
  const ref = useCallback((el: HTMLIFrameElement | null) => {
    registerView(viewId, el ? { canvasId, frameId, makeId, page, rev, device, el } : null);
    if (on) registerActiveFrame(gen, el);
    if (on && el) focusFrame(el);
  }, [viewId, canvasId, frameId, makeId, page, rev, device, on, gen]);
  return (
    <ScopedIframe
      key={`${makeId}:${page}:${rev}:${gen}`} ref={ref} data-testid={testid} data-interact={on || undefined}
      src={previewUrl(makeId, rev, file)} title={on ? `${title}, interacting. Escape to leave.` : title}
      sandbox="allow-scripts" referrerPolicy="no-referrer" tabIndex={on ? 0 : -1} inert={!on} aria-hidden={on ? undefined : "true"}
      onLoad={(e) => {
        const el = e.currentTarget;
        postHighlights(getSiteSelection(), el);
        if (on && getActivePreview()?.gen === gen && document.activeElement === el) focusFrame(el);
      }}
      className="absolute top-0 left-0 block border-0" style={{ width, height, pointerEvents: on ? "auto" : "none" }}
    />
  );
}
