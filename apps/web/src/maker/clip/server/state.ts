import { getStore, latestRenderJob, MakeStore } from "@stash/data";
import { clipSourceKey, ClipTimelineSchema, MakeIdSchema, mediaUrl, type ClipStateResponse, type ClipTimeline, type Make, type StoreScope } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { findItem } from "@/library/server/catalog";
import { resolveClipSource, type ResolvedClipSource } from "./sources";

export const makeStore = (storeScope: StoreScope) => new MakeStore(getStore(storeScope));

export function loadMakeOf(storeScope: StoreScope, makeId: string, kind: Make["makeType"], label: string): Make {
  if (!MakeIdSchema.safeParse(makeId).success) throw new AgentHttpError(404, "make not found");
  const make = makeStore(storeScope).get(makeId);
  if (!make) throw new AgentHttpError(404, "make not found");
  if (make.makeType !== kind) throw new AgentHttpError(422, `this make is a ${make.makeType}, not a ${label}`);
  return make;
}
export const loadClipMake = (storeScope: StoreScope, makeId: string): Make => loadMakeOf(storeScope, makeId, "clip", "clip");

export function timelineOf(make: Make): ClipTimeline | null {
  const raw = make.spec?.timeline;
  const parsed = raw === undefined ? null : ClipTimelineSchema.safeParse(raw);
  return parsed?.success ? parsed.data : null;
}

export function newestMp4(make: Make): ClipStateResponse["output"] {
  const out = [...make.outputs].reverse().find((o) => o.kind === "mp4");
  return out ? { ...out, url: mediaUrl(out.media) } : null;
}

export function resolveSources(storeScope: StoreScope, t: ClipTimeline | null) {
  const out: { sources: ClipStateResponse["sources"]; problems: ClipStateResponse["problems"]; files: (ResolvedClipSource | undefined)[] } = { sources: {}, problems: [], files: [] };
  const seen = new Map<string, ResolvedClipSource | string>();
  const store = getStore(storeScope);
  for (const s of t?.segments ?? []) {
    const part = s.part ?? null;
    const key = clipSourceKey(s);
    if (!seen.has(key)) seen.set(key, resolveClipSource(s.itemId, part, (id) => findItem(id, store), store));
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
  const { sources, problems } = resolveSources(storeScope, timeline);
  return {
    make: { id: make.id, title: make.title, rev: make.rev, canvasId: make.canvasId, frameId: make.frameId, makeType: make.makeType },
    timeline, sources, problems, job: latestRenderJob(getStore(storeScope), make.id), output: newestMp4(make),
  };
}
