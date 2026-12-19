"use client";
import { appPath } from "@stash/schema";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { installStashApi, type StashLibraryAgent } from "@/contracts";
import { api } from "./api-client";
import { selection } from "./stores";

export function StashAgent() {
  const router = useRouter();
  useEffect(() => {
    const library: StashLibraryAgent = {
      search: (q, opts) => api.items({ q: q || undefined, kind: opts?.kind, board: opts?.board, limit: Math.min(200, opts?.limit ?? 50) }).then((p) => p.items),
      item: (id) => api.item(id).catch(() => null),
      boards: () => api.boards(),
      open: (id) => router.push(appPath(`/i/${encodeURIComponent(id)}`), { scroll: false }),
      selection: () => [...selection.get().ids],
    };
    installStashApi({ library });
    return () => { if (window.stash?.library === library) installStashApi({ library: undefined }); };
  }, [router]);
  return null;
}
