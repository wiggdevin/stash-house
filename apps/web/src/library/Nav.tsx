"use client";
import { appPath, unscopedPath } from "@stash/schema";
import { Compass, Equal, Inbox, LayoutDashboard, LayoutGrid, SquarePlay, SquarePlus, X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useState } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, Row, Tooltip } from "@/ui";
import { InboxCount } from "./Inbox";
import { useHotkey } from "./hotkeys";
import { Popover } from "./Popover";
import { useNavScroll } from "./use-nav-scroll";

export function Nav() {
  const router = useRouter(), path = usePathname() ?? "/", pathname = unscopedPath(path);
  const route = `${path}?${useSearchParams()}`;
  const [menu, setMenu] = useState(false), closeMenu = useCallback(() => setMenu(false), []);
  const header = useNavScroll(route, menu, closeMenu);
  useHotkey("h", () => router.push(appPath("/")));
  useHotkey("b", () => router.push(appPath("/boards")));
  const link = (active: boolean) => cn("hidden md:inline-flex h-11 items-center gap-2 rounded-control px-3 text-sm2 font-medium transition-colors duration-over", active ? "text-white" : "text-gray-400 hover:text-white");
  const current = (on: boolean) => on ? "page" as const : undefined;
  // Motion runs the agents of this machine, so it is there for whoever may use them.
  const { agent } = useAgentCapabilities();
  const wide = [
    { href: "/inspiration", label: "Inspiration", Icon: Compass, on: pathname.startsWith("/inspiration") },
    ...(agent ? [{ href: "/motion", label: "Motion", Icon: SquarePlay, on: pathname.startsWith("/motion") }] : []),
  ];
  const navItems = [
    { href: "/boards", label: "Boards", Icon: LayoutGrid, on: pathname.startsWith("/boards") || pathname.startsWith("/b/") },
    { href: "/canvas", label: "Canvas", Icon: LayoutDashboard, on: pathname.startsWith("/canvas") },
    { href: "/new", label: "New item", Icon: SquarePlus, on: pathname === "/new" },
    { href: "/inbox", label: "Inbox", Icon: Inbox, on: pathname === "/inbox" },
    ...wide,
  ];

  return (
    <header ref={header} className="browse-nav sticky top-0 z-30 flex items-center justify-center px-(--bar-edge) pt-[18px]">
      <nav aria-label="Main" data-testid="nav-pill" className="browse-bar flex h-16 w-full items-center gap-2 pr-2 pl-5">
        <Link href="/" data-testid="nav-home" aria-label="Stash House home (H)" className="mr-auto shrink-0 text-xl font-semibold tracking-tight text-white min-[600px]:text-2xl">Stash<span> House</span></Link>
        <Link href="/inbox" aria-current={current(navItems[3]!.on)} className={link(navItems[3]!.on)}>Inbox <InboxCount /></Link>
        <Link href="/boards" data-testid="nav-boards" aria-label="Boards (B)" aria-current={current(navItems[0]!.on)} className={link(navItems[0]!.on)}>Boards</Link>
        <Link href="/canvas" data-testid="nav-canvas" aria-label="Canvas" aria-current={current(navItems[1]!.on)} className={link(navItems[1]!.on)}>Canvas</Link>
        {wide.map(({ href, label, Icon, on }) => <Tooltip key={href} label={label}>
          <Link href={href} data-testid={`nav-${label.toLowerCase()}`} aria-label={label} aria-current={current(on)}
            className={cn(link(on), "min-w-11 justify-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 motion-safe:active:scale-[0.97]")}>
            <Icon aria-hidden className="size-4 lg:hidden" /><span className="max-lg:sr-only">{label}</span>
          </Link>
        </Tooltip>)}
        <Tooltip label="New item">
          <Link href="/new" data-testid="nav-new" aria-label="New item" aria-current={current(navItems[2]!.on)} className={link(navItems[2]!.on)}><SquarePlus aria-hidden className="size-4" /></Link>
        </Tooltip>
        <div className="relative md:hidden">
          <Button variant="quiet" size="lg" data-testid="nav-menu" aria-label={menu ? "Close menu" : "Menu"} aria-haspopup="dialog" aria-expanded={menu} onClick={() => setMenu((v) => !v)} className="size-12 p-0 text-white">{menu ? <X aria-hidden className="size-6" strokeWidth={1.5} /> : <Equal aria-hidden className="size-7" strokeWidth={1.5} />}</Button>
          <Popover open={menu} onClose={closeMenu} label="Menu" testId="nav-menu-panel" className="mt-4 -mr-2 w-52 rounded-card border-0 bg-raised backdrop-blur-none inner-rim">
            {navItems.map(({ href, label, Icon, on }) => <Row key={href} asChild className={cn(on && "bg-white/10 text-white")}><Link href={href} data-testid={`nav-menu-${label.split(" ")[0]!.toLowerCase()}`} onClick={closeMenu} aria-current={current(on)}><Icon aria-hidden className="size-4" />{label}{href === "/inbox" && <InboxCount />}</Link></Row>)}
          </Popover>
        </div>
      </nav>
    </header>
  );
}
