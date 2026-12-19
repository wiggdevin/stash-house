/** Shared by the switch and tools/check.sh. Reading paths never executes the switch. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function livePaths(file = new URL("./live.mjs", import.meta.url)) {
  const match = /\/\* LIVE-JSON-BEGIN \*\/([\s\S]*?)\/\* LIVE-JSON-END \*\//.exec(readFileSync(file, "utf8"));
  if (!match) throw new Error("live.mjs has no LIVE-JSON block");
  const config = JSON.parse(match[1]);
  const home = homedir();
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === "string" && value.startsWith("~/")) config[key] = join(home, value.slice(2));
  }

  return config;
}

// Only the switch needs release IDs. Guarding test data must work on any workstation.
export function liveValues(file, requireReleases = false) {
  const config = livePaths(file);
  const home = homedir();
  const path = join(home, ".config/stash-house/releases.json");
  let pair;
  try {
    pair = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" || requireReleases) throw error;
    return config;
  }
  for (const key of ["oldRelease", "newRelease"]) {
    const id = pair?.[key];
    if (typeof id !== "string" || !/^[a-f0-9]{7,40}$/.test(id)) throw new Error("Invalid " + key + " in " + path);
    config[key] = join(home, ".local/share/stash-house-v2/releases", id);
  }
  if (config.oldRelease === config.newRelease) throw new Error("Release IDs must differ");
  return config;
}
