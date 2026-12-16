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

/** A pairing is never registered as a chat run. Only the local renderer sees this context. */
export function connectionAccess(req: Request, c: BrokerConnection, api: string): ConnectionAccess {
  const canvasId = c.scope.type === "canvas" ? c.scope.canvasId : null;
  const authorize = () => {
    if (req.signal.aborted || authenticate(req, "mcp") !== c) throw new ConnectError(401, "Pairing ended");
  };
  const denied = () => Response.json({ error: "Connect can use only sites this pairing made on this canvas. Selection is read-only." }, { status: 403 });
  return {
    authorize,
    describe: canvasId && c.kind === "mcp" ? () => {
      const row = getStore(personalScope()).listCanvases().find(row => row.id === canvasId);
      return {
        scope: c.scope, canvas: { id: canvasId, name: row?.title ?? null }, expires: new Date(c.expires).toISOString(),
        limits: limits(c), lifetime: lifetime(c), rolling: "Only rolling units return after the indicated seconds.",
        ...(c.live ? { liveWaitsLeft: LIVE_WAIT_ALLOWANCE - c.waits } : {}),
        queue: { max: 4, left: 4 - c.queued }, reports: { max: 50, left: 50 - c.reports },
        requestBytes: 65536, cardCanvasBytes: OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES,
      };
    } : undefined,
    warnings() {
      const low = Object.entries(limits(c)).flatMap(([key, limit]) =>
        limit.left < limit.max / 5 ? [`${limit.left} ${key} left in rolling ${limit.seconds}s`] : []);
      for (const [key, b] of Object.entries(lifetime(c)))
        if (b.left < b.max / 5) low.push(`${b.left} ${key} left for this pairing`);
      if (c.reports > 40) low.push(`${50 - c.reports} reports left`);
      if (c.live && c.waits > LIVE_WAIT_ALLOWANCE * .8) low.push(`${LIVE_WAIT_ALLOWANCE - c.waits} live waits left`);
      return low;
    },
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
        // Only called by the two schema-validated handlers, never from raw HTTP input.
        const body = JSON.parse(String(init?.body));
        // Reserved before the first await, so parallel calls cannot pass the cap together.
        const stamp = Date.now();
        c.usage.views.push(stamp);
        c.spent.views++;
        const refund = (e: unknown) => {
          // A request the view refused as malformed rendered nothing: it costs no view.
          if (!(e instanceof AgentHttpError) || e.status !== 400) return;
          const at = c.usage.views.indexOf(stamp);
          if (at >= 0) c.usage.views.splice(at, 1);
          c.spent.views--;
        };
        const run: LiveRun = {
          runId: c.id, agentName: "byoa." + c.id, conversationId: c.id, scope: scopeKey(c.scope),
          storeScope: personalScope(), tools: new Set(["view_items", "view_frame"]),
          allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push() {},
        };
        siteReviews(run).frames = c.siteReviews;
        // Spec 2A: a peer's built site of this canvas renders too (read only, the same view units and checks).
        run.canvasSiteReads = true;
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(Math.max(0, c.expires - Date.now()))]);
        let result;
        try {
          result = await (body.frames
            ? viewFrames(run, body.frames, new URL(api).origin, {}, signal, body.timesMs, body.site)
            : viewItems(run.storeScope, run, body.items, undefined, signal));
        } catch (e) {
          refund(e);
          // The view's own refusal answers as the HTTP route does, so the tool reports its text, not an unreachable API.
          if (e instanceof AgentHttpError) return errorResponse(e);
          throw e;
        }
        authorize();
        return Response.json(result);
      }
      // Site tools also check the synced frame origin, lock and exact make binding.
      // A make id supplied directly to rebuild must never reach a foreign site's API.
      const makeId = /^\/makes\/([^/?]+)/.exec(path)?.[1];
      if (makeId && (!canvasId || !c.siteMakes.has(makeId)) && !peerSiteRead(path, init, makeId, canvasId)) return denied();
      if (path === "/makes") {
        const input = JSON.parse(String(init?.body ?? "null"));
        if (init?.method !== "POST" || !canvasId || input?.canvasId !== canvasId || input.makeType !== "site") return denied();
      }
      const response = await fetch(api + path, { ...init, redirect: "error" });
      if (path === "/makes" && response.ok) {
        const { make } = await response.clone().json();
        if (!canvasId || make.canvasId !== canvasId || make.makeType !== "site" ||
            (response.status !== 201 && !c.siteMakes.has(make.id))) return denied();
        c.siteMakes.add(make.id);
      }
      if (makeId && response.ok && init?.method === "POST") {
        const { state, unchanged } = await response.clone().json();
        // A successful write stands. Only a matching receipt grants a preview.
        if (!unchanged && state?.makeId === makeId && state.canvasId === canvasId) c.siteReviews.set(state.frameId, { makeId, rev: state.rev });
      }
      return response;
    },
  };
}

const READ_KEYS = new Set(["view", "page", "section", "stashId"]);
/**
 * Spec 2A (owner request 2026-12-15: agents share context): a GET of a site's state or read projection, for a site make
 * of the pairing's own canvas. Never added to `siteMakes`: every write and every other path still needs a make this
 * pairing made.
 */
function peerSiteRead(path: string, init: RequestInit | undefined, makeId: string, canvasId: string | null): boolean {
  if (!canvasId || (init?.method ?? "GET") !== "GET" || init?.body !== undefined) return false;
  const url = new URL(path, "http://local");
  if (url.pathname !== `/makes/${makeId}/site`) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.length && (url.searchParams.get("view") !== "read" || keys.some((k) => !READ_KEYS.has(k)) || new Set(keys).size !== keys.length)) return false;
  const make = new MakeStore(getStore(personalScope())).get(makeId);
  return !!make && make.canvasId === canvasId && make.makeType === "site";
}
