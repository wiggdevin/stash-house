// The real panel.ts, bundled from source, on a small fake DOM and a fake chrome (Saver remote pair fix batch 2).
// Only what the pair, access and paired views use is modelled: elements with children, text, value, dataset and
// onclick, plus a simple selector (".a .b", "#id", "tag"). The worker is a test function that answers each message.
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));

class Txt {
  text: string;
  constructor(text: string) {
    this.text = text;
  }
}
export class El {
  children: (El | Txt)[] = [];
  dataset: Record<string, string> = {};
  className = "";
  id = "";
  value = "";
  disabled = false;
  onclick: (() => unknown) | null = null;
  oninput: (() => unknown) | null = null;
  tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  classList = {
    add: (c: string) => void (this.className = [...new Set([...this.className.split(" ").filter(Boolean), c])].join(" ")),
    remove: (c: string) => void (this.className = this.className.split(" ").filter((x) => x && x !== c).join(" ")),
    contains: (c: string) => this.className.split(" ").includes(c),
    toggle: (c: string, on?: boolean) => ((on ?? !this.classList.contains(c)) ? this.classList.add(c) : this.classList.remove(c)),
  };
  append(...kids: (El | Txt | string)[]) {
    for (const k of kids) this.children.push(typeof k === "string" ? new Txt(k) : k);
  }
  replaceChildren(...kids: (El | Txt | string)[]) {
    this.children = [];
    this.append(...kids);
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof Txt ? c.text : c.textContent)).join("");
  }
  set textContent(v: string) {
    this.children = [new Txt(String(v))];
  }
  private *all(): Generator<{ el: El; up: El[] }> {
    const walk = function* (n: El, up: El[]): Generator<{ el: El; up: El[] }> {
      for (const c of n.children) if (c instanceof El) {
        yield { el: c, up };
        yield* walk(c, [...up, c]);
      }
    };
    yield* walk(this, []);
  }
  querySelectorAll(sel: string): El[] {
    const parts = sel.trim().split(/\s+/);
    const one = (n: El, p: string) => (p.startsWith("#") ? n.id === p.slice(1) : p.startsWith(".") ? n.classList.contains(p.slice(1)) : n.tag === p);
    const out: El[] = [];
    for (const { el, up } of this.all()) {
      if (!one(el, parts.at(-1)!)) continue;
      let i = parts.length - 2;
      for (let j = up.length - 1; j >= 0 && i >= 0; j--) if (one(up[j]!, parts[i]!)) i--;
      if (i < 0) out.push(el);
    }
    return out;
  }
  querySelector(sel: string): El | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

let bundle: string | null = null;
let loads = 0;
/** The worker's answer to one panel message: `{ ok, data }` or `{ ok: false, error }` as sw.ts replies. */
export type Worker = (msg: { type: string; [k: string]: unknown }) => Promise<unknown> | unknown;

export async function panel(opts: { worker: Worker; request?: (origins: string[]) => Promise<boolean> }) {
  bundle ??= (await build({ entryPoints: [join(here, "../src/panel/panel.ts")], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text;
  const app = new El("div");
  const sent: { type: string; [k: string]: unknown }[] = [];
  let onMessage: (msg: object, sender: object) => void;
  const timers: (() => unknown)[] = [];
  const listen = { addListener: () => {}, removeListener: () => {} };
  (globalThis as any).document = { getElementById: (id: string) => (id === "app" ? app : null), createElement: (tag: string) => new El(tag) };
  // The poll timer is run by the test (tickPoll), not by the clock.
  (globalThis as any).setInterval = (f: () => unknown) => (timers.push(f), timers.length);
  (globalThis as any).clearInterval = (id: number) => void (timers[id - 1] = () => undefined);
  (globalThis as any).chrome = {
    runtime: { onMessage: { addListener: (f: typeof onMessage) => { onMessage = f; } }, sendMessage: async (msg: { type: string }) => (sent.push(msg), await opts.worker(msg)) },
    permissions: { request: async ({ origins }: { origins: string[] }) => (opts.request ? opts.request(origins) : true) },
    tabs: { query: async () => [{ id: 7, windowId: 1 }], onActivated: listen, onUpdated: listen, onRemoved: listen },
  };
  const file = join(tmpdir(), `saver-panel-${process.pid}-${++loads}.mjs`);
  writeFileSync(file, bundle);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
  await settle();
  return {
    app,
    sent,
    notify: (msg: object) => onMessage(msg, {}),
    /** Runs every live poll timer once (the panel polls every 2 s), then lets the work settle. */
    tickPoll: async () => {
      for (const f of [...timers]) await f();
      await settle();
    },
    $: (sel: string) => app.querySelector(sel),
    text: () => app.textContent,
  };
}
export const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
