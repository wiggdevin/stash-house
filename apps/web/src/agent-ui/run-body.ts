/**
 * The POST /api/generate body for an estimate the owner approved (Sol review WARN 1, G-A8): the priced choice written
 * out, maxCredits = its credits, and the whole approved tuple, which the server compares field by field at Run. One
 * builder for the hook (canvas, library Remix, chat card) and the end-to-end test. An estimate from before G1 has no
 * aspect and cannot form a tuple: null, and the caller prices it again (the server refuses a run without the tuple).
 */
import type { GenEstimate, GenEstimateRequest, GenerateRequest } from "@stash/schema";

export function runBody(req: GenEstimateRequest, estimate: GenEstimate): GenerateRequest | null {
  if (typeof estimate.aspect !== "string") return null;
  return {
    ...req,
    ...(estimate.model ? { model: estimate.model } : {}),
    ...(estimate.resolution ? { resolution: estimate.resolution } : {}),
    ...(estimate.quality ? { quality: estimate.quality } : {}),
    provider: estimate.provider,
    maxCredits: estimate.credits,
    approved: {
      provider: estimate.provider,
      model: estimate.model,
      resolution: estimate.resolution ?? null,
      quality: estimate.quality ?? null,
      aspect: estimate.aspect,
      sourceCount: estimate.sourceCount ?? req.sources.length,
      credits: estimate.credits,
      ...(estimate.approvalKey ? { key: estimate.approvalKey } : {}),
    },
  };
}

