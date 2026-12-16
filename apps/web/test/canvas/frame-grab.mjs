// From the repo root with isolated mock web/sync on 6160/6161:
// STASH_AUTH_MODE=open apps/sync/node_modules/.bin/tsx apps/web/test/canvas/frame-grab.mjs [screenshot-prefix]
import assert from "node:assert/strict";
import { withCanvas } from "../../../../docs/qa/canvas-input.mjs";
import { createFrame, addShape, addText, setAnim, LOCAL } from "../../../../packages/doc/src/index.ts";

function seed(doc) {
  const frame = createFrame(doc, { name: "Sample", makeType: "motion", x: -20, y: -55, width: 240, height: 180 }, LOCAL);
  const layer = addShape(doc, { frameId: frame, shape: "rect", width: 240, height: 180, style: { fill: "#3543bd" } }, LOCAL);
  const title = addText(doc, { frameId: frame, x: 16, y: 12, width: 200, height: 50, text: "Motion", style: { fontSize: 32 } }, LOCAL);
  setAnim(doc, title, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
  return { frame, layer, title };
}

async function test(page, { frame, layer, title }) {
  const { width, height } = page.viewportSize();
  const body = page.getByTestId("maker-frame-" + frame);
  const label = page.getByTestId("maker-frame-label-" + frame);
  const child = page.getByTestId("maker-node-" + layer);
  const heading = page.getByTestId("maker-node-" + title);
  const selected = page.getByTestId("maker-resize-" + layer);
  const pos = (loc) => loc.evaluate((el) => [parseFloat(el.style.left), parseFloat(el.style.top)]);
  async function drag(loc, dx, dy, offsetY) {
    const b = await loc.boundingBox();
    const x = b.x + b.width / 2, y = b.y + (offsetY ?? b.height / 2);
    assert(await loc.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [x, y]));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
    await page.mouse.up();
  }
  function check(name, ok, detail) {
    console.log(`[${ok ? "PASS" : "FAIL"}] M16 ${width} ${name} ${detail}`);
    if (!ok) process.exitCode = 1;
  }

  await child.click();
  await selected.waitFor();
  await label.click();
  assert.equal(await body.getAttribute("data-selected"), "true");
  const [x, y] = await pos(body), [u, v] = await pos(child), [a, b] = await pos(heading);
  await drag(child, 48, 32);
  const [fx, fy] = await pos(body), [cx, cy] = await pos(child), [tx, ty] = await pos(heading);
  check("selected frame", fx - x === 48 && fy - y === 32 && cx === u && cy === v && tx === a && ty === b,
    `frameDelta=(${fx-x},${fy-y}) childLocalDelta=(${cx-u},${cy-v})`);
  if (process.argv[2]) {
    await page.mouse.move(width - 8, 10);
    await page.screenshot({ path: `${process.argv[2]}-${width}x${height}.png`, animations: "disabled" });
  }
  await label.click();
  await child.click();
  check("layer click", await selected.isVisible(), "handle=" + await selected.isVisible());
  const h = (await label.boundingBox()).height;
  // Start inside the extra padding, above the original 17px label.
  assert.equal(await page.evaluate(() => window.stash.canvas.viewport().zoom), 1);
  await drag(label, -30, -24, 4);
  const [lx, ly] = await pos(body);
  check("label drag", h >= 32 && lx - fx === -30 && ly - fy === -24, `height=${h} delta=(${lx-fx},${ly-fy})`);
}
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  await withCanvas(seed, test, viewport);
}

// A gap of 80 world units leaves only 24 screen pixels at 30% zoom.
await withCanvas((doc) => {
  const frame = (name, y) => createFrame(doc, { name, makeType: "motion", x: 0, y, width: 480, height: 240 }, LOCAL);
  return { upper: frame("Upper", -160), lower: frame("Lower", 160) };
}, async (page, { upper, lower }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseWheel", x: 900, y: 500, modifiers: 2, deltaX: 0, deltaY: -100 * Math.log(0.3),
  });
  await page.waitForFunction(() => Math.abs(window.stash.canvas.viewport().zoom - 0.3) < 0.001);
  const top = page.getByTestId("maker-frame-" + upper);
  const bottom = page.getByTestId("maker-frame-" + lower);
  const box = await top.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 4);
  const hit = await top.getAttribute("data-selected") ? "upper" : await bottom.getAttribute("data-selected") ? "lower" : "none";
  const h = (await page.getByTestId("maker-frame-label-" + lower).boundingBox()).height;
  const ok = hit === "upper" && Math.abs(h - 17) < 0.1;
  console.log(`[${ok ? "PASS" : "FAIL"}] M16 stacked zoom=0.3 bottom strip selected=${hit} labelHeight=${Math.round(h)}`);
  if (!ok) process.exitCode = 1;
});
