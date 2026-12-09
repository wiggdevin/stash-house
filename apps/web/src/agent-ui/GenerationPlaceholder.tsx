"use client";
/**
 * Placeholder body of a canvas item node whose genStatus is set (owner: Agent-B). CanvasNode renders it in place
 * of the item card while a generation job runs, and does not fetch the item (it exists only on success).
 * initiated / in_progress: the node's own gray-900 box with a slow shimmer (none under reduced motion) and
 * "Generating"; failure: the error code in words (never provider text) in text-destructive and a "Remove" hint.
 * On success the server clears genStatus and the node renders the real item.
 */
import type { CanvasItemNode } from "@stash/schema";
import { Loader2, TriangleAlert } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { GEN_ERROR_WORDS } from "./thread";

export function GenerationPlaceholder({ node }: { node: CanvasItemNode }) {
  const reduce = useReducedMotion();
  const failed = node.genStatus === "failure";
  const words = failed ? (node.genError ? GEN_ERROR_WORDS[node.genError] : "The generation failed") : "Generating";
  return (
    <div
      data-testid={`generation-placeholder-${node.id}`}
      data-gen-status={node.genStatus}
      role="status"
      aria-label={failed ? `Generation failed: ${words}` : "Generating image"}
      className="relative size-full overflow-hidden rounded-grid bg-gray-900"
    >
      {!failed && !reduce ? (
        <motion.div
          aria-hidden
          data-testid="generation-shimmer"
          className="absolute inset-y-0 -left-1/2 w-1/2"
          style={{ background: "linear-gradient(90deg, transparent, rgb(var(--gray-800) / 0.9), transparent)" }}
          animate={{ x: ["0%", "300%"] }}
          transition={{ duration: 2.4, ease: "linear", repeat: Infinity }}
        />
      ) : null}
      <div className="absolute inset-0 grid place-items-center p-3 text-center">
        {failed ? (
          <div className="flex flex-col items-center gap-1.5">
            <TriangleAlert className="size-4 text-destructive" aria-hidden />
            <p data-testid="generation-error" className="text-xs text-destructive">
              {words}
            </p>
            <p className="text-xs text-muted-foreground">Select and press Delete to remove</p>
          </div>
        ) : (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            Generating
          </p>
        )}
      </div>
    </div>
  );
}
