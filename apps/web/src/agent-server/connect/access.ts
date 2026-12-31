import type { ConnectionAccess } from "@stash/agent/remote";
import { getStore, MakeStore } from "@stash/data";
import { OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES } from "@stash/doc";
import { scopeKey } from "@stash/schema";
import type { LiveRun } from "../state";
import { AgentHttpError, errorResponse } from "../errors";
import { viewFrames, viewItems } from "../view";
import { siteReviews } from "@/maker/site/review";
import { authenticate, ConnectError, lifetime, lifetimeError, limits, type BrokerConnection } from "./broker";
import { personalScope } from "./setup-plan";
import { LIVE_WAIT_ALLOWANCE } from "@/contracts/live-canvas";

const READ_KEYS = new Set(["view", "page", "section", "stashId"]);

function peerSiteRead(path: string, init: RequestInit | undefined, makeId: string, canvasId: string | null): boolean {
  if (!canvasId || (init?.method ?? "GET") !== "GET" || init?.body !== undefined) return false;
  const url = new URL(path, "http://local"), keys = [...url.searchParams.keys()];
  if (url.pathname !== `/makes/${makeId}/site`) return false;
  if (keys.length && (url.searchParams.get("view") !== "read" || keys.some((k) => !READ_KEYS.has(k)) || new Set(keys).size !== keys.length)) return false;
  const make = new MakeStore(getStore(personalScope())).get(makeId);
  return !!make && make.canvasId === canvasId && make.makeType === "site";
}

export function connectionAccess(req: Request, c: BrokerConnection, api: string): ConnectionAccess {
  const canvasId = c.scope.type === "canvas" ? c.scope.canvasId : null;
  const authorize = () => { if (req.signal.aborted || authenticate(req, "mcp") !== c) throw new ConnectError(401, "Pairing ended"); };
  const denied = () => Response.json({ error: "Connect can use only sites this pairing made on this canvas. Selection is read-only." }, { status: 403 });
  return {
    authorize,
    describe: canvasId && c.kind === "mcp" ? () => ({
      scope: c.scope, canvas: { id: canvasId, name: getStore(personalScope()).listCanvases().find((r) => r.id === canvasId)?.title ?? null },
      expires: new Date(c.expires).toISOString(), limits: limits(c), lifetime: lifetime(c), rolling: "Only rolling units return after the indicated seconds.",
      ...(c.live ? { liveWaitsLeft: LIVE_WAIT_ALLOWANCE - c.waits } : {}), queue: { max: 4, left: 4 - c.queued }, reports: { max: 50, left: 50 - c.reports },
      requestBytes: 65536, cardCanvasBytes: OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES,
    }) : undefined,
    warnings: () => [
      ...Object.entries(limits(c)).flatMap(([k, l]) => l.left < l.max / 5 ? [`${l.left} ${k} left in rolling ${l.seconds}s`] : []),
      ...Object.entries(lifetime(c)).flatMap(([k, b]) => b.left < b.max / 5 ? [`${b.left} ${k} left for this pairing`] : []),
      ...(c.reports > 40 ? [`${50 - c.reports} reports left`] : []),
      ...(c.live && c.waits > LIVE_WAIT_ALLOWANCE * 0.8 ? [`${LIVE_WAIT_ALLOWANCE - c.waits} live waits left`] : []),
    ],
    limitError(name) {
      if (name === "build_site" && !lifetime(c).siteBuilds.left) return lifetimeError(c, "siteBuilds");
      if (name === "view_items" || name === "view_frame") {
        if (!lifetime(c).views.left) return lifetimeError(c, "views");
        if (!limits(c).views?.left) return "View limit reached. Retry after the rolling minute.";
      }
    },
    async api(path, init) {
      authorize();
      if (path === "/agent/view") {
        if (!canvasId || !c.seeImages || c.kind !== "mcp") return denied();
        const body = JSON.parse(String(init?.body)), stamp = Date.now();
        c.usage.views.push(stamp); c.spent.views++;
        const run: LiveRun = { runId: c.id, agentName: "byoa." + c.id, conversationId: c.id, scope: scopeKey(c.scope), storeScope: personalScope(), tools: new Set(["view_items", "view_frame"]), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push() {}, canvasSiteReads: true,
          // Its looks are counted above, not on this run, so none may be reported as given back.
          freeLooks: Infinity };
        siteReviews(run).frames = c.siteReviews;
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(Math.max(0, c.expires - Date.now()))]);
        try {
          const result = await (body.frames ? viewFrames(run, body.frames, new URL(api).origin, {}, signal, body.timesMs, body.site) : viewItems(run.storeScope, run, body.items, undefined, signal));
          authorize();
          return Response.json(result);
        } catch (e) {
          if (e instanceof AgentHttpError && e.status === 400) { const at = c.usage.views.indexOf(stamp); if (at >= 0) c.usage.views.splice(at, 1); c.spent.views--; }
          if (e instanceof AgentHttpError) return errorResponse(e);
          throw e;
        }
      }
      const makeId = /^\/makes\/([^/?]+)/.exec(path)?.[1];
      if (makeId && (!canvasId || !c.siteMakes.has(makeId)) && !peerSiteRead(path, init, makeId, canvasId)) return denied();
      if (path === "/makes") { const input = JSON.parse(String(init?.body ?? "null")); if (init?.method !== "POST" || !canvasId || input?.canvasId !== canvasId || input.makeType !== "site") return denied(); }
      const response = await fetch(api + path, { ...init, redirect: "error" });
      if (path === "/makes" && response.ok) {
        const { make } = await response.clone().json();
        if (!canvasId || make.canvasId !== canvasId || make.makeType !== "site" || (response.status !== 201 && !c.siteMakes.has(make.id))) return denied();
        c.siteMakes.add(make.id);
      }
      if (makeId && response.ok && init?.method === "POST") {
        const { state, unchanged } = await response.clone().json();
        if (!unchanged && state?.makeId === makeId && state.canvasId === canvasId) c.siteReviews.set(state.frameId, { makeId, rev: state.rev });
      }
      return response;
    },
  };
}
