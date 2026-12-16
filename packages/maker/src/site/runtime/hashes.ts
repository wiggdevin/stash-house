/**
 * sha256 of each vendored runtime file (README.md beside this file). The builder and the export gate refuse a runtime
 * whose bytes do not match (wave 2); test/site-runtime.test.ts checks the files in the repo.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** What is served (preview) and exported: upstream 0.3.1 plus Stash patches 1 through 4 in scrollcraft.js (README.md beside this file). */
export const SCROLL_RUNTIME_VERSION = "0.3.1+stash.4";
export const SCROLL_RUNTIME_COMMIT = "75d81f74e83692add18cd7a8a8e078b8a887a579";
/** Served pin: the runtime files preview serves (with `integrity`) and export writes. */
export const SCROLL_RUNTIME_SERVED_HASHES = {
  "scrollcraft.js": "002fef7967b2d257221fd785ac4f37f52c6a7910116d7a280c31997e33a1427d",
  "scrollcraft.css": "e19eb3aa73b0944626ca56e6e427c76f44753481e04d60f4bac20e8cf1d7758a",
  "boot.js": "59b9f65a26c77cb58afd45f9b397b2143c6437100992bc5e4c22060f0ffd8619",
} as const;
export type ScrollRuntimeFile = keyof typeof SCROLL_RUNTIME_SERVED_HASHES;
/**
 * Stored pin: the runtime copy written into every built rev, frozen at upstream 0.3.1 so that an earlier release (which
 * checks a rev's copy against these exact hashes) still previews and exports a rev built by this one. The stored-copy
 * check accepts exactly these bytes; nothing executes the stored copy (preview and export use the served files).
 */
export const SCROLL_RUNTIME_STORED_HASHES: Readonly<Record<ScrollRuntimeFile, string>> = {
  "scrollcraft.js": "4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39",
  "scrollcraft.css": SCROLL_RUNTIME_SERVED_HASHES["scrollcraft.css"],
  "boot.js": SCROLL_RUNTIME_SERVED_HASHES["boot.js"],
};
/** Source file in the runtime folder for each stored file (upstream 0.3.1 scrollcraft.js is kept byte-identical). */
export const SCROLL_RUNTIME_STORED_SOURCES: Readonly<Record<ScrollRuntimeFile, string>> = {
  "scrollcraft.js": "scrollcraft-0.3.1.js",
  "scrollcraft.css": "scrollcraft.css",
  "boot.js": "boot.js",
};
/**
 * Folder that holds the runtime files (server only): found from the working directory up to the repo root, so the
 * web bundler never tries to resolve this folder as a module (no `new URL(".", import.meta.url)`).
 */
export const SCROLL_RUNTIME_DIR: string = (() => {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(/*turbopackIgnore: true*/ dir, "pnpm-workspace.yaml"))) return join(/*turbopackIgnore: true*/ dir, "packages", "maker", "src", "site", "runtime");
    const up = dirname(dir);
    if (up === dir) throw new Error("the scroll runtime folder was not found (no pnpm-workspace.yaml above the working directory)");
    dir = up;
  }
})();
