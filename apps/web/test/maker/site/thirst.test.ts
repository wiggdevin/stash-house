// @vitest-environment node
import { expect, it } from "vitest";
import { resolveChromium } from "@stash/maker/export";
import { SITE_REVIEW_VIEWS } from "@stash/schema";
import type { ImageResult } from "@stash/agent/tools";
import { setup, T, D, broken, hero, origin, getFrame, viewFrames } from "./scroll-lab";

it("a refuses a poster as video on build and change and tells the agent the fix", async () => {
  const f = setup();
  await expect(f.write(broken)).rejects.toThrow(/stash:<itemId>.*#cover/);
  expect(f.rev()).toBe(0);
  await f.write();
  await expect(
    f.edit([{ op: "section", key: "hero", html: broken.replace('src="stash:spin#cover">', '><source src="stash:spin#cover">') }]),
  ).rejects.toThrow(/#cover/);
  expect(f.rev()).toBe(1);
});
it("F8 explains file and poster addressing in build_site", () => {
  expect(D.build_site).toMatch(/video.*stash:<itemId>.*no part.*#cover.*poster/i);
});
it("b reads resolved files and every scroll setting", async () => {
  const f = setup();
  await f.write();
  expect(await f.read()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        tag: "video",
        media: "stash:spin",
        resolved: { kind: "video", src: expect.stringMatching(/^media\/m-.*\.mp4$/) },
        scroll: { "data-sc-scrub": "" },
      }),
      expect.objectContaining({ tag: "img", resolved: { kind: "image", src: expect.stringMatching(/\.jpg$/) } }),
      expect.objectContaining({ tag: "section", scroll: { "data-sc-act": "scrub", "data-sc-span": "2" } }),
      expect.objectContaining({ tag: "p", scroll: { "data-sc-cue": "0.14 0.44 0.25 0.25", "data-sc-reveal": "up" } }),
    ]),
  );
});
it("c removes and sets one attribute without disturbing the rest of the page", async () => {
  const f = setup();
  await f.write();
  const before = f.html(),
    stashId = (await f.read()).find((e) => e.tag === "p")!.stashId;
  const op = { op: "scroll", page: "index", stashId, name: "data-sc-reveal", value: null };
  await f.edit([op]);
  expect(f.html()).toBe(before.replace(' data-sc-reveal="up"', ""));
  expect((await f.read()).find((e) => e.stashId === stashId)?.scroll).toEqual({ "data-sc-cue": "0.14 0.44 0.25 0.25" });
  await f.edit([{ ...op, value: "up" }]);
  expect(f.html()).toBe(before);
  await expect(f.edit([{ ...op, value: "bogus" }])).rejects.toThrow();
  expect(f.rev()).toBe(3);
  await f.edit([{ ...op, name: "data-sc-count-linear", value: "" }]);
  expect((await f.read()).find((e) => e.stashId === stashId)?.scroll?.["data-sc-count-linear"]).toBe("");
  await expect(f.edit([{ ...op, name: "data-sc-stagger", value: "60" }])).rejects.toThrow(/sanitizer/);
  expect(f.rev()).toBe(4);
});
it.skipIf(!resolveChromium())(
  "d fully unclipped at 0.30 in the real preview",
  async () => {
    const f = setup();
    await f.write();
    expect((await f.open(origin + "/makes/site/" + f.makeId + "/1/index.html")).clip).toMatch(
      /^inset\(0%?(?:px)?(?: 0(?:px|%)?)*\)$/,
    );
  },
  15000,
);
it.skipIf(!resolveChromium())(
  "e renders the built revision after eight views and still refuses ordinary views",
  async () => {
    const f = setup();
    await expect(viewFrames(f.run, [f.frameId], origin)).rejects.toMatchObject({ status: 429 });
    await f.write();
    await expect(viewFrames(f.run, [f.frameId, "other"], origin)).rejects.toMatchObject({ status: 429 });
    const view = () => T.view_frame(f.ctx, { frameIds: [f.frameId] }) as Promise<ImageResult>;
    const first = await view();
    expect(first.images).toHaveLength(1);
    expect(first.meta).toMatchObject({ viewsLeft: 0, siteViewsLeft: SITE_REVIEW_VIEWS - 1 });
    await expect(T.view_items(f.ctx, {})).rejects.toThrow(/at most/);
    await expect(T.view_frame(f.ctx, { frameIds: ["other"] })).rejects.toThrow(/at most/);
    await T.rebuild_site_section(f.ctx, { makeId: f.makeId, rev: 1, key: "hero", html: hero.replace("THIRST", "New") });
    for (let i = 1; i < SITE_REVIEW_VIEWS; i++) expect((await view()).images).toHaveLength(1);
    await expect(view()).rejects.toThrow(/at most/);
    await expect(viewFrames(f.run, [f.frameId], origin)).rejects.toMatchObject({ status: 429 });
  },
  20000,
);

it.skipIf(!resolveChromium())(
  "a change grants review in a fresh run, never to a rebound frame",
  async () => {
    const f = setup();
    await f.write();
    const run = f.restart();
    const view = () => T.view_frame(f.ctx, { frameIds: [f.frameId] }) as Promise<ImageResult>;
    await expect(view()).rejects.toThrow(/at most/);
    const line = (await f.read()).find((e) => e.tag === "p")!;
    await f.edit([{ op: "scroll", page: "index", stashId: line.stashId, name: "data-sc-reveal", value: null }]);
    const read = async () => ({ frame: getFrame(f.ctx.canvas!, f.frameId)!, children: [] });
    const snap = await read();
    const wrong = await viewFrames(run, [f.frameId], origin, {
      read: async () => ({ ...snap, frame: { ...snap.frame, makeId: null } }),
    });
    expect(wrong.images).toHaveLength(0);
    expect(wrong.skipped[0]?.reason).toContain("changed");
    expect((await view()).images).toHaveLength(1);
  },
  15000,
);
