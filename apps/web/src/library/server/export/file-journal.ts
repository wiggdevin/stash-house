/**
 * Remembers what the files a save-back writes looked like before, so a save that fails later can put the folder back:
 * a file that did not exist is removed, one that did exist gets its old bytes back. Call `touch(abs)` BEFORE writing.
 * Server only; used by saveMake (audit 2026-12-09 #80: save-back is all or nothing).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export class FileJournal {
  private readonly before = new Map<string, Buffer | null>();

  touch(abs: string): void {
    if (this.before.has(abs)) return;
    this.before.set(abs, existsSync(abs) ? readFileSync(abs) : null);
  }

  /** Put every touched file back; never throws (a failed undo must not hide the error that caused it). */
  undo(): void {
    for (const [abs, bytes] of this.before) {
      try {
        if (bytes === null) rmSync(abs, { force: true });
        else writeFileSync(abs, bytes);
      } catch {
        /* keep going: the other files still need undoing */
      }
    }
    this.before.clear();
  }

  /** The files this journal saw (for tests). */
  get paths(): string[] {
    return [...this.before.keys()];
  }
}
