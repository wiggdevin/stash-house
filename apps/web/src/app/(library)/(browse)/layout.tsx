/** Browse shell (owner: A): pill nav with search over the page. Item pages render without it, as on Savee. */
import { Suspense, type ReactNode } from "react";
import { GRID_GUTTER } from "@/library/masonry";
import { Nav } from "@/library/Nav";

export default function BrowseLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh">
      <Suspense fallback={<div className="h-nav" />}>
        <Nav />
      </Suspense>
      <main className={`${GRID_GUTTER} pb-16`}>{children}</main>
    </div>
  );
}
