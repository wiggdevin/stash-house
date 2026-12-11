/**
 * Selection scope (W1-D, owner: Agent-A). One pure, structural read of the canvas selection: no item or media lookups,
 * no writes. It keeps three things apart:
 *   (a) `selected`: what the person explicitly selected and is still on the canvas (stale ids go to `dropped`);
 *   (b) `frame`: the frame the talk is about: the one selected frame, else the one frame of the selected layers, else
 *       the frame of a pinned panel the caller names. Reaching a frame through a child or a panel is context only;
 *   (c) `editable`: what the selection lets an agent edit in place, besides its own nodes. That is every unlocked
 *       selected node (today's rule), plus the unlocked direct layers of a selected, unlocked frame that can grant
 *       (`frameGrantable`: visible, not a site page view, not a built site). The server resolves those frames once at
 *       send time (`grantFrameIds`) and the MCP server checks each edit with `frameScopeGrant` against that list.
 * The server focus (apps/web agent-server/inspiration.ts) and the chat chip (agent-ui) read it through `focusScope`. Media-source checks
 * and placement checks keep their own rules.
 */
import type * as Y from "yjs";
import { isNativeNodeType, SCOPE_FRAMES_MAX, type AgentFocusScope } from "@stash/schema";
import { docInternals, frameChildIds, getLivePanel, isSitePageView } from "./ops.ts";

const { get } = docInternals;
type Json = Record<string, any>;

export type FrameVia = "selected" | "child" | "panel";

export interface SelectionScope {
  /** (a) The selected ids still on the canvas, in selection order, without repeats. */
  selected: string[];
  /** Selected ids that are no longer on the canvas. */
  dropped: string[];
  /** The selected ids that are frames. */
  frames: string[];
  /** (b) The frame the talk is about, and how it was reached; null with no frame or with several selected frames. */
  frame: { id: string; via: FrameVia } | null;
  /** (c) Ids the selection lets an agent edit in place (move, resize, style, link), besides the agent's own nodes. */
  editable: string[];
}

/** A frame as the chip and the model see it (structural fields only). */
export interface FrameSummary {
  id: string;
  name: string;
  makeType: string;
  makeId: string | null;
  locked: boolean;
  /** Direct layers (text, image, shape, swatch). */
  layers: number;
  layerIds: string[];
  /** Storyboard shot fields, when the frame has any. */
  shot?: { caption?: string; type?: string; camera?: string; durationS?: number; transition?: string };
}

const nodeOf = (doc: Y.Doc, id: string): Json | undefined => get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
const frameOf = (doc: Y.Doc, id: string | null | undefined): Json | null => {
  const n = id ? get<Json>(doc, "artboards", id) : undefined;
  return n?.type === "frame" ? n : null;
};

/**
 * A frame whose direct layers an explicit selection can open to in-place edits: a live frame that is visible, not a
 * site page view and not a built site (a site frame with a make; its Built and Source tabs are local view state, so
 * both are out). A lock is checked at edit time.
 */
export function frameGrantable(f: { readonly [k: string]: unknown } | null | undefined): boolean {
  return !!f && f.type === "frame" && f.visible !== false && !isSitePageView(f) && !(f.makeType === "site" && typeof f.makeId === "string");
}

/**
 * The frames a selection grants, resolved once when the message is sent, from the server's read of the canvas: the
 * explicitly selected ids that are live, grantable frames (no repeats). A frame reached through a child or a panel is
 * not in it; a frame missing at send stays out even if it comes back during the run.
 */
export function grantFrameIds(doc: Y.Doc, selected: readonly string[]): string[] {
  return [...new Set(selected)].filter((id) => frameGrantable(frameOf(doc, id)));
}

/**
 * True when node `id` is an unlocked direct layer of a frame in `grants` (the run's send-time list) and that frame is
 * still live, unlocked and grantable. A grandchild, a non-layer node and a locked node get nothing.
 */
export function frameScopeGrant(doc: Y.Doc, id: string, grants: readonly string[]): boolean {
  const n = get<Json>(doc, "artboards", id);
  if (!n || n.locked === true || !isNativeNodeType(n.type)) return false;
  const f = frameOf(doc, n.parentId);
  return !!f && grants.includes(f.id) && f.locked !== true && frameGrantable(f);
}

