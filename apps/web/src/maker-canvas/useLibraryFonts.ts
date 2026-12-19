"use client";
import { appPath, FontsResponseSchema, ItemsPageSchema } from "@stash/schema";
import { fontFaceRules } from "@/maker/node-css";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

export interface FontChoice { itemId: string; name: string }

async function getJson(url: string, label: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${label} failed: ${res.status}`);
  return res.json();
}

export function useLibraryFonts(enabled = true) {
  const faces = useQuery({ queryKey: ["maker-fonts"], queryFn: async () => FontsResponseSchema.parse(await getJson(appPath("/api/fonts"), "fonts")).fonts, enabled, staleTime: 5 * 60_000, retry: 1 });
  const names = useQuery({ queryKey: ["maker-font-names"], queryFn: async () => new Map(ItemsPageSchema.parse(await getJson(appPath("/api/items?kind=font-family&limit=200"), "font items")).items.map((s) => [s.id, s.title])), enabled, staleTime: 5 * 60_000, retry: 1 });
  const css = useMemo(() => fontFaceRules(faces.data ?? []), [faces.data]);
  const choices = useMemo<FontChoice[]>(() => {
    const seen = new Map<string, string>();
    for (const f of faces.data ?? []) if (!seen.has(f.itemId)) seen.set(f.itemId, names.data?.get(f.itemId) ?? f.itemId);
    return [...seen].map(([itemId, name]) => ({ itemId, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [faces.data, names.data]);
  return { css, choices, loading: faces.isLoading, error: faces.isError ? "Library fonts could not load" : null };
}
