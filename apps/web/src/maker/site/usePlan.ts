"use client";
/**
 * The site plan in the editor (Maker-D): one query per make; every change shows at once (cache first) and is saved in
 * order, one PUT at a time, the newest plan last. A failed save says so and keeps the change on screen.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SitePlan } from "@stash/schema";
import { useCallback, useRef, useState } from "react";
import { SiteApiError, siteApi } from "./client";

export const planKey = (makeId: string) => ["site-plan", makeId] as const;

export function usePlan(makeId: string) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: planKey(makeId), queryFn: () => siteApi.plan(makeId), staleTime: 60_000 });
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef<SitePlan | null>(null);

  const change = useCallback(
    (fn: (p: SitePlan) => SitePlan) => {
      const before = qc.getQueryData<SitePlan>(planKey(makeId));
      if (!before) return;
      const next = fn(before);
      if (next === before) return;
      qc.setQueryData(planKey(makeId), next);
      latest.current = next;
      setSaving(true);
      chain.current = chain.current.then(async () => {
        // Only the newest plan is sent; older queued changes are already inside it.
        if (latest.current !== next) return;
        try {
          await siteApi.savePlan(makeId, next);
          setSaveError(null);
        } catch (e) {
          setSaveError(e instanceof SiteApiError ? `The plan was not saved: ${e.message}` : "The plan was not saved.");
        } finally {
          if (latest.current === next) setSaving(false);
        }
      });
    },
    [makeId, qc],
  );

  return { query, plan: query.data ?? null, change, saving, saveError };
}
