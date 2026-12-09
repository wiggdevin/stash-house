/** Shared by the agent server tests: temp store paths (set before any @stash/data import), NDJSON reading, requests. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatEvent } from "@stash/schema";

export function tempStore(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `stash-agent-${name}-`));
  process.env.STASH_DB = join(dir, "stash.db");
  process.env.STASH_STORE_MEDIA = join(dir, "store");
  process.env.STASH_CANVAS_DB = join(dir,"canvas.db");
  return dir;
}

export const FAKE = (name: string) => fileURLToPath(new URL(`./fake-claude/${name}.mjs`, import.meta.url));

export const BASE = "http://127.0.0.1:5351";

export function post(path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Request {
  return new Request(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });
}

/** Read NDJSON events one by one. */
export function ndjson(res: Response) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const all: ChatEvent[] = [];
  return {
    all,
    async next(): Promise<ChatEvent | null> {
      for (;;) {
        const i = buf.indexOf("\n");
        if (i >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const e = JSON.parse(line) as ChatEvent;
          all.push(e);
          return e;
        }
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
    async rest(): Promise<ChatEvent[]> {
      while (await this.next());
      return all;
    },
  };
}
