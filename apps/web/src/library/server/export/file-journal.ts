import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { workspaceMediaPath } from "@stash/data";
import type { MakeOutput, StoreScope } from "@stash/schema";

export class FileJournal {
  readonly id = crypto.randomUUID();
  readonly outputs: MakeOutput[] = [];
  private readonly before = new Map<string, Buffer | null>();
  constructor(private readonly scope: StoreScope) {}

  addOutput(rev: number, file: Omit<MakeOutput, "rev" | "createdAt">): MakeOutput {
    const output = { ...file, rev: Math.max(1, rev), createdAt: new Date().toISOString() };
    this.outputs.push(output);
    return output;
  }

  touch(abs: string): void {
    const rel = relative(workspaceMediaPath(this.scope), abs);
    if (!this.before.has(rel)) { const f = workspaceMediaPath(this.scope, rel); this.before.set(rel, existsSync(f) ? readFileSync(f) : null); }
  }

  undo(): void {
    for (const [rel, bytes] of this.before) {
      try {
        const abs = workspaceMediaPath(this.scope, rel);
        if (bytes === null) rmSync(abs, { force: true }); else writeFileSync(abs, bytes);
      } catch { /* continue undoing remaining files */ }
    }
    this.before.clear();
  }

  get paths(): string[] { return [...this.before.keys()].map((rel) => workspaceMediaPath(this.scope, rel)); }
}
