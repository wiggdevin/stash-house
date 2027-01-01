export const TAB_CHANGED_MESSAGE = "Capture cancelled: the tab changed.";
export class TabChanged extends Error { constructor() { super(TAB_CHANGED_MESSAGE); this.name = "TabChanged"; } }

export interface TabFacts { activeTabId: number | undefined; url: string | undefined; documentId: string | undefined }
export interface TabGuard { readonly documentId: string | undefined; check(): Promise<void>; release(): void; lost: Promise<void> }
type TabWatch = (spoil: () => void) => () => void;
export type Listener<A extends unknown[]> = { addListener(cb: (...args: A) => void): void; removeListener(cb: (...args: A) => void): void };
export interface TabEvents {
  onActivated: Listener<[{ tabId: number; windowId: number }]>;
  onUpdated: Listener<[number, { url?: string; status?: string }]>;
  onRemoved: Listener<[number]>;
}

export const on = <A extends unknown[]>(ev: Listener<A>, cb: (...args: A) => void) => (ev.addListener(cb), () => ev.removeListener(cb));

export const tabWatch = (tabId: number, windowId: number, events: TabEvents): TabWatch => (spoil) => {
  const offs = [
    on(events.onActivated, (i) => { if (i.windowId === windowId) spoil(); }),
    on(events.onUpdated, (id, c) => { if (id === tabId && (c.url !== undefined || c.status === "loading")) spoil(); }),
    on(events.onRemoved, (id) => { if (id === tabId) spoil(); }),
  ];
  return () => offs.forEach((f) => f());
};

export async function tabGuard(tabId: number, read: () => Promise<TabFacts>, watch: TabWatch = () => () => undefined): Promise<TabGuard> {
  let spoiled = false, markLost = () => {};
  const lost = new Promise<void>((r) => (markLost = r));
  const stop = watch(() => { spoiled = true; markLost(); });
  try {
    const start = await read();
    if (spoiled || start.activeTabId !== tabId || start.url === undefined) throw new TabChanged();
    return {
      documentId: start.documentId,
      async check() {
        if (spoiled) throw new TabChanged();
        const now = await read().catch(() => { throw new TabChanged(); });
        if (spoiled || now.activeTabId !== tabId || now.url !== start.url || now.documentId !== start.documentId) throw new TabChanged();
      },
      release: stop, lost,
    };
  } catch (e) { stop(); throw e; }
}

export async function guardedGrab<T>(guard: TabGuard, capture: () => Promise<T>): Promise<T> {
  await guard.check();
  const got = await capture();
  await guard.check();
  return got;
}

export async function guardedPick<T>(guard: TabGuard, pick: () => Promise<T | null>, cancel: () => Promise<unknown>, settleMs = 1000): Promise<T | null> {
  const picking = pick();
  picking.catch(() => undefined);
  let picked: T | null;
  try { picked = await Promise.race([picking, guard.lost.then(() => Promise.reject(new TabChanged()))]); }
  catch (e) {
    if (e instanceof TabChanged) { await cancel().catch(() => undefined); throw e; }
    await Promise.race([guard.lost, new Promise((r) => setTimeout(r, settleMs))]);
    await guard.check();
    throw e;
  }
  if (picked === null) await guard.check();
  return picked;
}
