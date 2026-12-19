import { expect } from "vitest";
import type { z } from "zod";

export const ok = (s: z.ZodTypeAny, v: unknown, msg?: string) => expect(s.safeParse(v).success, msg).toBe(true);
export const bad = (s: z.ZodTypeAny, v: unknown, msg?: string) => expect(s.safeParse(v).success, msg).toBe(false);
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export const placed = (extra: Record<string, unknown> = {}) => ({
  id: "n1", name: "n", orderIndex: "a0", parentId: null as string | null,
  left: 0, top: 0, width: 100, height: 100, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false,
  ...extra,
});
export const itemNode = (extra: Record<string, unknown> = {}) => placed({
  type: "item", itemId: "item-synthetic-1", itemKind: "image", part: null, display: "card",
  cache: { title: "Synthetic", cover: null, width: 100, height: 100 }, ...extra,
});
export const layerNode = (extra: Record<string, unknown> = {}) => placed({
  id: "l1", type: "layer", parentId: "f1", itemId: "item-synthetic-1", itemKind: "image", part: null,
  media: { root: "library", path: "synthetic/a.png" }, mediaKind: "image", fit: "cover", role: null, ...extra,
});
export const approved = { provider: "mock" as const, model: "m", resolution: null, quality: null, aspect: "1:1", sourceCount: 0, credits: 1 };
