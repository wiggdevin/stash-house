import type { ComponentType } from "react";
import type { CanvasItemNode, ItemKind, ItemOfKind, ItemSummary, StashItem } from "@stash/schema";

export type TileSize = "small" | "medium" | "large";
export interface CardProps { summary: ItemSummary; size: TileSize; inView: boolean; }
export interface DetailProps<K extends ItemKind = ItemKind> { item: ItemOfKind<K>; part?: string | null; onPartChange?: (part: string | null) => void; }
export interface SheetProps<K extends ItemKind = ItemKind> { item: ItemOfKind<K>; node: CanvasItemNode; screenWidth: number; onViewChange: (view: Record<`view${string}`, unknown>) => boolean | void; }
export interface KindRenderer<K extends ItemKind = ItemKind> { kind: K; label: string; Card: ComponentType<CardProps>; Detail: ComponentType<DetailProps<K>>; Sheet: ComponentType<SheetProps<K>>; }
export type KindRegistry = { [K in ItemKind]: KindRenderer<K> };
export type { StashItem };
