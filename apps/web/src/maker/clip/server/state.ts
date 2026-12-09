import { findItem } from "@/library/server/catalog";
import type { StoreScope } from "@stash/schema";
/** Clip make state (Maker-E): the make, its timeline (make.spec.timeline), resolved sources, job and newest MP4. */
import { getStore, latestRenderJob, MakeStore } from "@stash/data";
import { ClipTimelineSchema, clipSourceKey, mediaUrl, type ClipStateResponse, type ClipTimeline, type Make } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { resolveClipSource, type ResolvedClipSource } from "./sources";

const MAKE_ID_RE = /^m_[0-9a-f]{32}$/;

export const makeStore = (storeScope: StoreScope) => new MakeStore(getStore(storeScope));

/** The clip make, or a 404/422 AgentHttpError. */
export function loadClipMake(storeScope: StoreScope, makeId: string): Make {
  if (!MAKE_ID_RE.test(makeId)) throw new AgentHttpError(404, "make not found");
  const make = makeStore(storeScope).get(makeId);
  if (!make) throw new AgentHttpError(404, "make not found");
  if (make.makeType !== "clip") throw new AgentHttpError(422, `this make is a ${make.makeType}, not a clip`);
  return make;
}

/** The stored timeline, or null when none was saved yet (or a stored one no longer parses). */
export function timelineOf(make: Make): ClipTimeline | null {
  const raw = make.spec?.timeline;
  if (raw === undefined) return null;
  const parsed = ClipTimelineSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function newestMp4(make: Make): ClipStateResponse["output"] {
  const out = [...make.outputs].reverse().find((o) => o.kind === "mp4");
  return out ? { ...out, url: mediaUrl(out.media) } : null;
}

export interface ResolvedSources {
  sources: ClipStateResponse["sources"];
  problems: ClipStateResponse["problems"];
  /** Files per segment, in order (undefined where a problem was reported). */
  files: (ResolvedClipSource | undefined)[];
}

export function resolveSources(storeScope: StoreScope,t: ClipTimeline | null): ResolvedSources {
  const out: ResolvedSources = { sources: {}, problems: [], files: [] };
  const seen = new Map<string, ResolvedClipSource | string>();
  for (const s of t?.segments ?? []) {
    const part = s.part ?? null;
    const key = clipSourceKey(s);
    if (!seen.has(key)) seen.set(key, resolveClipSource(s.itemId, part, id=>findItem(id,getStore(storeScope)),getStore(storeScope)));
    const r = seen.get(key)!;
    if (typeof r === "string") {
      if (!out.problems.some((p) => p.itemId === s.itemId && p.part === part)) out.problems.push({ itemId: s.itemId, part, reason: r });
      out.files.push(undefined);
    } else {
      out.sources[key] = r.source;
      out.files.push(r);
    }
  }
  return out;
}

export function clipState(storeScope: StoreScope, make: Make): ClipStateResponse {
  const timeline = timelineOf(make);
  const { sources, problems } = resolveSources(storeScope,timeline);
  return {
    make: { id: make.id, title: make.title, rev: make.rev, canvasId: make.canvasId, frameId: make.frameId, makeType: make.makeType },
    timeline,
    sources,
    problems,
    job: latestRenderJob(getStore(storeScope), make.id),
    output: newestMp4(make),
  };
}
