"use client";

import type { ComponentProps } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { pillClass } from "./pill-style";

const fmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** The same link, count and selected state for saved pills and query-only type chips. */
export function FilterPill({ label, count, selected, hidden, ...link }: ComponentProps<typeof Link> & {
  label: string;
  count: number | null;
  selected: boolean;
  hidden?: boolean;
}) {
  return (
    <Link {...link} scroll={false} aria-current={selected ? "page" : undefined}
      className={cn(pillClass(selected), "snap-start", hidden && "opacity-60")}>
      {label}
      {count !== null && (
        <span aria-label={`${count} items`} className={cn("text-[13px] tabular-nums", selected ? "text-[#0e0e0e]/55" : "text-[#8a8a8a]")}>
          {fmt.format(count)}
        </span>
      )}
    </Link>
  );
}

export const pillScrollerClass = "flex min-w-0 flex-1 snap-x items-center gap-2 overflow-x-auto [mask-image:linear-gradient(to_right,#000_calc(100%-32px),transparent)] pr-8 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
