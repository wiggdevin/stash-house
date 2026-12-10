// The real sw.ts, bundled from source, with a fake chrome and a fake fetch (Saver remote pair tests).
// The fake follows real Chrome where the review measured it (.tmp/review-sol-chrome): removing `https://*/*` takes
// every https grant it covers, and updateContentScripts without `persistAcrossSessions` turns it off.
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
export const REMOTE = "https://stash.example.test:5690";
export const REMOTE_PATTERN = "https://stash.example.test/*";
export const OTHER = "https://other.example.test";
export const OTHER_PATTERN = "https://other.example.test/*";
export const LOOP = "http://127.0.0.1:5340";
export const TOKEN = "shx_" + "a".repeat(43);
export const TOKEN_2 = "shx_" + "b".repeat(43);

let bundle: string | null = null;
let loads = 0;
type Script = { id: string; matches?: string[]; excludeMatches?: string[]; persistAcrossSessions?: boolean };
/** A test's own answer for a server call; undefined falls through to the default answers. */
export type Api = (url: URL, init: RequestInit) => Promise<Response | undefined> | Response | undefined;
export type Opts = {
  store?: Record<string, unknown>;
  perms?: string[];
  /** Open tabs (query) and their addresses (get); a tab not listed is an ordinary page. */
  tabs?: { id: number; url: string; docUrl?: string; noScript?: boolean }[];
  /** What scanPage finds on any page. */
  scanItems?: unknown[];
  api?: Api;
  /** permissions.remove answers false (Chrome would not remove it). */
  removeFails?: boolean;
  /** Runs before a page file (not a server call) is answered: a test holds a download here. */
  page?: (url: string) => Promise<void> | void;
};
export const json = (b: object, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
export const tokenBody = (token = TOKEN_2, tokenId = "t2") => ({ token, tokenId, scopes: [], expiresAt: "2027-01-01T00:00:00Z" });
/** A promise and its resolve, for holding a server answer while the test acts. */
export function gate<T = void>() {
  let open!: (v: T) => void;
  const wait = new Promise<T>((r) => (open = r));
  return { wait, open };
}
export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

export async function worker(opts: Opts = {}) {
  bundle ??= (await build({ entryPoints: [join(here, "../src/sw.ts")], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text;
  const all: Record<string, ((...a: any[]) => unknown)[]> = {};
  const listen = (name: string) => ({ addListener: (f: (...a: any[]) => unknown) => void (all[name] ??= []).push(f) });
  const store: Record<string, unknown> = { ...opts.store };
  const perms = new Set<string>(["http://127.0.0.1/*", "http://localhost/*", ...(opts.perms ?? [])]);
  const log: string[] = [];
  const registered: Script[] = [];
  const pageFetches: string[] = [];
  const titles: string[] = [];
  // An empty url: Chrome hides the tab's address; its document still answers docAddress with `docUrl`. `noScript`:
  // Chrome also refuses every injection into that tab (no activeTab grant), as real Chrome does without the icon click.
  const tabOf = (id: number) => opts.tabs?.find((t) => t.id === id);
  const tabUrl = (id: number) => (tabOf(id) ? tabOf(id)!.url || undefined : "https://page.example.test/");
  const holds = (o: string) => perms.has(o) || (o.startsWith("https://") && perms.has("https://*/*"));
  (globalThis as any).chrome = {
    runtime: { id: "ext", getManifest: () => ({ version: "0.1.0", action: { default_title: "Stash House Saver" } }), onMessage: listen("message"), onInstalled: listen("installed"), onStartup: listen("startup") },
    action: { onClicked: listen("action"), setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setTitle: async (o: { title: string }) => void titles.push(o.title) },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    contextMenus: { onClicked: listen("menu"), removeAll: async () => {}, create: () => {}, update: async () => {} },
    commands: { onCommand: listen("command") },
    permissions: {
      onRemoved: listen("permRemoved"),
      contains: async ({ origins }: { origins: string[] }) => (log.push(`contains ${origins.join(",")}`), origins.every(holds)),
      remove: async ({ origins }: { origins: string[] }) => {
        log.push(`remove ${origins.join(",")}`);
        if (opts.removeFails) return false;
        for (const o of origins) {
          perms.delete(o);
          // Real Chrome: the broad pattern takes every grant it covers (review WARN 1, hover-off.log).
          if (o === "https://*/*") for (const p of [...perms]) if (p.startsWith("https://")) perms.delete(p);
        }
        return true;
      },
    },
    storage: {
      local: {
        get: async () => structuredClone(store),
        set: async (o: object) => void Object.assign(store, structuredClone(o)),
        remove: async (k: string | string[]) => void [k].flat().forEach((x) => delete store[x]),
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    scripting: {
      getRegisteredContentScripts: async () => registered.map((c) => ({ ...c })),
      registerContentScripts: async (list: Script[]) => {
        log.push(`register ${list.map((c) => c.id).join(",")}`);
        registered.push(...list.map((c) => ({ ...c })));
      },
      updateContentScripts: async (list: Script[]) => {
        log.push(`update ${list.map((c) => c.id).join(",")}`);
        // Real Chrome: an update that leaves persistAcrossSessions out turns it off (review WARN 3, exclude.log).
        for (const u of list) Object.assign(registered.find((c) => c.id === u.id)!, { persistAcrossSessions: false }, u);
      },
      unregisterContentScripts: async () => {
        log.push("unregister");
        registered.splice(0);
      },
      executeScript: async ({ func, target }: { func?: { name: string }; target: { tabId: number } }) => {
        log.push(`inject ${target.tabId} ${func?.name ?? "file"}`);
        if (tabOf(target.tabId)?.noScript) throw new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host.");
        if (func?.name === "fetchInPage") return [{ result: { error: "Failed to fetch" } }];
        if (func?.name === "scanPage") return [{ result: { pageUrl: tabUrl(target.tabId), pageTitle: "Page", items: opts.scanItems ?? [] }, documentId: "doc-1", frameId: 0 }];
        if (func?.name === "docAddress") return [{ result: tabOf(target.tabId)?.docUrl ?? tabUrl(target.tabId), documentId: "doc-1", frameId: 0 }];
        if (func?.name === "scrollStep") return [{ result: 0, documentId: "doc-1", frameId: 0 }];
        return [{ result: true, documentId: "doc-1", frameId: 0 }];
      },
    },
    tabs: {
      create: async (o: { url: string }) => void log.push(`tab ${o.url}`),
      get: async (id: number) => ({ id, url: tabUrl(id), title: "Page", active: true, windowId: 1 }),
      query: async (q: { active?: boolean }) => (q?.active ? [{ id: 7, url: tabUrl(7), windowId: 1 }] : (opts.tabs ?? [])),
      sendMessage: async () => {},
      captureVisibleTab: async () => (log.push("captureVisibleTab"), "data:image/png;base64,"),
      onRemoved: listen("tabRemoved"),
      onUpdated: listen("tabUpdated"),
    },
  };
  const api: { fn: Api | undefined } = { fn: opts.api };
  (globalThis as any).fetch = async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    const u = new URL(url);
    if (u.pathname.startsWith("/api/ext/")) {
      // No host access to an https server: the app sends no CORS answer, so Chrome fails the call.
      if (u.protocol === "https:" && !holds(`https://${u.hostname}/*`)) {
        log.push(`blocked ${init.method ?? "GET"} ${url}`);
        throw new TypeError("Failed to fetch");
      }
      log.push(`${init.method ?? "GET"} ${url}${init.headers instanceof Headers && init.headers.get("authorization") ? ` as ${init.headers.get("authorization")!.slice(-3)}` : ""}`);
      const own = await api.fn?.(u, init);
      if (own) return own;
      if (u.pathname === "/api/ext/pair/start") return json({ pairId: "pr_1", userCode: "ABCD-EF23", approveUrl: `${u.origin}/connect-extension`, expiresAt: "2027-01-01T00:00:00Z" });
      if (u.pathname === "/api/ext/pair/poll") return json({ status: "pending" }, 202);
      if (u.pathname === "/api/ext/me") return json({ expiresAt: "2027-01-01T00:00:00Z" });
      if (u.pathname === "/api/ext/boards") return json({ boards: [{ id: "b1", title: "Board", count: 1 }] });
      if (u.pathname === "/api/ext/saves") return json({ item: { id: "i1", kind: "image", title: "x", createdAt: "2026-01-01T00:00:00Z", rights: { basis: "personal" } } });
      return json({ ok: true });
    }
    pageFetches.push(url);
    await opts.page?.(url);
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "content-type": "image/png" } });
  };
  const file = join(tmpdir(), `saver-remote-${process.pid}-${++loads}.mjs`);
  writeFileSync(file, bundle);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
  (all.installed ?? []).forEach((f) => f({}));
  await tick(10);
  log.splice(0);
  const reply = (msg: unknown, sender: object) => new Promise<{ ok: boolean; data?: any; error?: string; noServerAccess?: boolean }>((resolve) => void all.message![0]!(msg, sender, resolve));
  return {
    store,
    perms,
    log,
    registered,
    pageFetches,
    titles,
    api,
    /** Fires a chrome event the worker listens to (startup, menu, command). */
    fire: async (name: string, ...args: unknown[]) => {
      for (const f of all[name] ?? []) f(...args);
      await tick(20);
    },
    panel: (msg: object) => reply(msg, { id: "ext", url: "chrome-extension://ext/panel.html" }),
    /** A hover message from a page; `senderUrl` is the frame's address as Chrome gives it (the page's by default; null: none). */
    content: (msg: object, url: string, senderUrl: string | null = url) => reply(msg, { id: "ext", tab: { id: 9, url, title: "Stash House" }, url: senderUrl ?? undefined, frameId: 0, documentId: "doc-h" }),
  };
}
/** A credential as the current Saver stores it: bound to the origin that issued it. */
export const paired = (server: string, extra: object = {}) => ({ serverUrl: server, token: TOKEN, tokenId: "t1", expiresAt: "2027-01-01T00:00:00Z", tokenOrigin: server, ...extra });
/** A credential as the Saver before this change (b2d2841) stored it: no bound origin. */
export const pairedOld = (server: string | undefined, extra: object = {}) => ({ ...(server ? { serverUrl: server } : {}), token: TOKEN, tokenId: "t1", expiresAt: "2027-01-01T00:00:00Z", ...extra });
export const pending = (origin: string, extra: object = {}) => ({ pairId: "pr_1", verifier: "v".repeat(43), userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z", origin, ...extra });
