import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";

/** The run's list of pictures its tools returned: the Antigravity hook opens an image file only when its hash is here. */
export function recordImageReceipts(images: readonly { data: string }[], max: number): void {
  const path = process.env.STASH_AGY_VIEWS;
  if (!path || !images.length) return;
  if (!/\/\.gemini\/config\/views-[\da-f-]{36}\.sha256$/.test(path)) throw new Error("invalid image receipt path");
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) || st.size + images.length * 65 > max * 65) throw new Error("invalid image receipt file");
    writeSync(fd, images.map((i) => createHash("sha256").update(i.data, "base64").digest("hex") + "\n").join(""));
  } finally { closeSync(fd); }
}
