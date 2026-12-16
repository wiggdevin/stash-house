// @vitest-environment node
/**
 * Spec 2A/2B: a run that may read peers' sites (a design loop seat, a Connect pairing with Images on) renders a built
 * site of its own canvas that someone else made, at the make's current rev. A make of another canvas, a stale binding,
 * an unbuilt make and a run without the flag stay skipped. The frame reader and the renderer are mocked.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { tempStore } from "./helpers";

const dir = tempStore("peer-site-view-2a");
const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);
const ORIGIN = "http://127.0.0.1:5580";
const { viewFrames } = await import("@/agent-server/view");
const { fixtureScope } = await import("../../fixture-store");
const { getStore, MakeStore } = await import("@stash/data");
type LiveRun = import("@/agent-server/state").LiveRun;

const scope = fixtureScope("c1", "c2");
const makes = new MakeStore(getStore(scope));
const built = (frameId: string, canvasId = "c1") => {
  const id = makes.ensure({ canvasId, frameId, makeType: "site", title: frameId }).id;
  makes.update(id, {}, { bumpRev: true });
  return id;
};
const peer = built("peer");
const elsewhere = built("moved", "c2");
const unbuilt = makes.ensure({ canvasId: "c1", frameId: "unbuilt", makeType: "site", title: "unbuilt" }).id;
const other = built("other");
const frames: Record<string, string> = { peer, moved: elsewhere, unbuilt, stale: other };
const read = async (_c: string, id: string) =>
  ({ frame: { id, name: id, width: 1280, height: 800, makeType: "site", makeId: frames[id] }, children: [] }) as unknown as import("@/library/server/export/frame-source").FrameSnapshot;
const renders: string[] = [];
const render = async (r: { url: string }) => (renders.push(r.url), { bytes: REAL_JPEG, contentType: "image/jpeg" as const, blocked: [] as string[] });
const run = (canvasSiteReads: boolean) =>
  ({ runId: "r", scope: "canvas:c1", storeScope: scope, views: 0, tools: new Set(["view_frame"]), ...(canvasSiteReads ? { canvasSiteReads } : {}) }) as unknown as LiveRun;

beforeEach(() => { renders.length = 0; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Spec 2A: view_frame renders a peer's built site of the same canvas", () => {
  it("renders the peer site at its current rev only for a run with canvasSiteReads", async () => {
    const out = await viewFrames(run(true), ["peer"], ORIGIN, { read, render, mediaBytes: () => 0 });
    expect(out.skipped).toEqual([]);
    expect(renders).toEqual([`${ORIGIN}/makes/site/${peer}/1/index.html`]);
    const plain = await viewFrames(run(false), ["peer"], ORIGIN, { read, render, mediaBytes: () => 0 });
    expect(plain.images).toEqual([]);
    expect(plain.skipped[0]!.reason).toMatch(/^a built site: /);
    expect(renders).toHaveLength(1);
  });

  it("skips another canvas's make, an unbuilt make and a binding to another frame", async () => {
    const out = await viewFrames(run(true), ["moved", "unbuilt", "stale"], ORIGIN, { read, render, mediaBytes: () => 0 });
    expect(out.images).toEqual([]);
    expect(out.skipped.map((s) => s.frameId)).toEqual(["moved", "unbuilt", "stale"]);
    expect(renders).toEqual([]);
  });
});
