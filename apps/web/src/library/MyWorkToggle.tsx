"use client";
import { Eye, EyeOff } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Button } from "@/ui";
import { MY_WORK_COOKIE, MY_WORK_SHOWN } from "./my-work";

/** Shows or hides what was made or uploaded in Stash House on the home grid and the boards page. */
export function MyWorkToggle({ shown }: { shown: boolean }) {
  const router = useRouter(), [busy, start] = useTransition();
  function toggle() {
    document.cookie = `${MY_WORK_COOKIE}=${shown ? "" : MY_WORK_SHOWN}; path=/; SameSite=Lax${shown ? "; max-age=0" : ""}`;
    start(() => router.refresh());
  }
  return <Button size="sm" variant="secondary" busy={busy} icon={shown ? EyeOff : Eye}
    data-testid="my-work-toggle" onClick={toggle}>{shown ? "Hide my work" : "Show my work"}</Button>;
}
