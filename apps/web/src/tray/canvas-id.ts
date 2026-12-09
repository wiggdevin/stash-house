"use client";
/**
 * The canvas id for picks. The host passes it when it can (integrator request); until then the tray reads it from
 * the /canvas/<id> path. Outside a canvas route there is none, and the tray hides picks.
 */
import { useEffect, useState } from "react";

export function canvasIdFromPath(path: string): string | null {
  const m = /^\/canvas\/([^/?#]+)/.exec(path);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}

export function useTrayCanvasId(given?: string): string | null {
  const [fromPath, setFromPath] = useState<string | null>(null);
  useEffect(() => {
    if (!given) setFromPath(canvasIdFromPath(window.location.pathname));
  }, [given]);
  return given ?? fromPath;
}
