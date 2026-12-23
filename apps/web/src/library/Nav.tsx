"use client";
import { appPath, unscopedPath } from "@stash/schema";
import { Compass, Equal, Inbox, LayoutGrid, Shapes, SquarePlus, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, Tooltip } from "@/ui";
import { InboxCount } from "./Inbox";
import { useHotkey } from "./hotkeys";
import { Popover } from "./Popover";

export function Nav() {
  const router = useRouter(), pathname = unscopedPath(usePathname() ?? "/");
  const [menu, setMenu] = useState(false), closeMenu = useCallback(() => setMenu(false), []);
  useEffect(() => setMenu(false), [pathname]);
  useHotkey("h", () => router.push(appPath("/")));
  useHotkey("b", () => router.push(appPath("/boards")));
  const link = (active: boolean) => cn("inline-flex h-11 items-center gap-2 rounded-control px-3 text-sm2 font-medium transition-colors duration-over", active ? "text-white" : "text-gray-400 hover:text-white");
  const inspiration = pathname.startsWith("/inspiration");
  const navItems = [
    { href: "/boards", label: "Boards", Icon: LayoutGrid, on: pathname.startsWith("/boards") || pathname.startsWith("/b/") },
    { href: "/canvas", label: "Canvas", Icon: Shapes, on: pathname.startsWith("/canvas") },
    { href: "/new", label: "New item", Icon: SquarePlus, on: pathname === "/new" },
    { href: "/inspiration", label: "Inspiration", Icon: Compass, on: inspiration },
    { href: "/inbox", label: "Inbox", Icon: Inbox, on: pathname === "/inbox" },
  ];

  return (
    <header className="sticky top-0 z-30 flex items-center justify-center px-(--bar-edge) pt-[18px]">
      <nav aria-label="Main" data-testid="nav-pill" className="browse-bar flex h-16 w-full items-center gap-2 pr-2 pl-5">
        <Link href="/" data-testid="nav-home" aria-label="Stash House home (H)" className="mr-auto shrink-0 text-xl font-semibold tracking-tight text-white min-[600px]:text-2xl">Stash<span> House</span></Link>
        <Link href="/inbox" className={cn(link(pathname === "/inbox"), "hidden md:inline-flex")}>Inbox <InboxCount /></Link>
        <Link href="/boards" data-testid="nav-boards" aria-label="Boards (B)" className={cn(link(navItems[0]!.on), "hidden md:inline-flex")}>Boards</Link>
        <Link href="/canvas" data-testid="nav-canvas" aria-label="Canvas" className={cn(link(false), "hidden md:inline-flex")}>Canvas</Link>
        <Tooltip label="Inspiration">
          <Link href="/inspiration" data-testid="nav-inspiration" aria-label="Inspiration" aria-current={inspiration ? "page" : undefined}
            className={cn(link(inspiration), "hidden min-w-11 justify-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 motion-safe:active:scale-[0.97] md:inline-flex")}>
            <Compass aria-hidden className="size-4 lg:hidden" /><span className="max-lg:sr-only">Inspiration</span>
          </Link>
        </Tooltip>
        <Link href="/new" data-testid="nav-new" aria-label="New item" className={cn(link(navItems[2]!.on), "hidden md:inline-flex")}><SquarePlus aria-hidden className="size-4" /></Link>
        <div className="relative md:hidden">
          <Button variant="quiet" size="lg" data-testid="nav-menu" aria-label={menu ? "Close menu" : "Menu"} aria-haspopup="dialog" aria-expanded={menu} onClick={() => setMenu((v) => !v)} className="size-12 p-0 text-white">{menu ? <X aria-hidden className="size-6" strokeWidth={1.5} /> : <Equal aria-hidden className="size-7" strokeWidth={1.5} />}</Button>
          <Popover open={menu} onClose={closeMenu} label="Menu" testId="nav-menu-panel" className="mt-4 w-52 -mr-2">
            {navItems.map(({ href, label, Icon, on }) => <Link key={href} href={href} data-testid={`nav-menu-${label.split(" ")[0]!.toLowerCase()}`} onClick={closeMenu} aria-current={on ? "page" : undefined} className={cn("flex h-11 items-center gap-3 rounded-row px-3 text-sm2", on ? "text-white" : "text-gray-300 hover:bg-white/5 hover:text-white")}><Icon aria-hidden className="size-4" />{label}{href === "/inbox" && <InboxCount />}</Link>)}
          </Popover>
        </div>
      </nav>
    </header>
  );
}
