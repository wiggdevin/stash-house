import { Suspense, type ReactNode } from "react";
import "@/library/tray.css";
import { GRID_GUTTER } from "@/library/masonry";
import { Nav } from "@/library/Nav";

export default function BrowseLayout({ children }: { children: ReactNode }) {
  return (
    <div className="browse-shell min-h-dvh">
      <Suspense fallback={<div className="h-nav" />}><Nav /></Suspense>
      <main className={`${GRID_GUTTER} pb-28`}>{children}</main>
    </div>
  );
}
