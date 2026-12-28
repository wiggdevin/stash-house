import { NearColorSchema } from "@stash/schema";
import { Search, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { Swatch } from "@/ui";

export function searchColour(text: string) {
  const value = text.trim();
  if (!value.startsWith("#") && !/\d/.test(value)) return;
  const expanded = /^#[a-f\d]{3}$/i.test(value) ? value.slice(1).replace(/./g, "$&$&") : value;
  return NearColorSchema.safeParse(expanded).data;
}

export function SearchIcon({ colour, icon: Icon = Search, leading, muted }: {
  colour?: string; icon?: LucideIcon; leading?: boolean; muted?: boolean;
}) {
  return (
    <span className={cn("grid size-6 shrink-0 place-items-center", leading && "mx-1.5 self-center", (leading || muted) && "text-muted-foreground")}>
      {colour ? <Swatch color={"#" + colour} /> : <Icon aria-hidden className={leading ? "size-5" : "size-4"} />}
    </span>
  );
}
