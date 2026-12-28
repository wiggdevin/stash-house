"use client";
import type { ComponentProps } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { control } from "@/ui";

const fmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function FilterPill({ label, count, selected, hidden, ...link }: ComponentProps<typeof Link> & { label: string; count: number | null; selected: boolean; hidden?: boolean }) {
  return (
    <Link {...link} scroll={false} aria-current={selected ? "page" : undefined}
      className={cn(control(selected ? "primary" : "secondary", "sm"), hidden && "opacity-60")}>
      {label}
      {count !== null && <span aria-label={`${count} items`} className={cn("tabular-nums", selected ? "text-black/65" : "text-gray-400")}>{fmt.format(count)}</span>}
    </Link>
  );
}
