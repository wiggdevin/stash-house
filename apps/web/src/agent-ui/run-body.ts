import type { GenEstimate, GenEstimateRequest, GenerateRequest } from "@stash/schema";

export function runBody(req: GenEstimateRequest, estimate: GenEstimate): GenerateRequest | null {
  if (typeof estimate.aspect !== "string") return null;
  return {
    ...req,
    ...(estimate.model ? { model: estimate.model } : {}),
    ...(estimate.resolution ? { resolution: estimate.resolution } : {}),
    ...(estimate.quality ? { quality: estimate.quality } : {}),
    provider: estimate.provider, maxCredits: estimate.credits,
    approved: {
      provider: estimate.provider, model: estimate.model, resolution: estimate.resolution ?? null, quality: estimate.quality ?? null,
      aspect: estimate.aspect, sourceCount: estimate.sourceCount ?? req.sources.length, credits: estimate.credits,
      ...(estimate.approvalKey ? { key: estimate.approvalKey } : {}),
    },
  };
}
