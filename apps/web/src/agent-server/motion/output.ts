/** Reads what a CLI prints, line by line, inside fixed limits. Everything is counted in bytes, before anything is decoded or parsed. */
import { closeSync, readSync } from "node:fs";

export interface OutputReader { feed(chunk: Buffer): void; end(): void }
/** `line` gets each whole line; `over` is called once, and nothing is read after it. A line past its limit is never decoded. */
export function outputReader(o: { maxLine: number; maxTotal: number; line(text: string): void; over(what: "line" | "output"): void }): OutputReader {
  let parts: Buffer[] = [], size = 0, total = 0, closed = false;
  const over = (what: "line" | "output") => { closed = true; parts = []; o.over(what); };
  const add = (d: Buffer): boolean => { if ((size += d.length) > o.maxLine) { over("line"); return false; } if (d.length) parts.push(d); return true; };
  const flush = () => { const text = Buffer.concat(parts, size).toString("utf8"); parts = []; size = 0; o.line(text); };
  return {
    feed(d) {
      if (closed) return;
      if ((total += d.length) > o.maxTotal) return over("output");
      for (let i: number; !closed && (i = d.indexOf(10)) >= 0; d = d.subarray(i + 1)) { if (!add(d.subarray(0, i))) return; flush(); }
      if (!closed) add(d);
    },
    end() { if (!closed && size) flush(); closed = true; },
  };
}

/** Follows a growing file a few times a second. The returned function reads what is left and closes it; a run that is over closes it too. */
export function followFile(fd: number, feed: (d: Buffer) => void, over: () => boolean, failed: () => void, everyMs = 200): () => void {
  const buf = Buffer.alloc(1 << 16);
  let at = 0, closed = false;
  const read = () => { for (let n: number; !over() && (n = readSync(fd, buf, 0, buf.length, at)) > 0;) { at += n; feed(Buffer.from(buf.subarray(0, n))); } };
  const stop = (last: boolean) => {
    if (closed) return;
    closed = true; clearInterval(timer);
    let bad = !last;
    if (last) try { read(); } catch { bad = true; }
    try { closeSync(fd); } catch { /* already closed */ }
    if (bad && !over()) failed();
  };
  const timer = setInterval(() => { try { read(); } catch { return stop(false); } if (over()) stop(true); }, everyMs);
  return () => stop(true);
}
