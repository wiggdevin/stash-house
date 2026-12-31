import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export const SCROLL_RUNTIME_VERSION = "0.3.1+stash.6";
export const SCROLL_RUNTIME_SERVED_HASHES = {
  "scrollcraft.js": "531eabf5edf35e3745273ca421f44aaf56e3b8f5df9e8b298253dbe2546a19b4",
  "scrollcraft.css": "e19eb3aa73b0944626ca56e6e427c76f44753481e04d60f4bac20e8cf1d7758a",
  "boot.js": "59b9f65a26c77cb58afd45f9b397b2143c6437100992bc5e4c22060f0ffd8619",
} as const;
export type ScrollRuntimeFile = keyof typeof SCROLL_RUNTIME_SERVED_HASHES;
export const SCROLL_RUNTIME_STORED_HASHES: Readonly<Record<ScrollRuntimeFile, string>> = {
  "scrollcraft.js": "4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39",
  "scrollcraft.css": SCROLL_RUNTIME_SERVED_HASHES["scrollcraft.css"],
  "boot.js": SCROLL_RUNTIME_SERVED_HASHES["boot.js"],
};
export const SCROLL_RUNTIME_DIR: string = (() => {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(/*turbopackIgnore: true*/ dir, "pnpm-workspace.yaml"))) return join(/*turbopackIgnore: true*/ dir, "packages", "maker", "src", "site", "runtime");
    const up = dirname(dir);
    if (up === dir) throw new Error("the scroll runtime folder was not found (no pnpm-workspace.yaml above the working directory)");
    dir = up;
  }
})();
