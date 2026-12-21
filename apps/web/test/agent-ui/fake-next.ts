import { vi, type Mock } from "vitest";

/**
 * A stand-in for Next's app router, for the parts of it the client bridge depends on (Next 16.5,
 * next/dist/client/components/app-router.js, sequential-router-queue.js and router-reducer/reducers/restore-reducer.js):
 *
 * - Every commit writes history the way HistoryUpdater does: pushState for a push to another address, replaceState
 *   otherwise, with `__NA: true` and a fresh `{tree, renderedSearch}` object. Next renders the commit's tree, which this
 *   stand-in records as the route it shows (`shown()`, and `data-next-route` on the body): the content, not the address.
 * - A navigation (router.push or replace) is pending until its data arrives (`delayMs`), and the newest one wins: a
 *   newer navigation, restore or traversal drops it.
 * - history.pushState and replaceState from the app (or the bridge) are patched as Next patches them: a write with
 *   `__NA` passes straight through; any other gets the current entry's `__NA` and state object copied in, and Next
 *   restores a view at the written address. The restore uses the tree in that copied state, dropping whatever is
 *   pending. At an entry without state (one a fragment link made) it keeps the tree of Next's newest state: with a
 *   navigation pending, that is the pending one, which then renders, when its data arrives, under the restored address.
 *   The restore commits a moment later (`restoreDelayMs`, by default the next task), as React renders it.
 * - With `syncTraversalRestore`, a traversal's restore commits inside Next's own popstate listener, before any
 *   listener the page adds later: React 19 renders a transition started during a popstate event at once (as it does in
 *   a real browser, where Next's listener is registered first and listeners on window run in the order added).
 * - A restore rebuilds the tree it commits, as Next does (its restore reducer and the traversal rebuild parts of the
 *   tree): the view is the same, but its tree is a new one, never seen before. Only a navigation commits a tree whose
 *   route can be read from the address it commits at.
 * - A popstate with `__NA` state is a traversal Next restores the same way (and `onTraverse` runs); a popstate without
 *   state (a fragment link, or a traversal to an entry one made) is ignored.
 * - `beforePopstate` runs before any other popstate listener the page adds after the stand-in is installed, as the
 *   browser updates navigation.currentEntry (and fires currententrychange) before popstate.
 */
export interface FakeNext {
  /** A navigation that has landed: Next commits a view of `href`, pushing an entry or replacing the current one. */
  commit(href: string, kind?: "push" | "replace"): void;
  /** router.push or replace: pending for `delayMs`, then committed unless something newer has taken its place. */
  navigate(href: string, kind: "push" | "replace", delayMs: number, onLand?: (href: string) => void): void;
  /** The app's (and the bridge's) replaceState calls that Next took as restores: every one without `__NA`. */
  readonly restores: Mock<(data: unknown, unused: string, url?: string | URL | null) => void>;
  /** The route whose content Next shows now. */
  shown(): string;
  /** The navigation Next has pending, if any: the route it will render. */
  pending(): string | null;
  /** Run after each traversal Next restores (a popstate with Next's state). */
  onTraverse: (() => void) | null;
  /** Run after each commit, with the route rendered and the address committed. */
  onRender: ((route: string, href: string) => void) | null;
  /** How long Next takes to commit a restore. */
  restoreDelayMs: number;
  /** A traversal's restore commits inside Next's popstate listener, as React 19 renders it in a real browser. */
  syncTraversalRestore: boolean;
  /** Runs first on every popstate (see above). */
  beforePopstate: ((event: PopStateEvent) => void) | null;
  uninstall(): void;
}

/** A tree: the route it shows, and, for one a restore rebuilt, what makes it new. */
type Tree = readonly [string, string, ...unknown[]];
interface Internals {
  readonly tree: Tree;
  readonly renderedSearch: string;
}

const addressOf = (href: string) => {
  const url = new URL(href, window.location.href);
  return `${url.pathname}${url.search}`;
};
const hrefOf = (href: string) => {
  const url = new URL(href, window.location.href);
  return `${url.pathname}${url.search}${url.hash}`;
};
const locationHref = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const treeFor = (route: string): Tree => ["fake-next", route];
const internalsOf = (state: unknown): Internals | null => {
  if (typeof state !== "object" || state === null) return null;
  const internals = (state as Record<string, unknown>).__PRIVATE_NEXTJS_INTERNALS_TREE;
  return typeof internals === "object" && internals !== null ? (internals as Internals) : null;
};

