import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { Board, ItemSummary } from "@stash/schema";

export const qc = (staleTime?: number) => new QueryClient({ defaultOptions: { queries: { retry: false, ...(staleTime ? { staleTime } : {}) }, mutations: { retry: false } } });
export const wrap = (node: ReactNode, client = qc()) => <QueryClientProvider client={client}>{node}</QueryClientProvider>;
export const makeBoard = (id: string, title: string, extra: Partial<Board> = {}): Board => ({
  id, slug: id, title, description: null, cover: null, origin: "user", parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null, ...extra,
});
export const makeSummary = (id: string, extra: Partial<ItemSummary> = {}): ItemSummary => ({
  id, kind: "image", title: `Tile ${id}`, summary: null, tags: [], colors: [], boards: [], cover: null, playable: null,
  source: "example", sourceUrl: null, packetType: null, assetCount: 0, typefaces: [], hasPrompt: false, commercialUse: false, origin: "library", ...extra,
});