/** The selection's scope; `pinnedPanelId` names a selected pinned panel whose target frame is context. */
export function resolveSelectionScope(doc: Y.Doc, ids: readonly string[], opts: { pinnedPanelId?: string | null } = {}): SelectionScope {
  const selected: string[] = [];
  const dropped: string[] = [];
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

  const editable = new Set(selected.filter((id) => nodeOf(doc, id)?.locked !== true));
  const grants = grantFrameIds(doc, selected);
  for (const f of grants) for (const c of frameChildIds(doc, f)) if (frameScopeGrant(doc, c, grants)) editable.add(c);
  return { selected, dropped, frames, frame, editable: [...editable] };
}

/** A frame's name, make, layers and shot fields; null when `id` is not a frame. */
export function frameSummary(doc: Y.Doc, id: string): FrameSummary | null {
  const f = frameOf(doc, id);
  if (!f) return null;
  const layerIds = frameChildIds(doc, id);
  const shot = {
    ...(typeof f.shotCaption === "string" ? { caption: f.shotCaption } : {}),
    ...(typeof f.shotType === "string" ? { type: f.shotType } : {}),
    ...(typeof f.shotCamera === "string" ? { camera: f.shotCamera } : {}),
    ...(typeof f.shotDurationS === "number" ? { durationS: f.shotDurationS } : {}),
    ...(typeof f.shotTransition === "string" ? { transition: f.shotTransition } : {}),
  };
  return {
    id,
    name: typeof f.name === "string" ? f.name : "",
    makeType: String(f.makeType),
    makeId: typeof f.makeId === "string" ? f.makeId : null,
    locked: f.locked === true,
    layers: layerIds.length,
    layerIds,
    ...(Object.keys(shot).length ? { shot } : {}),
  };
}

/** Longest frame name the chip carries (the schema allows 200). */
export const SCOPE_NAME_MAX = 80;

/**
 * The chip's and the server's view of a selection (`AgentFocusScope`); null when nothing selected is still on the
 * canvas, so stale ids alone fall back to the canvas case. A single selected pinned panel names its frame as context
 * (the same rule as the chat panels' `chatFrameId`).
 *   via "selected": the selected frames (up to SCOPE_FRAMES_MAX listed); `others` counts the other selected nodes,
 *     not counting layers of those frames.
 *   via "child": the one context frame; `inside` counts the selected layers of it, `others` the selected nodes
 *     outside it (a root card beside a layer is not "inside the frame").
 *   via "panel": the one context frame; `others` counts every selected node.
 *   via null: no frame relates (cards, root nodes, layers of several frames); `others` counts every selected node.
 */
export function focusScope(doc: Y.Doc, ids: readonly string[]): AgentFocusScope | null {
  // The single-panel candidate comes from the live, de-duplicated selection: a stale or repeated id beside it changes nothing.
  const live = resolveSelectionScope(doc, ids).selected;
  const only = live.length === 1 ? live[0]! : null;
  const s = resolveSelectionScope(doc, ids, { pinnedPanelId: only && getLivePanel(doc, only) ? only : null });
  if (!s.selected.length) return null;
  const frameIds = s.frames.length ? s.frames : s.frame ? [s.frame.id] : [];
  const frames = frameIds.slice(0, SCOPE_FRAMES_MAX).map((id) => {
    const f = frameSummary(doc, id)!;
    const name = f.name.length > SCOPE_NAME_MAX ? `${f.name.slice(0, SCOPE_NAME_MAX)}…` : f.name;
    return { id, name, makeType: f.makeType, layers: f.layers };
  });
  const via = s.frames.length ? "selected" : (s.frame?.via ?? null);
  const inFrames = new Set(s.frames.flatMap((f) => frameChildIds(doc, f)));
  if (via === "child") {
    const kids = new Set(frameChildIds(doc, s.frame!.id));
    const inside = s.selected.filter((id) => kids.has(id)).length;
    return { frames, frameCount: frameIds.length, via, others: s.selected.length - inside, inside };
  }
  const others = via === "selected" ? s.selected.filter((id) => !s.frames.includes(id) && !inFrames.has(id)).length : s.selected.length;
  return { frames, frameCount: frameIds.length, via, others };
}
