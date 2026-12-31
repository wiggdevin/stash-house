"use client";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Supply unique keys in display order, including any allowed spares. Only visible pictures mount. */
export function Collage<T extends string | number>({ pictures, max, renderPicture }: {
  pictures: readonly T[];
  max: number;
  renderPicture: (picture: T, onError: () => void, widthShare: number) => ReactNode;
}) {
  const [failed, setFailed] = useState(new Set<T>());
  const available = pictures.filter((picture) => !failed.has(picture));
  const limit = Math.min(max, available.length);
  const count = limit >= 6 ? 6 : Math.min(3, limit);
  return (
    <span className={cn("grid aspect-[4/3] gap-0.5 overflow-hidden rounded-grid bg-placeholder",
      count === 6 ? "grid-cols-3 grid-rows-3" : count === 3 ? "grid-cols-3 grid-rows-2"
        : count === 2 ? "grid-cols-2 grid-rows-1" : "grid-cols-1 grid-rows-1")}>
      {available.slice(0, count).map((picture, index) => {
        const large = count >= 3 && index === 0;
        const widthShare = count >= 3 ? (large ? 2 / 3 : 1 / 3) : 1 / count;
        return (
          <span key={picture} className={cn("overflow-hidden", large && "col-span-2 row-span-2")}>
            <span className="block size-full motion-safe:transition-transform motion-safe:duration-over-long motion-safe:ease-out motion-safe:group-hover:scale-[1.02]">
              {renderPicture(picture, () => setFailed((previous) => new Set(previous).add(picture)), widthShare)}
            </span>
          </span>
        );
      })}
    </span>
  );
}
