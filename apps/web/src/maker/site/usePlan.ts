"use client";
/** One ordered stream of plan writes. Keep the local draft visible until its own revision is accepted. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SitePlan } from "@stash/schema";
import { useCallback, useMemo, useState } from "react";
import { SiteApiError, siteApi, type VersionedPlan } from "./client";

export const planKey = (makeId: string) => ["site-plan", makeId] as const;

export function usePlan(makeId: string) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: planKey(makeId), queryFn: () => siteApi.plan(makeId), staleTime: 60_000 });
  const [draft, setDraft] = useState<{ makeId: string; plan: SitePlan; error: string | null } | null>(null);
  const queue = useMemo(() => ({
    tail: Promise.resolve(),
    latest: null as SitePlan | null,
    revision: undefined as string | undefined,
  }), [makeId]);
  const ownDraft = draft?.makeId === makeId ? draft : null;

  const change = useCallback(
    (fn: (plan: SitePlan) => SitePlan) => {
      const saved = qc.getQueryData<VersionedPlan>(planKey(makeId));
      const before = queue.latest ?? saved;
      if (!before) return;
      const next = fn(before);
      if (next === before) return;
      if (!queue.latest) queue.revision = saved?.revision;
      queue.latest = next;
      setDraft({ makeId, plan: next, error: null });
      queue.tail = queue.tail.then(async () => {
        if (queue.latest !== next) return;
        try {
          const { revision: _revision, ...plan } = next as VersionedPlan;
          const result = await siteApi.savePlan(makeId, plan, queue.revision);
          queue.revision = result.revision;
          await qc.cancelQueries({ queryKey: planKey(makeId), exact: true });
          qc.setQueryData(planKey(makeId), result);
          if (queue.latest === next) {
            queue.latest = null;
            setDraft((current) => current?.plan === next ? null : current);
          }
        } catch (e) {
          const error = e instanceof SiteApiError ? e.message : "The plan could not be saved.";
          setDraft((current) => current?.plan === next ? { ...current, error } : current);
        }
      });
    },
    [makeId, qc, queue],
  );

  return { query, plan: ownDraft?.plan ?? query.data ?? null, change, saving: !!ownDraft && !ownDraft.error, saveError: ownDraft?.error ?? null };
}
