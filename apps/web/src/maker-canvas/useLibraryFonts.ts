"use client";
import { appPath } from "@stash/schema";
/** Library fonts for text nodes: the @font-face list (GET /api/fonts) and the families' names for the picker. */
import { fontFaceRules } from "@/maker/node-css";
import { FontsResponseSchema, ItemsPageSchema, type FontFace } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

export interface FontChoice {
  itemId: string;
  name: string;
}

async function getFonts(): Promise<FontFace[]> {
  const res = await fetch(appPath("/api/fonts"));
  if (!res.ok) throw new Error(`GET /api/fonts failed: ${res.status}`);
  return FontsResponseSchema.parse(await res.json()).fonts;
}

async function getFamilyNames(): Promise<Map<string, string>> {
  const res = await fetch(appPath("/api/items?kind=font-family&limit=200"));
  if (!res.ok) throw new Error(`GET /api/items failed: ${res.status}`);
  const page = ItemsPageSchema.parse(await res.json());
  return new Map(page.items.map((s) => [s.id, s.title]));
}

export function useLibraryFonts(enabled = true) {
  const faces = useQuery({ queryKey: ["maker-fonts"], queryFn: getFonts, enabled, staleTime: 5 * 60_000, retry: 1 });
  const names = useQuery({ queryKey: ["maker-font-names"], queryFn: getFamilyNames, enabled, staleTime: 5 * 60_000, retry: 1 });
  const css = useMemo(() => fontFaceRules(faces.data ?? []), [faces.data]);
  const choices = useMemo<FontChoice[]>(() => {
    const seen = new Map<string, string>();
    for (const f of faces.data ?? []) if (!seen.has(f.itemId)) seen.set(f.itemId, names.data?.get(f.itemId) ?? f.itemId);
    return [...seen].map(([itemId, name]) => ({ itemId, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [faces.data, names.data]);
  return { css, choices, loading: faces.isLoading, error: faces.isError ? "Library fonts could not load" : null };
}
