"use client";
import { appPath } from "@stash/schema";
/** Installs window.stash.library (owner: A): JSON in, JSON out, over the same API the UI uses. */
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { installStashApi, type StashLibraryAgent } from "@/contracts";
import { api } from "./api-client";
import { selection } from "./stores";

export function StashAgent() {
  const router = useRouter();
  useEffect(() => {
    const library: StashLibraryAgent = {
      async search(q, opts) {
        const page = await api.items({ q: q || undefined, kind: opts?.kind, board: opts?.board, limit: Math.min(200, opts?.limit ?? 50) });
        return page.items;
      },
      async item(id) {
        try {
          return await api.item(id);
        } catch {
          return null;
        }
      },
      boards: () => api.boards(),
      open(id) {
        router.push(appPath(`/i/${encodeURIComponent(id)}`), { scroll: false });
      },
      selection: () => [...selection.get().ids],
    };
    installStashApi({ library });
    // Leaving the library removes its part, so a stale router is never called from another page.
    return () => {
      if (window.stash?.library === library) installStashApi({ library: undefined });
    };
  }, [router]);
  return null;
}
