import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatEvent } from "@stash/schema";

export function tempStore(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `stash-agent-${name}-`));
  process.env.STASH_DB = join(dir, "stash.db");
  process.env.STASH_STORE_MEDIA = join(dir, "store");
  process.env.STASH_CANVAS_DB = join(dir, "canvas.db");
  return dir;
}

const FAKE_RUNNER = fileURLToPath(new URL("./fake-claude/run.mjs", import.meta.url));
const FAKE_DIR = join(tmpdir(), `stash-fake-claude-${createHash("sha256").update(FAKE_RUNNER).digest("hex").slice(0, 12)}`);
let fakeReady = false;

export function FAKE(name: string): string {
  if (!fakeReady) { mkdirSync(FAKE_DIR, { recursive: true }); chmodSync(FAKE_RUNNER, 0o755); fakeReady = true; }
  const link = join(FAKE_DIR, `${name}.mjs`);
  try { symlinkSync(FAKE_RUNNER, link); } catch { /* already exists */ }
  return link;
}

export const BASE = "http://127.0.0.1:5351";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export const post = (path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Request =>
  new Request((path.startsWith("http") ? path : BASE + path), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });

export function ndjson(res: Response) {
  const reader = res.body!.getReader(), dec = new TextDecoder(), all: ChatEvent[] = [];
  let buf = "";
  return {
    all,
    async next(): Promise<ChatEvent | null> {
      for (;;) {
        const i = buf.indexOf("\n");
        if (i >= 0) { const e = JSON.parse(buf.slice(0, i)) as ChatEvent; buf = buf.slice(i + 1); all.push(e); return e; }
        const r = await reader.read();
        if (r.done) return null;
        buf += dec.decode(r.value, { stream: true });
      }
    },
    async until(pred: (e: ChatEvent) => boolean): Promise<ChatEvent> {
      for (;;) {
        const e = await this.next();
        if (!e) throw new Error(`stream ended before the event; got ${JSON.stringify(all.map((x) => x.type))}`);
        if (pred(e)) return e;
      }
    },
    async rest(): Promise<ChatEvent[]> { while (await this.next()); return all; },
  };
}

export async function withApproval(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if ("approved" in body) return body;
  const estimateRoute = await import("@/app/api/generate/estimate/route");
  const { runBody } = await import("@/agent-ui/run-body");
  const { maxCredits: _m, provider: _p, ...req } = body;
  const res = await estimateRoute.POST(post("/api/generate/estimate", req));
  const priced = res.status === 200 ? runBody(req as never, ((await res.json()) as { estimate: never }).estimate) : null;
  const provider = process.env.STASH_GEN_PROVIDER ?? "mock";
  const approved = priced?.approved ?? { provider, model: "unpriced", resolution: null, quality: null, aspect: "1:1", sourceCount: 0, credits: 0 };
  return { ...body, approved };
}

export async function startSyncHttp(
  dir: string,
  route?: (req: Request) => Promise<Response | null>,
  syncOpts?: Record<string, unknown>,
) {
  const { fixtureGrant, reserveTestPort, startTestSync } = await import("../../../../sync/test/fixture");
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db"), ...syncOpts } as never);
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  let origin = "";
  const http = createServer(async (req, res) => {
    const path = req.url ?? "";
    if (/^\/api\/canvases\/[^/]+\/sync-grant$/.test(path)) {
      const g = fixtureGrant(path.split("/")[3]!);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: g.token, documentName: g.name, expiresAt: g.expiresAt }));
      return;
    }
    if (!route) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const method = req.method ?? "GET";
    const r = await route(new Request(`${origin}${path}`, { method, headers, ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }) }));
    res.writeHead(r?.status ?? 404, { "content-type": r?.headers.get("content-type") ?? "application/json" });
    res.end(r ? Buffer.from(await r.arrayBuffer()) : "{}");
  });
  const lease = await reserveTestPort();
  await new Promise<void>((r) => http.listen(lease.port, "127.0.0.1", r));
  origin = `http://127.0.0.1:${lease.port}`;
  return {
    sync, origin,
    async stop() { await new Promise((r) => http.close(r)); lease.release(); await sync.stop(); },
  };
}

export function makeBarriers(dir: string) {
  const bar = join(dir, "barriers");
  mkdirSync(bar, { recursive: true });
  let seq = 0;
  return {
    bar,
    next: () => ++seq,
    barrier: () => { const path = join(bar, `b${++seq}`); return { path, release: () => writeFileSync(path, "go") }; },
    pidFile: () => join(bar, `p${++seq}`),
    waitAt: async (paths: string[], max = 1000) => {
      for (let i = 0; i < max && !paths.every((p) => existsSync(`${p}.at`)); i++) await sleep(10);
    },
  };
}

export const readRuns = <T = { argv: string[]; stdin: string }>(dir: string, rel = "agent-work/runs.jsonl"): T[] =>
  readFileSync(join(dir, rel), "utf8").trim().split("\n").map((l) => JSON.parse(l) as T);
export const parseBlock = (stdin: string) =>
  JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + 19, stdin.indexOf("</untrusted_context>")).trim());
export const systemArg = (argv: string[]) => argv[argv.indexOf("--append-system-prompt") + 1]!;
export const mcpEnvOf = (argv: string[]) => JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!).mcpServers.stash.env as Record<string, string>;
