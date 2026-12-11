/**
 * Remembers what the files a save-back writes looked like before, so a save that fails later can put the folder back:
 * a file that did not exist is removed, one that did exist gets its old bytes back. Call `touch(abs)` BEFORE writing.
 * Server only; used by saveMake (audit 2026-12-09 #80: save-back is all or nothing).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { workspaceMediaPath } from "@stash/data";
import type { MakeOutput, StoreScope } from "@stash/schema";
import { relative } from "node:path";

export class FileJournal {
  constructor(private readonly scope:StoreScope) {}
  readonly id = crypto.randomUUID();
  /** Output rows wait until the save's item and boards can commit with them. */
  readonly outputs: MakeOutput[] = [];
  private readonly before = new Map<string, Buffer | null>();

  addOutput(rev: number, file: Omit<MakeOutput, "rev" | "createdAt">): MakeOutput {
    const output = { ...file, rev: Math.max(1, rev), createdAt: new Date().toISOString() };
    this.outputs.push(output);
    return output;
  }

  touch(abs: string): void {
    const rel=relative(workspaceMediaPath(this.scope),abs);
    const file=workspaceMediaPath(this.scope,rel);
    if (this.before.has(rel)) return;
    this.before.set(rel, existsSync(file) ? readFileSync(file) : null);
  }

  /** Put every touched file back; never throws (a failed undo must not hide the error that caused it). */
  undo(): void {
    for (const [rel, bytes] of this.before) {
      try {
        const abs=workspaceMediaPath(this.scope,rel);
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
    return [...this.before.keys()].map(rel=>workspaceMediaPath(this.scope,rel));
  }
}
