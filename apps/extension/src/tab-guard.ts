/**
 * Capture tab guard (review 2z B1). captureVisibleTab takes the pixels of the window's ACTIVE tab, not of a tab id, so a
 * tab switch or a navigation during a capture could save another page's pixels under this page's URL. The guard
 * records the tab at the start (tab id, URL, document id) and every capture step checks it again before and after;
 * any change throws TabChanged and the capture is discarded. No chrome.* here (node --test); the reader is injected.
 *
 * Polling alone misses a switch away and back between two checks, so the guard also listens while the capture runs
 * (verify round): any activation in the window, a navigation, reload or close of the tab marks the guard spoiled, and
 * every later check throws. Focus moving to another window is not listened to: captureVisibleTab(windowId) takes that
 * window's active tab whether or not the window has focus, so focus does not change which pixels are taken.
 */
export const TAB_CHANGED_MESSAGE = "Capture cancelled: the tab changed.";

export class TabChanged extends Error {
  constructor() {
    super(TAB_CHANGED_MESSAGE);
    this.name = "TabChanged";
  }
}

/** The facts that make a tab "the same page": which tab is active in the window, its URL and its document. */
export interface TabFacts {
  /** Id of the window's active tab (undefined when none). */
  activeTabId: number | undefined;
  url: string | undefined;
  /** Chrome's id of the top document (changes on every navigation and reload). */
  documentId: string | undefined;
}

export interface TabGuard {
  /** Throws TabChanged unless the window's active tab is still the start tab, on the same URL and document. */
  check(): Promise<void>;
  /** Stops listening (call when the capture ends, done or not). */
  release(): void;
  /** Settles when a tab event spoils the guard (never, while the tab stays put). */
  lost: Promise<void>;
}

/** Subscribes to tab events, calling `spoil` on any that can change the captured pixels; returns the unsubscribe. */
export type TabWatch = (spoil: () => void) => () => void;

type Listener<A extends unknown[]> = { addListener(cb: (...args: A) => void): void; removeListener(cb: (...args: A) => void): void };
export interface TabEvents {
  onActivated: Listener<[info: { tabId: number; windowId: number }]>;
  onUpdated: Listener<[tabId: number, change: { url?: string; status?: string }]>;
  onRemoved: Listener<[tabId: number]>;
}

/** The watch for one tab in one window over chrome.tabs-shaped events (injected for tests). */
export function tabWatch(tabId: number, windowId: number, events: TabEvents): TabWatch {
  return (spoil) => {
    const activated = (info: { windowId: number }) => {
      if (info.windowId === windowId) spoil();
    };
    const updated = (id: number, change: { url?: string; status?: string }) => {
      if (id === tabId && (change.url !== undefined || change.status === "loading")) spoil();
    };
    const removed = (id: number) => {
      if (id === tabId) spoil();
    };
    events.onActivated.addListener(activated);
    events.onUpdated.addListener(updated);
    events.onRemoved.addListener(removed);
    return () => {
      events.onActivated.removeListener(activated);
      events.onUpdated.removeListener(updated);
      events.onRemoved.removeListener(removed);
    };
  };
}

/** Starts listening, then reads the start facts; the tab asked for must be the window's active tab. */
export async function tabGuard(tabId: number, read: () => Promise<TabFacts>, watch: TabWatch = () => () => undefined): Promise<TabGuard> {
  let spoiled = false;
  let markLost = () => undefined as void;
  const lost = new Promise<void>((r) => (markLost = r));
  const stop = watch(() => {
    spoiled = true;
    markLost();
  });
  try {
    const start = await read();
    if (spoiled || start.activeTabId !== tabId || start.url === undefined) throw new TabChanged();
    return {
      async check() {
        if (spoiled) throw new TabChanged();
        // A page that cannot be read now (mid-reload: "Frame with ID 0 was removed.") is not the start page.
        const now = await read().catch(() => {
          throw new TabChanged();
        });
        if (spoiled || now.activeTabId !== tabId || now.url !== start.url || now.documentId !== start.documentId) throw new TabChanged();
      },
      release: stop,
      lost,
    };
  } catch (e) {
    stop();
    throw e;
  }
}

/** One frame: check, capture, check. A switch during the capture is caught by the second check. */
export async function guardedGrab<T>(guard: TabGuard, capture: () => Promise<T>): Promise<T> {
  await guard.check();
  const got = await capture();
  await guard.check();
  return got;
}

/**
 * A region pick raced against the guard (real-Chrome D3, D5). The pick waits on the person, so a tab switch during it
 * ends it at once: the overlay is taken down (best effort; the tab may be gone) and TabChanged is thrown, rather than
 * the panel staying busy until the person comes back. A pick that ends with no region (null) or dies with its page is
 * checked against the guard, so a reload reads as a tab change, not as the person's Esc (in real Chrome a reload ends
 * the pick with null and the page then cannot be read; check() reads that as a tab change). `settleMs` is how long a
 * failed pick waits for the tab event that explains it.
 */
export async function guardedPick<T>(
  guard: TabGuard,
  pick: () => Promise<T | null>,
  cancel: () => Promise<unknown>,
  settleMs = 1000,
): Promise<T | null> {
  const picking = pick();
  picking.catch(() => undefined); // it may still fail after the race is lost
  let picked: T | null;
  try {
    picked = await Promise.race([picking, guard.lost.then(() => Promise.reject(new TabChanged()))]);
  } catch (e) {
    if (e instanceof TabChanged) {
      await cancel().catch(() => undefined);
      throw e;
    }
    // The script can die with its page before Chrome reports the reload: wait a moment for the tab event.
    await Promise.race([guard.lost, new Promise((r) => setTimeout(r, settleMs))]);
    await guard.check();
    throw e;
  }
  if (picked === null) await guard.check();
  return picked;
}
