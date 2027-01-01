import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
export const src = (p: string) => readFileSync(join(here, "..", p), "utf8");
export const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

export const REMOTE = "https://stash.example.test:5690", REMOTE_PATTERN = "https://stash.example.test/*";
export const OTHER = "https://other.example.test", OTHER_PATTERN = "https://other.example.test/*";
export const LOOP = "http://127.0.0.1:5340", PAGE = "https://page.example/gallery";
export const TOKEN = "shx_" + "a".repeat(43), TOKEN_2 = "shx_" + "b".repeat(43);
export const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);

export const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
export const json = (b: object, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
export const pngRes = () => new Response(PNG, { headers: { "content-type": "image/png" } });
export const FUTURE_EXPIRES = new Date(Date.now() + 365 * 86_400_000).toISOString();
export const tokenBody = (token = TOKEN_2, tokenId = "t2") => ({ token, tokenId, scopes: [], expiresAt: FUTURE_EXPIRES });
export const paired = (server: string, extra: object = {}) => ({ serverUrl: server, token: TOKEN, tokenId: "t1", expiresAt: FUTURE_EXPIRES, tokenOrigin: server, ...extra });
export const pairedOld = (server: string | undefined, extra: object = {}) => ({ ...(server ? { serverUrl: server } : {}), token: TOKEN, tokenId: "t1", expiresAt: FUTURE_EXPIRES, ...extra });
export const pending = (origin: string, extra: object = {}) => ({ pairId: "pr_1", verifier: "v".repeat(43), userCode: "ABCD-EF23", expiresAt: FUTURE_EXPIRES, origin, ...extra });

export function gate<T = void>() { let open!: (v: T) => void; return { wait: new Promise<T>((r) => (open = r)), open }; }
export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
export const settle = async (n = 15) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
export const until = async (ok: () => boolean, limit = 400) => { for (let i = 0; i < limit && !ok(); i++) await tick(5); assert.ok(ok(), "timed out"); };
export const covers = (wide: string, narrow: string) => {
  const [ws, wh] = wide.split(/:\/\/|\//), [ns, nh] = narrow.split(/:\/\/|\//);
  return (ws === "*" || ws === ns) && (wh === "*" || wh === nh || (wh!.startsWith("*.") && nh!.endsWith(wh!.slice(1))));
};

export async function withFetch<T>(fake: (u: string, init: RequestInit) => Response | Promise<Response>, fn: (calls: { url: string; init: RequestInit }[]) => Promise<T>) {
  const real = globalThis.fetch, calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (u: RequestInfo | URL, init: RequestInit = {}) => (calls.push({ url: String(u), init }), fake(String(u), init))) as typeof fetch;
  try { return await fn(calls); } finally { globalThis.fetch = real; }
}

export function fakeTabEvents() {
  const mk = <A extends unknown[]>() => {
    const ls = new Set<(...a: A) => void>();
    return { ls, addListener: (cb: (...a: A) => void) => void ls.add(cb), removeListener: (cb: (...a: A) => void) => void ls.delete(cb), fire: (...a: A) => ls.forEach((cb) => cb(...a)) };
  };
  const onActivated = mk<[{ tabId: number; windowId: number }]>(), onUpdated = mk<[number, { url?: string; status?: string }]>(), onRemoved = mk<[number]>(), onReplaced = mk<[number, number]>();
  return { onActivated, onUpdated, onRemoved, onReplaced, count: () => onActivated.ls.size + onUpdated.ls.size + onRemoved.ls.size + onReplaced.ls.size };
}

const bundles = new Map<string, string>();
let loads = 0;
export async function loadBundle(relPath: string) {
  let code = bundles.get(relPath);
  if (!code) bundles.set(relPath, (code = (await build({ entryPoints: [join(here, "..", relPath)], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text));
  const file = join(tmpdir(), `saver-test-${process.pid}-${++loads}.mjs`);
  writeFileSync(file, code);
  try { await import(pathToFileURL(file).href); } finally { rmSync(file, { force: true }); }
}

export class DomEl {
  static base = PAGE;
  tagName: string; localName: string; namespaceURI = "http://www.w3.org/1999/xhtml"; nodeType = 1; queried = 0;
  parentElement: DomEl | null = null; parentNode: unknown = null; children: DomEl[] = []; shadowRoot: DomEl | null = null;
  attrs: Record<string, string>; props: Record<string, unknown> = {}; style: Record<string, string> = {};
  rect = { left: 0, top: 0, width: 0, height: 0 };
  constructor(tag: string, attrs: Record<string, string> = {}, kids: DomEl[] = []) {
    this.localName = tag; this.tagName = tag.toUpperCase(); this.attrs = attrs;
    for (const k of kids) this.append(k);
  }
  append(...kids: DomEl[]) { for (const k of kids) { k.parentElement = k.parentNode = this; this.children.push(k); } return this; }
  getAttribute(n: string) { return this.attrs[n] ?? null; }
  get attributes() {
    const ns = (n: string) => n.startsWith("xlink:") ? "http://www.w3.org/1999/xlink" : n.startsWith("xml:") ? "http://www.w3.org/XML/1998/namespace" : n === "xmlns" || n.startsWith("xmlns:") ? "http://www.w3.org/2000/xmlns/" : null;
    return Object.entries(this.attrs).map(([name, value]) => ({ name, value, localName: name.includes(":") ? name.slice(name.indexOf(":") + 1) : name, namespaceURI: ns(name) }));
  }
  getBoundingClientRect() { const r = this.rect; return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height }; }
  querySelectorAll(sel: string): DomEl[] {
    if (sel === "video") this.queried++;
    const out: DomEl[] = [], names = sel.split(",").map((s) => s.trim().toUpperCase());
    const walk = (n: DomEl) => n.children.forEach((c) => ((sel === "*" || names.includes(c.tagName)) && out.push(c), walk(c)));
    walk(this); return out;
  }
  closest(sel: string): DomEl | null {
    const names = sel.split(",").map((s) => s.trim().replace(/\[.*\]$/, "").toUpperCase());
    for (let n: DomEl | null = this; n; n = n.parentElement) if (names.includes(n.tagName) && (!sel.includes("[href]") || n.attrs.href !== undefined)) return n;
    return null;
  }
  get href() { return this.attrs.href === undefined ? "" : new URL(this.attrs.href, DomEl.base).href; }
  get src() { return this.attrs.src === undefined ? "" : new URL(this.attrs.src, DomEl.base).href; }
  get poster() { return this.attrs.poster === undefined ? "" : new URL(this.attrs.poster, DomEl.base).href; }
  get srcset() { return this.attrs.srcset ?? ""; } get media() { return this.attrs.media ?? ""; }
  get type() { return this.attrs.type ?? ""; } get alt() { return this.attrs.alt ?? ""; }
  get currentSrc() { return (this.props.currentSrc as string | undefined) ?? (this.tagName === "IMG" ? this.src : ""); }
  get naturalWidth() { return (this.props.naturalWidth as number) ?? 0; } get naturalHeight() { return (this.props.naturalHeight as number) ?? 0; }
  get width() { return this.rect.width; } get height() { return this.rect.height; }
  get videoWidth() { return (this.props.videoWidth as number) ?? 0; } get videoHeight() { return (this.props.videoHeight as number) ?? 0; }
  get duration() { return (this.props.duration as number) ?? NaN; }
  get mediaKeys() { return (this.props.mediaKeys as unknown) ?? null; } get srcObject() { return (this.props.srcObject as unknown) ?? null; }
  get outerHTML() { return `<${this.tagName.toLowerCase()} ${Object.entries(this.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}>${this.children.map((c) => c.outerHTML).join("")}</${this.tagName.toLowerCase()}>`; }
}
export const sized = <T extends DomEl>(e: T, w: number, h: number, left = 0, top = 0) => ((e.rect = { left, top, width: w, height: h }), e);
export const mkImg = (src: string, w: number, h: number, attrs: Record<string, string> = {}) => { const i = sized(new DomEl("img", { src, ...attrs }), w, h); i.props.naturalWidth = w * 2; i.props.naturalHeight = h * 2; return i; };
export const sv = (tag: string, attrs: Record<string, string> = {}, kids: DomEl[] = []) => { const e = new DomEl(tag, attrs, kids); e.namespaceURI = "http://www.w3.org/2000/svg"; return e; };
export function inPage<T>(fn: (...a: any[]) => T, body: DomEl, args: unknown[] = [], extra: { base?: string; og?: string; images?: unknown[]; matchMedia?: (q: string) => { matches: boolean }; DOMParser?: unknown } = {}): T {
  DomEl.base = extra.base ?? PAGE;
  const html = new DomEl("html", {}, [body]);
  const document = {
    title: "Gallery", images: extra.images ?? html.querySelectorAll("img"), baseURI: DomEl.base, documentElement: html, body,
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    querySelector: (s: string) => (extra.og && s.includes("og:image") ? { content: extra.og } : null),
    getElementById: (id: string) => html.querySelectorAll("*").find((e) => e.attrs.id === id) ?? null,
  };
  const getComputedStyle = (e: DomEl) => ({ backgroundImage: e.style.backgroundImage ?? "none", getPropertyValue: (p: string) => e.style[p] ?? "" });
  const matchMedia = extra.matchMedia ?? ((q: string) => ({ matches: q === "" || q === "(min-width: 600px)" }));
  return new Function("document", "location", "getComputedStyle", "matchMedia", "innerWidth", "innerHeight", "DOMParser", "args", `return (${fn.toString()})(...args);`)(
    document, { href: PAGE }, getComputedStyle, matchMedia, 1280, 800, extra.DOMParser, args,
  ) as T;
}

type Script = { id: string; matches?: string[]; excludeMatches?: string[]; persistAcrossSessions?: boolean };
export type Api = (url: URL, init: RequestInit) => Promise<Response | undefined> | Response | undefined;
export type TabState = { active: boolean; windowId: number; mainDoc: string; noAccess: boolean; mainFrame: number; answer: unknown };
export type WorkerOpts = {
  store?: Record<string, unknown>; session?: Record<string, unknown>; perms?: string[] | Set<string>;
  tabs?: { id: number; url: string; docUrl?: string; noScript?: boolean }[]; tabUrl?: string; scanItems?: unknown[];
  api?: Api; removeFails?: boolean; page?: (url: string, init?: RequestInit) => Promise<Response | void> | Response | void;
  inject?: Record<string, (args: unknown[], target: any) => unknown>; docs?: Record<string, string>; cors?: boolean;
  tab?: Partial<TabState>; probeGate?: () => Promise<void>;
};

export async function worker(opts: WorkerOpts = {}) {
  const all: Record<string, ((...a: any[]) => unknown)[]> = {};
  const listen = (name: string) => ({ addListener: (f: (...a: any[]) => unknown) => void (all[name] ??= []).push(f) });
  const store: Record<string, unknown> = { ...opts.store }, session: Record<string, unknown> = opts.session ?? {};
  const perms = opts.perms instanceof Set ? opts.perms : new Set<string>(["http://127.0.0.1/*", "http://localhost/*", ...(opts.perms ?? [])]);
  const log: string[] = [], removed: string[] = [], registered: Script[] = [], pageFetches: string[] = [], titles: string[] = [], badges: string[] = [], injected: string[] = [];
  const posts: { url: string; meta: any; file: Blob | null }[] = [], menus: any[] = [], updates: [string, object][] = [], scripts: { target: unknown; args: unknown[]; name: string }[] = [], probes: { injectImmediately?: boolean; target: unknown }[] = [];
  const tabOf = (id: number) => opts.tabs?.find((t) => t.id === id);
  const tabUrl = (id: number) => (tabOf(id) ? tabOf(id)!.url || undefined : (opts.tabUrl ?? "https://page.example.test/"));
  const tab: TabState = { active: true, windowId: 1, mainDoc: opts.docs && !("doc-1" in opts.docs) ? "doc-next" : "doc-1", noAccess: false, mainFrame: 0, answer: true, ...opts.tab };
  const holds = (o: string) => [...perms].some((p) => covers(p, o));
  const swChrome = {
    runtime: { id: "ext", getManifest: () => ({ version: "0.1.0", action: { default_title: "Stash House Saver" } }), onMessage: listen("message"), onInstalled: listen("installed"), onStartup: listen("startup") },
    action: { onClicked: listen("action"), setBadgeBackgroundColor: async () => {}, setBadgeText: async (o: { text: string }) => void badges.push(o.text), setTitle: async (o: { title: string }) => void titles.push(o.title) },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    contextMenus: { onClicked: listen("menu"), removeAll: async () => {}, create: (o: any) => void menus.push(o), update: async (id: string, o: object) => void updates.push([id, o]) },
    commands: { onCommand: listen("command") },
    permissions: {
      onRemoved: listen("permRemoved"),
      contains: async ({ origins }: { origins: string[] }) => (log.push(`contains ${origins.join(",")}`), origins.every(holds)),
      remove: async ({ origins }: { origins: string[] }) => {
        log.push(`remove ${origins.join(",")}`); removed.push(...origins);
        if (opts.removeFails) return false;
        for (const held of [...perms]) if (origins.some((o) => covers(o, held))) perms.delete(held);
        return true;
      },
    },
    storage: {
      local: { get: async () => structuredClone(store), set: async (o: object) => void Object.assign(store, structuredClone(o)), remove: async (k: string | string[]) => void [k].flat().forEach((x) => delete store[x]) },
      session: { get: async () => structuredClone(session), set: async (o: object) => void Object.assign(session, structuredClone(o)), remove: async () => {} },
    },
    scripting: {
      getRegisteredContentScripts: async () => registered.map((c) => ({ ...c })),
      registerContentScripts: async (list: Script[]) => { log.push(`register ${list.map((c) => c.id).join(",")}`); registered.push(...list.map((c) => ({ ...c }))); },
      updateContentScripts: async (list: Script[]) => { log.push(`update ${list.map((c) => c.id).join(",")}`); for (const u of list) Object.assign(registered.find((c) => c.id === u.id)!, { persistAcrossSessions: false }, u); },
      unregisterContentScripts: async () => { log.push("unregister"); registered.splice(0); },
      executeScript: async ({ func, args, target, injectImmediately }: { func?: (...a: any[]) => unknown; args?: unknown[]; target: { tabId: number; documentIds?: string[]; frameIds?: number[] }; injectImmediately?: boolean }) => {
        const name = func?.name ?? "file", docId = target.documentIds?.[0];
        log.push(`inject ${target.tabId} ${name}`);
        if (tabOf(target.tabId)?.noScript) throw new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host.");
        if (docId && opts.docs && !(docId in opts.docs)) throw new Error(`No document with id: ${docId}`);
        if (name === "docAlive") {
          probes.push({ injectImmediately, target });
          if (tab.noAccess) throw new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host.");
          if (!docId && opts.probeGate) await opts.probeGate();
          return docId ? [{ result: true, documentId: docId, frameId: 0 }] : [{ result: tab.answer, documentId: tab.mainDoc, frameId: tab.mainFrame }];
        }
        if ((args ?? []).some((a) => a === undefined)) throw new Error("Value is unserializable");
        injected.push(name); scripts.push({ target, args: args ?? [], name });
        if (opts.inject?.[name]) return [{ result: await opts.inject[name]!(args ?? [], target), documentId: docId ?? "doc-1", frameId: 0 }];
        if (name === "fetchInPage") return [{ result: { error: "Failed to fetch" } }];
        if (name === "scanPage") return [{ result: { pageUrl: tabUrl(target.tabId), pageTitle: "Page", items: opts.scanItems ?? [] }, documentId: "doc-1", frameId: 0 }];
        if (name === "docAddress") return [{ result: (docId && opts.docs?.[docId]) ?? tabOf(target.tabId)?.docUrl ?? tabUrl(target.tabId), documentId: docId ?? "doc-1", frameId: 0 }];
        return [{ result: name === "scrollStep" ? 0 : true, documentId: "doc-1", frameId: 0 }];
      },
    },
    tabs: {
      create: async (o: { url: string }) => void log.push(`tab ${o.url}`),
      get: async (id: number) => ({ id, url: tabUrl(id), title: "Page", active: tab.active, windowId: tab.windowId }),
      query: async (q: { active?: boolean }) => (q?.active ? [{ id: 7, url: tabUrl(7), windowId: tab.windowId }] : (opts.tabs ?? [])),
      sendMessage: async () => {},
      captureVisibleTab: async () => (log.push("captureVisibleTab"), "data:image/png;base64,"),
      onRemoved: listen("tabRemoved"), onUpdated: listen("tabUpdated"),
    },
  };
  (globalThis as any).chrome = swChrome;
  const api: { fn: Api | undefined } = { fn: opts.api };
  (globalThis as any).fetch = async (input: string, init: RequestInit = {}) => {
    const url = String(input), u = new URL(url);
    if (u.pathname.startsWith("/api/ext/")) {
      if ((u.protocol === "https:" || opts.cors) && !holds(`${u.protocol}//${u.hostname}/*`)) { log.push(`blocked ${init.method ?? "GET"} ${url}`); throw new TypeError("Failed to fetch"); }
      const auth = init.headers instanceof Headers && init.headers.get("authorization") ? ` as ${init.headers.get("authorization")!.slice(-3)}` : "";
      log.push(`${init.method ?? "GET"} ${url}${auth}`);
      const own = await api.fn?.(u, init);
      if (own) return own;
      if (u.pathname === "/api/ext/pair/start") return json({ pairId: "pr_1", userCode: "ABCD-EF23", approveUrl: `${u.origin}/connect-extension`, expiresAt: FUTURE_EXPIRES });
      if (u.pathname === "/api/ext/pair/poll") return json({ status: "pending" }, 202);
      if (u.pathname === "/api/ext/me") return json({ expiresAt: FUTURE_EXPIRES });
      if (u.pathname === "/api/ext/boards") return json({ boards: [{ id: "b1", title: "Board", count: 1 }] });
      if (u.pathname === "/api/ext/saves") {
        if (init.body instanceof FormData) posts.push({ url, meta: JSON.parse(String(init.body.get("meta"))), file: init.body.get("file") as Blob | null });
        return json({ item: { id: `i${posts.length || 1}`, kind: "image", title: "x", createdAt: "2026-01-01T00:00:00Z", rights: { basis: "personal" } } }, 201);
      }
      return json({ ok: true });
    }
    pageFetches.push(url);
    const custom = await opts.page?.(url, init);
    return custom instanceof Response ? custom : pngRes();
  };
  await loadBundle("src/sw.ts");
  (all.installed ?? []).forEach((f) => f({}));
  await tick(10);
  log.splice(0);
  const reply = (msg: unknown, sender: object) => new Promise<{ ok: boolean; data?: any; error?: string; noServerAccess?: boolean; destinationChanged?: boolean }>((resolve) => void all.message![0]!(msg, sender, resolve));
  const withSwChrome = async <T>(fn: () => Promise<T>): Promise<T> => { const prev = (globalThis as any).chrome; (globalThis as any).chrome = swChrome; try { return await fn(); } finally { (globalThis as any).chrome = prev; } };
  return {
    store, session, perms, tab, log, removed, registered, pageFetches, posts, titles, badges, menus, updates, injected, scripts, probes, api, chrome: swChrome, withSwChrome,
    fire: async (name: string, ...args: unknown[]) => { for (const f of all[name] ?? []) f(...args); await tick(20); },
    panel: (msg: object) => reply(msg, { id: "ext", url: "chrome-extension://ext/panel.html" }),
    content: (msg: object, url = PAGE, senderUrl: string | null = url) => reply(msg, { id: "ext", tab: { id: 9, url, title: "Gallery" }, url: senderUrl ?? undefined, frameId: 0, documentId: "doc-h" }),
    menu: async (info: object, tabArg: object = { id: 7, url: PAGE, title: "Gallery" }) => {
      badges.splice(0); all.menu![0]!({ pageUrl: PAGE, frameId: 0, ...info }, tabArg);
      await until(() => badges.includes("✓") || badges.includes("!"));
      return badges.includes("✓") ? "stashed" : "failed";
    },
  };
}

class Txt { text: string; constructor(text: string) { this.text = text; } }
export class PanelEl {
  children: (PanelEl | Txt)[] = []; dataset: Record<string, string> = {}; className = ""; id = ""; value = ""; disabled = false;
  onclick: (() => unknown) | null = null; oninput: (() => unknown) | null = null; [k: string]: any; tag: string;
  constructor(tag: string) { this.tag = tag; }
  classList = {
    add: (c: string) => void (this.className = [...new Set([...this.className.split(" ").filter(Boolean), c])].join(" ")),
    remove: (c: string) => void (this.className = this.className.split(" ").filter((x) => x && x !== c).join(" ")),
    contains: (c: string) => this.className.split(" ").includes(c),
    toggle: (c: string, on?: boolean) => ((on ?? !this.classList.contains(c)) ? this.classList.add(c) : this.classList.remove(c)),
  };
  append(...kids: (PanelEl | Txt | string)[]) { for (const k of kids) this.children.push(typeof k === "string" ? new Txt(k) : k); }
  replaceChildren(...kids: (PanelEl | Txt | string)[]) { this.children = []; this.append(...kids); }
  get textContent(): string { return this.children.map((c) => (c instanceof Txt ? c.text : c.textContent)).join(""); }
  set textContent(v: string) { this.children = [new Txt(String(v))]; }
  private *all(): Generator<{ el: PanelEl; up: PanelEl[] }> {
    const walk = function* (n: PanelEl, up: PanelEl[]): Generator<{ el: PanelEl; up: PanelEl[] }> {
      for (const c of n.children) if (c instanceof PanelEl) { yield { el: c, up }; yield* walk(c, [...up, c]); }
    };
    yield* walk(this, []);
  }
  querySelectorAll(sel: string): PanelEl[] {
    const parts = sel.trim().split(/\s+/), one = (n: PanelEl, p: string) => (p.startsWith("#") ? n.id === p.slice(1) : p.startsWith(".") ? n.classList.contains(p.slice(1)) : n.tag === p);
    const out: PanelEl[] = [];
    for (const { el, up } of this.all()) {
      if (!one(el, parts.at(-1)!)) continue;
      let i = parts.length - 2;
      for (let j = up.length - 1; j >= 0 && i >= 0; j--) if (one(up[j]!, parts[i]!)) i--;
      if (i < 0) out.push(el);
    }
    return out;
  }
  querySelector(sel: string): PanelEl | null { return this.querySelectorAll(sel)[0] ?? null; }
}

export async function mountPanel(opts: { worker?: (msg: { type: string; [k: string]: unknown }) => Promise<unknown> | unknown; request?: (origins: string[]) => Promise<boolean>; hold?: string[] } = {}) {
  const app = new PanelEl("main"), sent: { type: string; [k: string]: unknown }[] = [], held: { msg: any; resolve: (r: unknown) => void }[] = [], timers: (() => unknown)[] = [];
  const ev = fakeTabEvents(), active = { id: 7, windowId: 1 };
  let onMessage: (msg: object, sender: object) => void = () => {};
  const defaultWorker = (m: any) => ({ ok: true, data: m.type === "status" ? { paired: true, server: "http://127.0.0.1:5999", defaultBoardId: "b1", pairing: null, hover: false } : m.type === "boards" ? [{ id: "b1", title: "Board", count: 0 }] : m.type === "recent" ? [] : m.type === "thumb" ? "" : { ok: true } });
  (globalThis as any).document = { getElementById: (id: string) => (id === "app" ? app : null), createElement: (tag: string) => new PanelEl(tag) };
  (globalThis as any).setInterval = (f: () => unknown) => (timers.push(f), timers.length);
  (globalThis as any).clearInterval = (id: number) => void (timers[id - 1] = () => undefined);
  (globalThis as any).chrome = {
    action: { setBadgeText: async () => {}, setTitle: async () => {} },
    runtime: {
      getManifest: () => ({ version: "0.1.0", action: { default_title: "Stash House Saver" } }),
      onMessage: { addListener: (f: typeof onMessage) => { onMessage = f; } },
      sendMessage: (msg: { type: string; [k: string]: unknown }) => (sent.push(msg), opts.hold?.includes(msg.type) ? new Promise((resolve) => held.push({ msg, resolve })) : Promise.resolve((opts.worker ?? defaultWorker)(msg))),
    },
    permissions: { request: async ({ origins }: { origins: string[] }) => (opts.request ? opts.request(origins) : true) },
    tabs: { query: async () => [{ id: active.id, windowId: active.windowId }], onActivated: ev.onActivated, onUpdated: ev.onUpdated, onRemoved: ev.onRemoved, onReplaced: ev.onReplaced },
  };
  await loadBundle("src/panel/panel.ts");
  await settle();
  const take = (type: string) => { const i = held.findIndex((h) => h.msg.type === type); assert.ok(i >= 0, `expected held ${type}`); return held.splice(i, 1)[0]!; };
  const p = {
    app, sent, held, active, take, settle, listeners: ev.count,
    $: (sel: string) => app.querySelector(sel), text: () => app.textContent, cells: () => app.querySelectorAll(".grid .cell"),
    note: () => app.querySelector("#page-note")?.textContent ?? null, notify: (msg: object) => onMessage(msg, {}),
    tickPoll: async () => { for (const f of [...timers]) await f(); await settle(); },
    reply: async (type: string, data: unknown) => { take(type).resolve({ ok: true, data }); await settle(); },
    fail: async (type: string, error: string) => { take(type).resolve({ ok: false, error, status: 0 }); await settle(); },
    click: async (id: string) => { const n = app.querySelector(`#${id}`); assert.ok(n, `#${id} missing`); n.onclick!(); await settle(); },
    activate: async (tabId: number, windowId = 1) => { ev.onActivated.fire({ tabId, windowId }); await settle(); },
    update: async (tabId: number, change: object) => { ev.onUpdated.fire(tabId, change); await settle(); },
    replace: async (added: number, removed: number) => { ev.onReplaced.fire(added, removed); await settle(); },
    scan: async (items: object[], doc = "doc-1") => { await p.click("scan"); await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items, documentId: doc }); await p.reply("alive", "ok"); },
  };
  return p;
}

export class HoverEl {
  tagName: string; isConnected = true; style: Record<string, string> = { cssText: "", display: "none", transform: "" };
  dataset: Record<string, string> = {}; attrs = new Map<string, string>(); cs: Record<string, string> = {};
  listeners = new Map<string, Array<(e: any) => void>>(); children: HoverEl[] = []; parentElement: HoverEl | null = null;
  textContent = ""; title = ""; offsetWidth = 100; scrollHeight = 240; value = ""; hidden = false; next?: HoverEl; shadow: HoverShadow | null = null;
  rect = { left: 40, top: 40, width: 300, height: 200, right: 340, bottom: 240, x: 40, y: 40 };
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  setRect(r: Partial<typeof this.rect>) { Object.assign(this.rect, r); this.rect.right = this.rect.left + this.rect.width; this.rect.bottom = this.rect.top + this.rect.height; }
  getBoundingClientRect() { return { ...this.rect, x: this.rect.left, y: this.rect.top }; }
  attachShadow() { return (this.shadow = new HoverShadow()); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); } getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); } hasAttribute(k: string) { return this.attrs.has(k); }
  toggleAttribute(k: string, force?: boolean) { const on = force ?? !this.attrs.has(k); on ? this.attrs.set(k, "") : this.attrs.delete(k); return on; }
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners.get(type) ?? (this.listeners.set(type, []), this.listeners.get(type)!)).push(fn); }
  removeEventListener(type: string, fn: (e: any) => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)); }
  dispatch(type: string, ev: any) { (this as any)["on" + type]?.(ev); for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev); }
  append(...kids: HoverEl[]) { for (const k of kids) { k.parentElement = this; this.children.push(k); } }
  replaceChildren(...kids: HoverEl[]) { this.children = []; this.append(...kids); }
  after(el: HoverEl) { this.next = el; } getRootNode() { return { host: this.parentElement }; }
  focus() { (document as any).activeElement = this; }
  contains(el: HoverEl | null): boolean { return this === el || this.children.some((c) => c.contains(el)); }
  remove() { this.isConnected = false; } closest() { return null; }
  querySelector(sel: string) { return this.children.find((c) => c.tagName === sel.toUpperCase()) ?? null; }
  querySelectorAll(sel: string) {
    const t = sel.split(",").map((s) => s.trim().toUpperCase()), out: HoverEl[] = [];
    const walk = (n: HoverEl) => n.children.forEach((c) => (t.includes(c.tagName) && out.push(c), walk(c)));
    walk(this); return out;
  }
  animate() { const a = { playState: "finished", onfinish: null as null | (() => void), cancel: () => {}, finish: () => {} }; queueMicrotask(() => a.onfinish?.()); return a; }
}
export class HoverImg extends HoverEl { currentSrc: string; alt = "fixture"; naturalWidth = 300; naturalHeight = 200; constructor(src: string) { super("img"); this.currentSrc = src; } }
export class HoverVideo extends HoverEl { currentSrc: string; src: string; mediaKeys = null; srcObject = null; videoWidth = 640; videoHeight = 360; constructor(src: string) { super("video"); this.currentSrc = this.src = src; } }
class HoverSvg extends HoverEl {}
class HoverShadow {
  caret = new HoverEl("button"); btn = new HoverEl("button"); word = new HoverEl("svg");
  wordPath = new HoverEl("path"); err = new HoverEl("span"); destination = new HoverEl("span");
  set innerHTML(_v: string) { this.word.querySelector = (sel: string) => (sel === "path" ? this.wordPath : null); }
  querySelector(sel: string) { return sel === ".caret" ? this.caret : sel === "button" ? this.btn : sel === "svg.word" ? this.word : sel === ".err" ? this.err : sel === ".destination" ? this.destination : null; }
}

