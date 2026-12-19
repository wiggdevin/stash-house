"use client";
import { useEffect, useState } from "react";

export function canvasIdFromPath(path: string): string | null {
  const m = /^\/canvas\/([^/?#]+)/.exec(path);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

export function useTrayCanvasId(given?: string): string | null {
  const [fromPath, setFromPath] = useState<string | null>(null);
  useEffect(() => { if (!given) setFromPath(canvasIdFromPath(window.location.pathname)); }, [given]);
  return given ?? fromPath;
}
