// @vitest-environment node
/** Storyboard contact sheet, audit wave 3 (2026-12-15): a make deleted while its sheet renders (neon-maker-media-r1-6). */
import { existsSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getStore, MakeStore, makePath } from "@stash/data";
import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import { exportSheet, type SheetDeps } from "@/maker/storyboard/server/sheet-export";
import { fixtureScope } from "../../fixture-store";

describe("storyboard sheet export (audit wave 3)", () => {
  it("answers 404 and leaves no file when the make is deleted during the render", async () => {
    const scope = fixtureScope("c_sheet_w3");
    const makes = new MakeStore(getStore(scope));
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, LOCAL);
    const make = makes.ensure({ canvasId: "c_sheet_w3", frameId, makeType: "storyboard", title: "Board" });
    const dir = makePath(make.id, "", scope).abs;
    // DELETE /api/makes/:id during the Chromium render: the row and the make folder go.
    const render = (async () => {
      makes.delete(make.id);
      rmSync(dir, { recursive: true, force: true });
      return { bytes: Buffer.from("png") };
    }) as unknown as NonNullable<SheetDeps["render"]>;
    const read = async () => [{ frame: getFrame(doc, frameId)!, children: [] }];
    const err = await exportSheet(scope, make, { format: "png" }, "http://127.0.0.1:1", { render, read, makes }).then(() => null, (e: unknown) => e);
    expect(existsSync(dir)).toBe(false);
    expect(err).toMatchObject({ status: 404 });
  });
});
