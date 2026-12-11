/**
 * C2 review WARN 5 follow-up: the bounded part snapshot must not refuse a real Detach. Every detachable palette or
 * prompt in the library (read-only data home) makes a snapshot the detach op and the sync check accept. With the first
 * caps (64 swatches, 20,000 characters) 48 library prompts and palettes were refused.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CANVAS_SPEC, PartSnapshotSchema } from "@stash/schema";
import { Library, dataHome } from "@stash/data";
import { partSnapshot } from "@/canvas/part";

it("every detachable palette and prompt in the library makes a valid part snapshot", () => {
  const home = dataHome();
  if (!existsSync(join(home, "library.json"))) throw new Error(`STASH data home missing at ${home}; set STASH_DATA_HOME.`);
  const lib = Library.load(home);
  let checked = 0;
  const refused: string[] = [];
  for (const s of lib.summaries()) {
    const item = lib.item(s.id);
    if (!item) continue;
    for (const part of CANVAS_SPEC[item.kind].detachable) {
      const snap = partSnapshot(item, part);
      if (!snap) continue;
      checked++;
      if (!PartSnapshotSchema.safeParse(snap).success) refused.push(`${item.id} ${part}`);
    }
  }
  expect(checked).toBeGreaterThan(800);
  expect(refused).toEqual([]);
});
