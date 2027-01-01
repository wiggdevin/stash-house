import { getStore } from "@stash/data";
import { listFrames, listItemNodes, PLACEMENT_GAP } from "@stash/doc";
import type { ChatEvent, ChatMessage, ChatRequest, GenEstimateRequest, GenJob, StoreScope } from "@stash/schema";
import { runBody } from "@/agent-ui/run-body";
import { findSummary } from "@/library/server/catalog";
import { openCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { agentServerConfig } from "./config";
import { AgentHttpError } from "./errors";
import { estimateForRequest, jobForApprovalKey, startJob } from "./jobs";
import { cropChain, isPlaceholderItem } from "./placeholders";

type EstimateEvent = Extract<ChatEvent, { type: "estimate" }>;
export interface AngleImage { nodeId: string; itemId: string; part: string | null; x: number; y: number; width: number; ready: boolean; agentChosen: boolean }

const ANGLE = "(?:camera )?(?:angle|viewpoint|vantage point|perspective)";
const OTHER = `(?:another|a different|a new|an alternate|an alternative|some other|one other|one more) ${ANGLE}`;
const TARGET = "(?:this|that|it|(?:this|that|the)(?: same)? (?:image|picture|photo|shot|scene|render|one))";
const ASK = "(?:(?:please )?(?:(?:can|could|would|will) you (?:please )?)?(?:show|give|make|generate|create|render|do|try|get)(?: me)?|(?:can|could|may) i (?:please )?(?:see|get|have)|let me see|(?:i want|i would like|i'd like) (?:to see|to get)) ";
const PHRASE = new RegExp(`^(?:${ASK})?(?:${TARGET} (?:from|at) ${OTHER}|${OTHER} (?:of|on|for) ${TARGET})(?:,? please)?[.!?]*$`);
/** "Show me another angle" names no picture, so only a clear request (never the bare words) may mean the current one. */
const BARE = new RegExp(`^${ASK}${OTHER}(?:,? please)?[.!?]*$`);

const ANGLE_PROMPT = "Show this exact scene from another camera angle: move the camera to a clearly different viewpoint around the same subject. Keep the subject, setting, lighting, colours, style and every landmark the same. Change only the viewpoint.";
const SELECT_ONE = "Select one image outside a frame, then ask for another angle again. Nothing was started.";
/** Exactly one gap away, float rounding can read as touching, and the free-spot search then drops the shot a whole row. */
const CLEARANCE = 0.5;
const UNREADABLE = "The canvas could not be read, so nothing was started. Try again.";

/** One new angle of one picture, asked for outright. Anything more, or anything else handed over with it, goes to the agent. */
export function asksAnotherAngle(req: ChatRequest): boolean {
  const c = req.context;
  if (process.env.STASH_AUTH_MODE !== "open" || req.scope.type !== "canvas" || c.surface !== "canvas") return false;
  if (req.parallel || req.mark || req.attachments?.length || req.pickedRefs?.length) return false;
  if (c.picks?.length || c.selectedSaveIds?.length || c.siteSelection || c.siteStart || c.annotations?.length || c.activeModal) return false;
  if (c.itemIds.length && !c.selectedNodeIds.length) return false;
  const text = req.message.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim();
  return (PHRASE.test(text) || BARE.test(text)) && agentServerConfig().provider === "codex";
}

/** The selected loose image, else the newest picture this chat made here, else (when it made none) the only image on the canvas. Null: ask. */
export function pickAngleSource(images: readonly AngleImage[], context: Pick<ChatRequest["context"], "selectedNodeIds" | "itemIds">, latest: readonly Pick<GenJob, "itemId" | "nodeId" | "frameId">[]): AngleImage | null {
  if (context.selectedNodeIds.length) {
    const hit = context.selectedNodeIds.length === 1 ? images.find((n) => n.nodeId === context.selectedNodeIds[0]) : undefined;
    return hit?.ready && context.itemIds.every((id) => id === hit.itemId) ? hit : null;
  }
  const newest = latest[0];
  if (newest) {
    // "This" is the newest picture. Gone, hidden or inside a frame, it is asked about: never an older or unrelated one.
    const shown = newest.frameId ? [] : images.filter((n) => n.ready && n.itemId === newest.itemId);
    return shown.find((n) => n.nodeId === newest.nodeId) ?? (shown.length === 1 ? shown[0]! : null);
  }
  const usable = images.filter((n) => n.ready && !n.agentChosen);
  return usable.length === 1 ? usable[0]! : null;
}

function latestResults(storeScope: StoreScope, canvasId: string, history: readonly ChatMessage[]): GenJob[] {
  const jobs = new Map<string, GenJob>();
  for (const m of history) for (const e of m.events) {
    const job = e.type === "estimate" && e.estimate.approvalKey ? jobForApprovalKey(storeScope, e.estimate.approvalKey) : null;
    if (job?.status === "success" && job.canvasId === canvasId && job.requestedBy === "user") jobs.set(job.id, job);
  }
  return [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The images that lie on the canvas itself, not inside a frame. Positions are node centres. */
async function readImages(storeScope: StoreScope, canvasId: string, timeoutMs: number): Promise<AngleImage[]> {
  const grant = openCanvasPeerGrant(canvasId), store = getStore(storeScope);
  const nodes = await withCanvasPeer(grant.documentName, (doc) => {
    const frames = new Set(listFrames(doc).map((f) => f.id));
    return listItemNodes(doc).filter((n) => n.itemKind === "image" && n.visible !== false && !(n.parentId && frames.has(n.parentId))).map((n) => {
      const by = typeof n.itemBy === "string" ? n.itemBy : n.createdBy;
      return { nodeId: n.id, itemId: n.itemId, part: n.part ?? null, x: n.left, y: n.top, width: n.width * (n.scaleX ?? 1), ready: !n.genStatus || n.genStatus === "success", agentChosen: !!by?.startsWith("agent:") };
    });
  }, { timeoutMs, token: grant.token });
  return nodes.filter((n) => findSummary(n.itemId, store)?.kind === "image" && !cropChain(storeScope, n.itemId).some((id) => isPlaceholderItem(storeScope, id)));
}

export type AngleOutcome = { say: string; event?: EstimateEvent } | { error: string } | null;

/**
 * Starts the new angle beside its original. The user's own message is the approval, so the request is built here in full
 * and runs only on the ChatGPT subscription at no credits. Null when the run stopped before the job was accepted.
 */
export async function startAnotherAngle(storeScope: StoreScope, req: ChatRequest, history: readonly ChatMessage[], stopped: () => boolean): Promise<AngleOutcome> {
  if (req.scope.type !== "canvas") return { error: UNREADABLE };
  const { canvasId } = req.scope;
  let images: AngleImage[];
  try { images = await readImages(storeScope, canvasId, agentServerConfig().canvasReadMs); } catch { return { error: UNREADABLE }; }
  if (stopped()) return null;
  try {
    const source = pickAngleSource(images, req.context, latestResults(storeScope, canvasId, history));
    if (!source) return { say: SELECT_ONE };
    const asked: GenEstimateRequest = {
      mode: "remix", prompt: ANGLE_PROMPT, sources: [{ itemId: source.itemId, ...(source.part ? { part: source.part } : {}) }],
      canvas: { canvasId, x: source.x + source.width / 2 + PLACEMENT_GAP + CLEARANCE, y: source.y, align: "left" },
    };
    const estimate = await estimateForRequest(storeScope, asked);
    if (stopped()) return null;
    const request = { ...asked, model: estimate.model }, body = runBody(request, estimate);
    if (!body || !estimate.approvalKey || estimate.provider !== "codex" || estimate.credits !== 0) return { error: "This picture needs your approval first, so nothing was started." };
    await startJob(storeScope, body, { requestedBy: "user" });
    return { say: "Making another angle beside the original.", event: { type: "estimate", callId: `angle_${estimate.approvalKey}`, estimate, request, started: true } };
  } catch (e) {
    return { error: e instanceof AgentHttpError ? `The new angle was not started: ${e.message}.` : "The new angle could not be started." };
  }
}
