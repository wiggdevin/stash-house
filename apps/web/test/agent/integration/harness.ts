// Shared setup for the lane 8 cross-feature integration tests (not a test file). Everything runs in-process against
// the real route handlers, the real agent runner, the real Stash MCP server (spawned by a scripted fake CLI) and a
// real sync server from the apps/sync test fixture. Nothing here touches the network, a model, the reference library
// or a live service: the library is an empty synthetic library.json in a temp dir and generation stays mock.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatEvent } from "@stash/schema";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, probe: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** An empty, synthetic reference library, so no code path reads the operator's library. */
export function syntheticLibrary(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `stash-lane8-lib-${prefix}-`));
  writeFileSync(join(dir, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-19T00:00:00.000Z", boards: [], items: [] }));
  process.env.STASH_DATA_HOME = dir;
  return dir;
}

const SCRIPTED = fileURLToPath(new URL("./fake-cli/scripted.mjs", import.meta.url));
/** Copies the scripted fake CLI into `dir` (executable there, the repo file keeps its mode) and returns its path. */
export function scriptedCli(dir: string): string {
  const target = join(dir, "lane8-claude.mjs");
  if (!existsSync(target)) { copyFileSync(SCRIPTED, target); chmodSync(target, 0o755); }
  return target;
}

export interface Script {
  calls: [string, Record<string, unknown>][];
  /** set to false to finish without waiting at the hold */
  hold?: boolean;
  answer?: string;
}
export interface ScriptFiles { script: string; results: string; pids: string; hold: string }
/** Writes a script for the fake CLI and returns the chat message that points at it plus the files it reports to. */
export function writeScript(dir: string, name: string, script: Script): { message: string; files: ScriptFiles } {
  const base = join(dir, "scripts");
  mkdirSync(base, { recursive: true });
  const files: ScriptFiles = {
    script: join(base, `${name}.json`), results: join(base, `${name}.results.jsonl`), pids: join(base, `${name}.pids`), hold: join(base, `${name}.hold`),
  };
  const { hold = true, ...rest } = script;
  writeFileSync(files.script, JSON.stringify({ ...rest, results: files.results, pids: files.pids, ...(hold ? { hold: files.hold } : {}) }));
  return { message: `Run the lane 8 scenario. lane8-script:${files.script}`, files };
}
export const scriptResults = (files: ScriptFiles): { name: string; input: Record<string, unknown>; isError: boolean; text: string }[] =>
  existsSync(files.results) ? readFileSync(files.results, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
export const releaseHold = (files: ScriptFiles) => writeFileSync(files.hold, "go");
export const atHold = (files: ScriptFiles) => existsSync(`${files.hold}.at`);
export const scriptPids = (files: ScriptFiles): number[] =>
  existsSync(files.pids) ? readFileSync(files.pids, "utf8").trim().split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];

/** Parses an MCP tool result text (optionally wrapped in the untrusted-data line) as JSON. */
export function toolJson(text: string): any {
  const body = text.replace(/^\[untrusted[^\]]*\]\n?/, "");
  return JSON.parse(body);
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Reply = Promise<Response> | Response;
/** A route module without path parameters, such as app/api/saves/route.ts. */
type PlainModule = Partial<Record<Method, (req: Request) => Reply>>;
/** A route module under one dynamic segment named K, such as app/api/saves/[id]/route.ts (K = "id"). */
type ParamModule<K extends string> = Partial<Record<Method, (req: Request, ctx: { params: Promise<Record<K, string>> }) => Reply>>;
export interface RouteEntry { pattern: RegExp; call(method: Method, req: Request, match: RegExpExecArray): Reply | null }

/** A route without path parameters. */
export const plainRoute = (pattern: RegExp, mod: PlainModule): RouteEntry =>
  ({ pattern, call: (method, req) => mod[method]?.(req) ?? null });
/** A route whose pattern captures its one dynamic segment, `name`, as the first group; called with { params } as Next does. */
export const paramRoute = <K extends string>(pattern: RegExp, name: K, mod: ParamModule<K>): RouteEntry =>
  ({ pattern, call: (method, req, match) => mod[method]?.(req, { params: Promise.resolve({ [name]: decodeURIComponent(match[1]!) } as Record<K, string>) }) ?? null });
/** A route under one [id] segment. */
export const idRoute = (pattern: RegExp, mod: ParamModule<"id">): RouteEntry => paramRoute(pattern, "id", mod);

/** Dispatches a Request to imported Next route modules by path, the way the app router would. Unknown paths: null. */
export function apiRouter(entries: RouteEntry[], unknown: string[] = []) {
  return async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url), method = req.method.toUpperCase() as Method;
    for (const e of entries) {
      const m = e.pattern.exec(url.pathname);
      if (!m) continue;
      return (await e.call(method, req, m)) ?? Response.json({ error: "method not allowed" }, { status: 405 });
    }
    unknown.push(`${method} ${url.pathname}`);
    return null;
  };
}

/** Reads a chat NDJSON stream in the background and answers every client_command like a browser tab would. */
export function chatStream(res: Response, ack: (e: Extract<ChatEvent, { type: "client_command" }>) => Promise<void>) {
  const reader = res.body!.getReader(), dec = new TextDecoder(), events: ChatEvent[] = [];
  let buf = "", ended = false;
  const done = (async () => {
    for (;;) {
      let r: ReadableStreamReadResult<Uint8Array>;
      try { r = await reader.read(); } catch { break; }
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const e = JSON.parse(buf.slice(0, i)) as ChatEvent;
        buf = buf.slice(i + 1);
        events.push(e);
        if (e.type === "client_command") void ack(e).catch(() => undefined);
      }
    }
    ended = true;
  })();
  return {
    events,
    get ended() { return ended; },
    done,
    first: <T extends ChatEvent["type"]>(type: T) => waitFor(`a ${type} event`, () => events.find((e) => e.type === type) as Extract<ChatEvent, { type: T }> | undefined),
    cancel: () => reader.cancel().catch(() => undefined),
  };
}