export function installFakeNext(at = "/"): FakeNext {
  const native = { push: History.prototype.pushState, replace: History.prototype.replaceState };
  const originalPush = (data: unknown, unused: string, url?: string | URL | null) => native.push.call(window.history, data, unused, url);
  const originalReplace = (data: unknown, unused: string, url?: string | URL | null) => native.replace.call(window.history, data, unused, url);
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
    return timer;
  };
  const stop = (timer: ReturnType<typeof setTimeout> | null) => {
    if (timer === null) return;
    clearTimeout(timer);
    timers.delete(timer);
  };

  let view: Tree = treeFor(addressOf(at));
  let rebuilt = 0;
  /** The same view under a new tree, as a restore commits it. */
  const rebuild = (tree: Tree): Tree => [tree[0], tree[1], { rebuilt: ++rebuilt }];
  let pending: { tree: Tree; href: string; kind: "push" | "replace"; requested: string; timer: ReturnType<typeof setTimeout>; onLand?: (href: string) => void } | null = null;
  let restoring: ReturnType<typeof setTimeout> | null = null;

  /** HistoryUpdater: the commit's history write, then the view it renders. */
  const write = (href: string, kind: "push" | "replace", tree: Tree, preserve: boolean) => {
    const current: unknown = window.history.state;
    const state = {
      ...(preserve && typeof current === "object" && current !== null ? current : {}),
      __NA: true,
      __PRIVATE_NEXTJS_INTERNALS_TREE: { tree, renderedSearch: new URL(tree[1], window.location.href).search },
    };
    if (kind === "push" && locationHref() !== hrefOf(href)) window.history.pushState(state, "", href);
    else window.history.replaceState(state, "", href);
    view = tree;
    document.body.dataset.nextRoute = tree[1];
    fake.onRender?.(tree[1], hrefOf(href));
  };
  const dropPending = () => {
    if (pending === null) return;
    stop(pending.timer);
    pending = null;
  };
  const dropRestore = () => {
    stop(restoring);
    restoring = null;
  };

  /** ACTION_RESTORE: the tree in the state given, or else the newest state's (a pending navigation's, if any). */
  const restore = (href: string, internals: Internals | null, preserve: boolean, sync = false) => {
    if (internals === null && pending !== null) {
      pending.href = href;
      pending.kind = "replace";
      return;
    }
    dropPending();
    const tree = rebuild(internals?.tree ?? view);
    dropRestore();
    if (sync) return write(href, "replace", tree, preserve);
    restoring = later(() => {
      restoring = null;
      write(href, "replace", tree, preserve);
    }, fake.restoreDelayMs);
  };

  const copyInternals = (data: unknown): Record<string, unknown> => {
    const out = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    const current: unknown = window.history.state;
    if (typeof current === "object" && current !== null) {
      const { __NA, __PRIVATE_NEXTJS_INTERNALS_TREE } = current as Record<string, unknown>;
      if (__NA) out.__NA = __NA;
      if (__PRIVATE_NEXTJS_INTERNALS_TREE) out.__PRIVATE_NEXTJS_INTERNALS_TREE = __PRIVATE_NEXTJS_INTERNALS_TREE;
    }
    return out;
  };
  const patched = (kind: "push" | "replace") =>
    function patchedHistoryWrite(data: unknown, unused: string, url?: string | URL | null) {
      const original = kind === "push" ? originalPush : originalReplace;
      const marked = typeof data === "object" && data !== null && ((data as Record<string, unknown>).__NA || (data as Record<string, unknown>)._N);
      if (marked) return original(data, unused, url);
      if (kind === "replace") fake.restores(data, unused, url);
      const copied = copyInternals(data);
      if (url !== undefined && url !== null) restore(hrefOf(String(url)), internalsOf(window.history.state), true);
      return original(copied, unused, url);
    };

  const traversed = (event: PopStateEvent) => {
    const state: unknown = event.state;
    if (state === null || state === undefined) return;
    if (!(state as Record<string, unknown>).__NA) return;
    restore(locationHref(), internalsOf(state), true, fake.syncTraversalRestore);
    fake.onTraverse?.();
  };
  // Chromium runs listeners on window in the order added, capture or not, so Next's (added at hydration) runs before
  // the bridge's; jsdom runs capture listeners first. The synchronous form therefore restores from this capture
  // listener, added before the bridge's.
  const beforePopState = (event: PopStateEvent) => {
    fake.beforePopstate?.(event);
    if (fake.syncTraversalRestore) traversed(event);
  };
  const onPopState = (event: PopStateEvent) => {
    if (!fake.syncTraversalRestore) traversed(event);
  };

  const fake: FakeNext = {
    commit(href, kind = "replace") {
      dropPending();
      dropRestore();
      write(href, kind, treeFor(addressOf(href)), false);
    },
    navigate(href, kind, delayMs, onLand) {
      dropPending();
      dropRestore();
      const nav = { tree: treeFor(addressOf(href)), href: hrefOf(href), kind, requested: hrefOf(href), onLand, timer: later(() => {
        if (pending !== nav) return;
        pending = null;
        write(nav.href, nav.kind, nav.tree, false);
        nav.onLand?.(nav.requested);
      }, delayMs) };
      pending = nav;
    },
    restores: vi.fn<(data: unknown, unused: string, url?: string | URL | null) => void>(),
    shown: () => view[1],
    pending: () => pending?.tree[1] ?? null,
    onTraverse: null,
    onRender: null,
    restoreDelayMs: 0,
    syncTraversalRestore: false,
    beforePopstate: null,
    uninstall() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      window.removeEventListener("popstate", beforePopState, { capture: true });
      window.removeEventListener("popstate", onPopState);
      window.history.pushState = native.push;
      window.history.replaceState = native.replace;
      delete document.body.dataset.nextRoute;
    },
  };

  window.history.pushState = patched("push") as History["pushState"];
  window.history.replaceState = patched("replace") as History["replaceState"];
  window.addEventListener("popstate", beforePopState, { capture: true });
  window.addEventListener("popstate", onPopState);
  // The page Next hydrated: its first commit replaces the entry it loaded on.
  write(at, "replace", view, false);
  return fake;
}
