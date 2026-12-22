// @vitest-environment node
/**
 * F5: with no image converter on the server, an outside assistant's preview is skipped with a plain reason. The
 * original file is never handed over as-is (it may carry metadata the re-encode would strip).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { solidPng } from "../ephemeral/images";
import { tempStore } from "../agent/server/helpers";

vi.mock("@stash/maker/clip", async (orig) => ({ ...(await orig<object>()), resolveFfmpeg: () => null }));
const dir = tempStore("preview-reencode");
const { getStore, buildUserItem, saveUpload } = await import("@stash/data");
const { downscale, itemPreview } = await import("@/agent-server/view");
const { PREVIEW_SIZES } = await import("@/assistant-server/previews");

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeAll(() => Object.defineProperty(process, "platform", { value: "linux" })); // no sips either
afterAll(() => Object.defineProperty(process, "platform", platform));

describe("assistant previews without a converter", () => {
  it("downscale with reencode refuses to pass the original through", async () => {
    const file = join(mkdtempSync(join(dir, "img-")), "small.png");
    writeFileSync(file, solidPng(16, 16));
    await expect(downscale(file, undefined, { ...PREVIEW_SIZES.small, reencode: true })).rejects.toMatchObject({ status: 422 });
    // The agent's own view keeps its fallback for small jpeg/png (it is a local model run, not an outside client).
    expect((await downscale(file, undefined, PREVIEW_SIZES.small)).byteLength).toBe(solidPng(16, 16).byteLength);
  });

  it("itemPreview skips the item with a plain reason", async () => {
    const s = getStore(fixtureScope()), up = saveUpload(solidPng(16, 16), s);
    const item = buildUserItem({ kind: "image", title: "Small", owned: true, payload: { media: { root: "store", path: up.path }, width: 16, height: 16 } });
    s.putItem(item);
    expect(await itemPreview(item, s, PREVIEW_SIZES.small)).toEqual({ skip: "this server has no image converter, so it cannot make a safe preview" });
  });
});
