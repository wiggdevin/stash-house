/**
 * Live values are read as text from live.mjs (never imported): the JSON between the two markers. No other imports:
 * tools/check.sh runs this with plain node to find the live database folder it must refuse.
 */
import { readFileSync } from "node:fs";

export function liveValues(file = new URL("./live.mjs", import.meta.url)) {
  const text = readFileSync(file, "utf8");
  const match = /\/\* LIVE-JSON-BEGIN \*\/([\s\S]*?)\/\* LIVE-JSON-END \*\//.exec(text);
  if (!match) throw new Error("live.mjs has no LIVE-JSON block");
  return JSON.parse(match[1]);
}