export async function mountHover(opts: { destination?: () => unknown; onMessage: (msg: any) => Promise<any> | any }) {
  let now = 1_000_000, nextId = 1, mutation: (() => void) | undefined, hostEl: HoverEl | null = null;
  const timers = new Map<number, { at: number; fn: () => void }>(), frames: (() => void)[] = [], allEls: HoverEl[] = [];
  const docLs = new Map<string, Array<(e: any) => void>>(), winLs = new Map<string, Array<(e: any) => void>>(), rtLs: Array<(m: unknown) => void> = [];
  const keys = ["MutationObserver", "window", "document", "innerWidth", "innerHeight", "matchMedia", "getComputedStyle", "addEventListener", "removeEventListener", "requestAnimationFrame", "cancelAnimationFrame", "HTMLImageElement", "HTMLVideoElement", "SVGSVGElement", "HTMLElement", "Element", "chrome"] as const;
  const orig = Object.fromEntries(keys.map((k) => [k, (globalThis as any)[k]]));
  const realDateNow = Date.now, realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  Date.now = () => now;
  (globalThis as any).setTimeout = (fn: () => void, ms = 0) => { const id = nextId++; timers.set(id, { at: now + Math.max(0, ms), fn }); return id; };
  (globalThis as any).clearTimeout = (id: number) => void timers.delete(id);
  (globalThis as any).MutationObserver = class { constructor(cb: () => void) { mutation = cb; } observe() {} disconnect() { mutation = undefined; } };
  const docEl = new HoverEl("html"), body = new HoverEl("body"), win: any = {};
  docEl.append = (...kids: HoverEl[]) => { hostEl = kids[0] ?? null; }; win.top = win;
  const addL = (m: Map<string, Array<(e: any) => void>>) => (t: string, fn: (e: any) => void) => (m.get(t) ?? (m.set(t, []), m.get(t)!)).push(fn);
  const remL = (m: Map<string, Array<(e: any) => void>>) => (t: string, fn: (e: any) => void) => m.set(t, (m.get(t) ?? []).filter((f) => f !== fn));
  Object.assign(globalThis, {
    window: win, innerWidth: 1280, innerHeight: 800, matchMedia: () => ({ matches: false }),
    getComputedStyle: (e: any) => ({ display: "block", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", ...(e?.cs ?? {}) }),
    addEventListener: addL(winLs), removeEventListener: remL(winLs),
    requestAnimationFrame: (f: () => void) => (frames.push(f), frames.length), cancelAnimationFrame: () => {},
    Element: HoverEl, HTMLElement: HoverEl, HTMLImageElement: HoverImg, HTMLVideoElement: HoverVideo, SVGSVGElement: HoverSvg,
    document: {
      documentElement: docEl, body, baseURI: "https://site.example.test/page", createElement: (tag: string) => new HoverEl(tag),
      addEventListener: addL(docLs), removeEventListener: remL(docLs), querySelectorAll: () => [],
      elementsFromPoint: (x: number, y: number) => [...allEls].reverse().filter((e) => x >= e.rect.left && x <= e.rect.right && y >= e.rect.top && y <= e.rect.bottom).concat([body, docEl]),
    },
    chrome: {
      ...orig.chrome,
      runtime: {
        ...orig.chrome?.runtime,
        sendMessage: async (msg: any) => (msg?.type === "hover-destination" ? (opts.destination ? opts.destination() : { ok: true, data: null }) : opts.onMessage(msg)),
        onMessage: { addListener: (fn: (m: unknown) => void) => rtLs.push(fn), removeListener: (fn: (m: unknown) => void) => { const i = rtLs.indexOf(fn); if (i >= 0) rtLs.splice(i, 1); } },
      },
    },
  });
  await loadBundle("src/hover.ts");
  const flushMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  await flushMicrotasks();
  const btn = hostEl!.shadow!.btn;
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      let nextKey: number | null = null, nextAt = Infinity;
      for (const [k, t] of timers) if (t.at <= target && t.at < nextAt) { nextAt = t.at; nextKey = k; }
      if (nextKey === null) break;
      const entry = timers.get(nextKey)!; timers.delete(nextKey); now = entry.at; entry.fn(); await flushMicrotasks();
    }
    now = target; await flushMicrotasks();
  };
  const evOf = (target: any, x = 60, y = 60) => ({ isTrusted: true, target, clientX: x, clientY: y, relatedTarget: body, composedPath: () => [target] });
  return {
    btn, caret: hostEl!.shadow!.caret, destination: hostEl!.shadow!.destination, advance, flushMicrotasks,
    add: <T extends HoverEl>(e: T, rect?: Partial<HoverEl["rect"]>) => { if (rect) e.setRect(rect); allEls.push(e); return e; },
    pointerOver: (target: any, x = 60, y = 60) => { for (const fn of [...(docLs.get("pointerover") ?? [])]) fn(evOf(target, x, y)); },
    pointerMove: (target: any, x = 60, y = 60) => { for (const fn of [...(docLs.get("pointermove") ?? [])]) fn(evOf(target, x, y)); while (frames.length) frames.shift()!(); },
    scroll: () => { for (const fn of [...(winLs.get("scroll") ?? [])]) fn({}); },
    clickBtn: (detail = 0, isTrusted = true) => btn.dispatch("click", { detail, isTrusted, preventDefault: () => {}, stopPropagation: () => {} }),
    notify: (m: unknown) => rtLs.forEach((fn) => fn(m)),
    outside: () => docLs.get("pointerdown")?.forEach((fn) => fn({ target: docEl, isTrusted: true })),
    mutate: () => mutation?.(),
    cleanup: () => { win.__stashHover?.(); Date.now = realDateNow; globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; Object.assign(globalThis, orig); },
  };
}
