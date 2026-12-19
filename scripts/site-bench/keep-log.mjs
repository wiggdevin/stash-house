/** Non-throwing server log appender; disables itself and warns once on first write failure. */
import { appendFileSync } from "node:fs";

export function keepLog(path, warn = (m) => process.stderr.write(m)) {
  let broken = !path;
  return (chunk) => {
    if (broken) return;
    try { appendFileSync(path, chunk); }
    catch (e) { broken = true; try { warn(`site-bench: stopped keeping ${path} (${e?.code ?? "write failed"})\n`); } catch {} }
  };
}
