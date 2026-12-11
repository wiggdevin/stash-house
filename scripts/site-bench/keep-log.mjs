/**
 * An appender for a server log kept beside a benchmark run (ENG-865). It never throws: on the first failed write it
 * stops writing that file and says so once on stderr, so a full disk or a bad path cannot stop or orphan a server.
 */
import { appendFileSync } from "node:fs";

export function keepLog(path, warn = (m) => process.stderr.write(m)) {
  let broken = !path;
  return (chunk) => {
    if (broken) return;
    try {
      appendFileSync(path, chunk);
    } catch (e) {
      broken = true;
      try {
        warn(`site-bench: stopped keeping ${path} (${e?.code ?? "write failed"})\n`);
      } catch {
        // the note itself could not be written: stay silent, never throw into the runner
      }
    }
  };
}
