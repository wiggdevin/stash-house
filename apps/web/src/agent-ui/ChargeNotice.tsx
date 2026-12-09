/**
 * The provider reported a charge above the quote (G-A6, Sol review BLOCK 1). One display for every owner path: the
 * canvas and library status pill, the chat estimate card and the chat generation card. The ledger counts the charge.
 */
import type { GenJob } from "@stash/schema";
import { cn } from "@/lib/cn";

export const chargedAboveQuote = (job: GenJob): boolean => job.chargedCredits != null && job.chargedCredits > job.credits;

export function ChargeNotice({ job, testId = "generation-charged", className }: { job: GenJob; testId?: string; className?: string }) {
  if (!chargedAboveQuote(job)) return null;
  return (
    <span data-testid={testId} className={cn("text-amber-200", className)}>
      Charged {job.chargedCredits} credits (estimate {job.credits})
    </span>
  );
}
