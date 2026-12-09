"use client";
import { appPath, unscopedPath } from "@stash/schema";
/**
 * Pill nav with search (owner: A), after board-1440.png: a floating gray-900 pill with the wordmark on the
 * left and links on the right; the search pill uses backdrop-blur-[50px], rounded-full, 1.5px border.
 * Hotkeys: / and Cmd/Ctrl+K focus search, H home, B boards. Esc in the field blurs it.
 * Below 600px (board-390.png) Savee shows the wordmark, one pill and a two-line menu button. We keep the search
 * field in that pill (our nav decision) and put Boards, Canvas and New behind the menu button.
 */
import { Equal, LayoutGrid, Search, Shapes, SquarePlus, X } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { cn } from "@/lib/cn";
import { hasOpenTrap } from "./focus-trap";
import { useHotkey } from "./hotkeys";
import { RecentSearches, useRecordSearch } from "./pills/RecentSearches";
import { Popover } from "./Popover";

export function Nav() {
  const router = useRouter();
  const pathname = unscopedPath(usePathname() ?? "/");
  const params = useSearchParams();
  const urlQ = pathname === "/search" ? (params.get("q") ?? "") : "";
  const [q, setQ] = useState(urlQ);
  const input = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState(false);
  const closeMenu = useCallback(() => setMenu(false), []);
  const [focused, setFocused] = useState(false);
  const record = useRecordSearch();
  useEffect(() => setQ(urlQ), [urlQ]);
  useEffect(() => setMenu(false), [pathname]);

  useHotkey("/", () => input.current?.focus());
  useHotkey("h", () => router.push(appPath("/")));
  useHotkey("b", () => router.push(appPath("/boards")));
  useEffect(() => {
    // Cmd/Ctrl+K is a separate window listener, as on Savee.
    const onKey = (e: KeyboardEvent) => {
      // A dialog holds focus: Cmd+K must not pull it out to the search field behind the dialog.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !hasOpenTrap()) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    go(q);
  };
  const go = (raw: string) => {
    const t = raw.trim();
    if (t) record.mutate(t);
    input.current?.blur();
    router.push(appPath(t ? `/search?q=${encodeURIComponent(t)}` : "/search"));
  };

  const link = (href: string, active: boolean) =>
    cn("inline-flex h-10 items-center gap-2 rounded-full px-3 text-sm2 font-medium transition-colors duration-over", active ? "text-white" : "text-gray-400 hover:text-white");

  return (
    <header className="sticky top-0 z-30 flex items-center justify-center px-4 pt-[18px] min-[600px]:px-page">
      <nav
        aria-label="Main"
        data-testid="nav-pill"
        className="flex h-16 w-full max-w-[740px] items-center gap-2 rounded-full bg-gray-900/90 pr-2 pl-6 backdrop-blur-[50px]"
      >
        <Link href="/" data-testid="nav-home" aria-label="Stash House home (H)" className="shrink-0 text-xl font-semibold tracking-tight text-white min-[600px]:text-2xl">
          Stash House
        </Link>
        <form role="search" onSubmit={submit} className="relative ml-2 min-w-0 flex-1">
          <label className="flex h-10 items-center gap-2 rounded-full border-[1.5px] border-white/10 bg-white/5 px-3 backdrop-blur-[50px] focus-within:border-white/25">
            <Search aria-hidden className="size-4 shrink-0 text-gray-400" />
            <span className="sr-only">Search the library</span>
            <input
              ref={input}
              type="search"
              name="q"
              data-testid="nav-search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  // Escape leaves the field only; preventDefault keeps the page-level Escape (grid, modal) from firing too.
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
              placeholder="Search fonts, kits, motion…"
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-sm text-white placeholder:text-gray-500 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            <kbd className="hidden h-6 items-center rounded-md border border-gray-700 bg-gray-800 px-1.5 text-xs font-medium text-gray-300 sm:inline-flex">/</kbd>
          </label>
          <RecentSearches open={focused} filter={q} onPick={(r) => (setQ(r), go(r))} />
        </form>
        <Link
          href="/boards"
          data-testid="nav-boards"
          aria-label="Boards (B)"
          className={cn(link("/boards", pathname.startsWith("/boards") || pathname.startsWith("/b/")), "hidden sm:inline-flex")}
        >
          Boards
        </Link>
        <Link href="/canvas/main" data-testid="nav-canvas" aria-label="Canvas" className={cn(link("/canvas", false), "hidden sm:inline-flex")}>
          <Shapes aria-hidden className="size-4 sm:hidden" />
          <span className="hidden sm:inline">Canvas</span>
        </Link>
        <Link href="/new" data-testid="nav-new" aria-label="New item" className={cn(link("/new", pathname === "/new"), "hidden md:inline-flex")}>
          <SquarePlus aria-hidden className="size-4" />
        </Link>
        <div className="relative sm:hidden">
          <button
            type="button"
            data-testid="nav-menu"
            aria-label={menu ? "Close menu" : "Menu"}
            aria-haspopup="dialog"
            aria-expanded={menu}
            onClick={() => setMenu((v) => !v)}
            className="inline-flex size-12 items-center justify-center rounded-full text-white transition-colors duration-over hover:bg-white/5"
          >
            {menu ? <X aria-hidden className="size-6" strokeWidth={1.5} /> : <Equal aria-hidden className="size-7" strokeWidth={1.5} />}
          </button>
          <Popover open={menu} onClose={closeMenu} label="Menu" testId="nav-menu-panel" className="mt-4 w-52 -mr-2">
            {[
              { href: "/boards", label: "Boards", Icon: LayoutGrid, on: pathname.startsWith("/boards") || pathname.startsWith("/b/") },
              { href: "/canvas/main", label: "Canvas", Icon: Shapes, on: pathname.startsWith("/canvas") },
              { href: "/new", label: "New item", Icon: SquarePlus, on: pathname === "/new" },
            ].map(({ href, label, Icon, on }) => (
              <Link
                key={href}
                href={href}
                data-testid={`nav-menu-${label.split(" ")[0]!.toLowerCase()}`}
                onClick={closeMenu}
                aria-current={on ? "page" : undefined}
                className={cn("flex h-11 items-center gap-3 rounded-xl px-3 text-sm2", on ? "text-white" : "text-gray-300 hover:bg-white/5 hover:text-white")}
              >
                <Icon aria-hidden className="size-4" />
                {label}
              </Link>
            ))}
          </Popover>
        </div>
      </nav>
    </header>
  );
}
