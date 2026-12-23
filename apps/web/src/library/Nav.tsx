"use client";
import { appPath, unscopedPath } from "@stash/schema";
import { Compass, Equal, Inbox, LayoutGrid, Shapes, SquarePlus, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Tooltip } from "@/ui";
import { InboxCount } from "./Inbox";
import { SearchBar } from "./SearchBar";
import { useHotkey } from "./hotkeys";

import { Popover } from "./Popover";

export function Nav() {
  const router = useRouter(), pathname = unscopedPath(usePathname() ?? "/");
  const [menu, setMenu] = useState(false), closeMenu = useCallback(() => setMenu(false), []);
  useEffect(() => setMenu(false), [pathname]);
  useHotkey("h", () => router.push(appPath("/")));
  useHotkey("b", () => router.push(appPath("/boards")));
  const link = (active: boolean) => cn("inline-flex h-11 items-center gap-2 rounded-full px-3 text-sm2 font-medium transition-colors duration-over", active ? "text-white" : "text-gray-400 hover:text-white");
  const inspiration = pathname.startsWith("/inspiration");
  const navItems = [
    { href: "/boards", label: "Boards", Icon: LayoutGrid, on: pathname.startsWith("/boards") || pathname.startsWith("/b/") },
    { href: "/canvas", label: "Canvas", Icon: Shapes, on: pathname.startsWith("/canvas") },
    { href: "/new", label: "New item", Icon: SquarePlus, on: pathname === "/new" },
    { href: "/inspiration", label: "Inspiration", Icon: Compass, on: inspiration },
    { href: "/inbox", label: "Inbox", Icon: Inbox, on: pathname === "/inbox" },
  ];

  return (
    <header className="sticky top-0 z-30 flex items-center justify-center px-4 pt-[18px] min-[600px]:px-page">
      <nav aria-label="Main" data-testid="nav-pill" className="flex h-16 w-full max-w-[920px] items-center gap-2 rounded-full bg-gray-900/90 pr-2 pl-5 backdrop-blur-[50px]">
        <Link href="/" data-testid="nav-home" aria-label="Stash House home (H)" className="shrink-0 text-xl font-semibold tracking-tight text-white min-[600px]:text-2xl">Stash<span className="max-sm:sr-only"> House</span></Link>
        <SearchBar />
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
          <button type="button" data-testid="nav-menu" aria-label={menu ? "Close menu" : "Menu"} aria-haspopup="dialog" aria-expanded={menu} onClick={() => setMenu((v) => !v)} className="inline-flex size-12 items-center justify-center rounded-full text-white transition-colors duration-over hover:bg-white/5">{menu ? <X aria-hidden className="size-6" strokeWidth={1.5} /> : <Equal aria-hidden className="size-7" strokeWidth={1.5} />}</button>
          <Popover open={menu} onClose={closeMenu} label="Menu" testId="nav-menu-panel" className="mt-4 w-52 -mr-2">
            {navItems.map(({ href, label, Icon, on }) => <Link key={href} href={href} data-testid={`nav-menu-${label.split(" ")[0]!.toLowerCase()}`} onClick={closeMenu} aria-current={on ? "page" : undefined} className={cn("flex h-11 items-center gap-3 rounded-xl px-3 text-sm2", on ? "text-white" : "text-gray-300 hover:bg-white/5 hover:text-white")}><Icon aria-hidden className="size-4" />{label}{href === "/inbox" && <InboxCount />}</Link>)}
          </Popover>
        </div>
      </nav>
    </header>
  );
}
