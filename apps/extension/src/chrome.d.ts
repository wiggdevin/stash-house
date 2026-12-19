declare namespace chrome {
  type Listener<A extends unknown[], R = void> = { addListener(cb: (...args: A) => R): void; removeListener(cb: (...args: A) => R): void };
  type StorageArea = { get(keys: string | string[] | null): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(keys: string | string[]): Promise<void> };
  namespace tabs {
    interface Tab { id?: number; windowId: number; url?: string; title?: string; active: boolean }
    function query(q: { active?: boolean; currentWindow?: boolean; windowId?: number; url?: string[] }): Promise<Tab[]>;
    function create(p: { url: string }): Promise<Tab>;
    function get(tabId: number): Promise<Tab>;
    function captureVisibleTab(windowId: number, o: { format: "png" | "jpeg" }): Promise<string>;
    function sendMessage(tabId: number, msg: unknown): Promise<unknown>;
    const onActivated: Listener<[{ tabId: number; windowId: number }]>;
    const onUpdated: Listener<[number, { url?: string; status?: string }, Tab]>;
    const onRemoved: Listener<[number, { windowId: number; isWindowClosing: boolean }]>;
    const onReplaced: Listener<[number, number]>;
  }
  namespace runtime {
    const id: string;
    interface MessageSender { id?: string; url?: string; tab?: tabs.Tab; frameId?: number; documentId?: string }
    function getManifest(): { version: string; action?: { default_title?: string } };
    function sendMessage<T = unknown>(msg: unknown): Promise<T>;
    const onMessage: Listener<[unknown, MessageSender, (r: unknown) => void], boolean | void>;
    const onInstalled: Listener<[]>;
    const onStartup: Listener<[]>;
  }
  namespace storage { const local: StorageArea; const session: StorageArea; }
  namespace action {
    const onClicked: Listener<[tabs.Tab]>;
    function setBadgeText(p: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(p: { color: string; tabId?: number }): Promise<void>;
    function setTitle(p: { title: string; tabId?: number }): Promise<void>;
  }
  namespace commands { const onCommand: Listener<[string, tabs.Tab?]>; }
  namespace sidePanel {
    function open(p: { windowId?: number }): Promise<void>;
    function setPanelBehavior(p: { openPanelOnActionClick: boolean }): Promise<void>;
  }
  namespace contextMenus {
    interface OnClickData { menuItemId: string | number; srcUrl?: string; pageUrl?: string; frameUrl?: string; linkUrl?: string; frameId?: number }
    function create(p: { id: string; title: string; contexts: ("image" | "video" | "link" | "page")[] }): void;
    function removeAll(): Promise<void>;
    const onClicked: Listener<[OnClickData, tabs.Tab?]>;
  }
  namespace scripting {
    interface InjectionResult<T> { result?: T; documentId?: string; frameId?: number }
    type InjectionTarget = { tabId: number; frameIds?: number[]; documentIds?: string[] };
    function executeScript<A extends unknown[], T>(p: { target: InjectionTarget; func: (...args: A) => T | Promise<T>; args?: A; injectImmediately?: boolean }): Promise<InjectionResult<Awaited<T>>[]>;
    function executeScript(p: { target: { tabId: number }; files: string[] }): Promise<InjectionResult<unknown>[]>;
    interface RegisteredContentScript { id: string; js?: string[]; matches?: string[]; excludeMatches?: string[]; runAt?: "document_start" | "document_end" | "document_idle"; allFrames?: boolean; persistAcrossSessions?: boolean }
    function registerContentScripts(s: RegisteredContentScript[]): Promise<void>;
    function unregisterContentScripts(f?: { ids?: string[] }): Promise<void>;
    function getRegisteredContentScripts(f?: { ids?: string[] }): Promise<RegisteredContentScript[]>;
    function updateContentScripts(s: (Partial<RegisteredContentScript> & { id: string })[]): Promise<void>;
  }
  namespace permissions {
    function contains(p: { origins?: string[] }): Promise<boolean>;
    function request(p: { origins?: string[] }): Promise<boolean>;
    function remove(p: { origins?: string[] }): Promise<boolean>;
    const onRemoved: Listener<[{ origins?: string[] }]>;
  }
}
