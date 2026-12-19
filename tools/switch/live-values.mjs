/** Reads LIVE-JSON from live.mjs as text (never imported); shared with tools/check.sh. */
import { readFileSync } from "node:fs";

export function liveValues(file = new URL("./live.mjs", import.meta.url)) {
  const match = /\/\* LIVE-JSON-BEGIN \*\/([\s\S]*?)\/\* LIVE-JSON-END \*\//.exec(readFileSync(file, "utf8"));
  if (!match) throw new Error("live.mjs has no LIVE-JSON block");
  return JSON.parse(match[1]);
}
