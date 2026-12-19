import type * as Y from "yjs";
import { isNativeNodeType, SCOPE_FRAMES_MAX, type AgentFocusScope } from "@stash/schema";
import { docInternals, frameChildIds, getLivePanel, isSitePageView } from "./ops.ts";

const { get } = docInternals;
type Json = Record<string, any>;
export type FrameVia = "selected" | "child" | "panel";
export interface SelectionScope { selected: string[]; dropped: string[]; frames: string[]; frame: { id: string; via: FrameVia } | null; editable: string[] }
export interface FrameSummary {
  id: string; name: string; makeType: string; makeId: string | null; locked: boolean; layers: number; layerIds: string[];
  shot?: { caption?: string; type?: string; camera?: string; durationS?: number; transition?: string };
}
const SCOPE_NAME_MAX = 80;
const nodeOf = (doc: Y.Doc, id: string): Json | undefined => get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
const frameOf = (doc: Y.Doc, id: string | null | undefined): Json | null => { const n = id ? get<Json>(doc, "artboards", id) : undefined; return n?.type === "frame" ? n : null; };
const frameGrantable = (f: { readonly [k: string]: unknown } | null | undefined): boolean =>
  !!f && f.type === "frame" && f.visible !== false && !isSitePageView(f) && !(f.makeType === "site" && typeof f.makeId === "string");
export const grantFrameIds = (doc: Y.Doc, selected: readonly string[]): string[] => [...new Set(selected)].filter((id) => frameGrantable(frameOf(doc, id)));
export function frameScopeGrant(doc: Y.Doc, id: string, grants: readonly string[]): boolean {
  const n = get<Json>(doc, "artboards", id);
  if (!n || n.locked === true || !isNativeNodeType(n.type)) return false;
  const f = frameOf(doc, n.parentId);
  return !!f && grants.includes(f.id) && f.locked !== true && frameGrantable(f);
}
export function resolveSelectionScope(doc: Y.Doc, ids: readonly string[], opts: { pinnedPanelId?: string | null } = {}): SelectionScope {
  const selected: string[] = [], dropped: string[] = [];
  for (const id of new Set(ids)) (nodeOf(doc, id) ? selected : dropped).push(id);
  const frames = selected.filter((id) => frameOf(doc, id));
  let frame: SelectionScope["frame"] = null;
  if (frames.length === 1) frame = { id: frames[0]!, via: "selected" };
  else if (!frames.length) {
    const parents = new Set(selected.map((id) => get<Json>(doc, "artboards", id)).filter((n) => n && isNativeNodeType(n.type) && frameOf(doc, n.parentId)).map((n) => n!.parentId as string));
    if (parents.size === 1) frame = { id: [...parents][0]!, via: "child" };
    else if (!parents.size && opts.pinnedPanelId && selected.includes(opts.pinnedPanelId)) {
      const target = getLivePanel(doc, opts.pinnedPanelId)?.targetIds[0];
      if (target && frameOf(doc, target)) frame = { id: target, via: "panel" };
    }
  }
  const editable = new Set(selected.filter((id) => nodeOf(doc, id)?.locked !== true)), grants = grantFrameIds(doc, selected);
  for (const f of grants) for (const c of frameChildIds(doc, f)) if (frameScopeGrant(doc, c, grants)) editable.add(c);
  return { selected, dropped, frames, frame, editable: [...editable] };
}
const SHOT_MAP = [["shotCaption", "caption", "string"], ["shotType", "type", "string"], ["shotCamera", "camera", "string"], ["shotDurationS", "durationS", "number"], ["shotTransition", "transition", "string"]] as const;
export function frameSummary(doc: Y.Doc, id: string): FrameSummary | null {
  const f = frameOf(doc, id);
  if (!f) return null;
  const layerIds = frameChildIds(doc, id);
  const shot = Object.fromEntries(SHOT_MAP.flatMap(([src, dst, typ]) => (typeof f[src] === typ ? [[dst, f[src]]] : [])));
  return { id, name: typeof f.name === "string" ? f.name : "", makeType: String(f.makeType), makeId: typeof f.makeId === "string" ? f.makeId : null, locked: f.locked === true, layers: layerIds.length, layerIds, ...(Object.keys(shot).length ? { shot } : {}) };
}
export function focusScope(doc: Y.Doc, ids: readonly string[]): AgentFocusScope | null {
  const live = [...new Set(ids)].filter((id) => nodeOf(doc, id));
  if (!live.length) return null;
  const s = resolveSelectionScope(doc, live, { pinnedPanelId: live.length === 1 && getLivePanel(doc, live[0]!) ? live[0]! : null });
  const frameIds = s.frames.length ? s.frames : s.frame ? [s.frame.id] : [];
  const frames = frameIds.slice(0, SCOPE_FRAMES_MAX).map((id) => {
    const f = frameSummary(doc, id)!;
    return { id, name: f.name.length > SCOPE_NAME_MAX ? `${f.name.slice(0, SCOPE_NAME_MAX)}…` : f.name, makeType: f.makeType, layers: f.layers };
  });
  const via = s.frames.length ? "selected" : (s.frame?.via ?? null);
  if (via === "child") {
    const kids = new Set(frameChildIds(doc, s.frame!.id)), inside = s.selected.filter((id) => kids.has(id)).length;
    return { frames, frameCount: frameIds.length, via, others: s.selected.length - inside, inside };
  }
  const inFrames = new Set(s.frames.flatMap((f) => frameChildIds(doc, f)));
  return { frames, frameCount: frameIds.length, via, others: via === "selected" ? s.selected.filter((id) => !s.frames.includes(id) && !inFrames.has(id)).length : s.selected.length };
}
