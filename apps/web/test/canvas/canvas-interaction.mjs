// From the repo root with isolated mock web/sync on 6160/6161:
// STASH_AUTH_MODE=open apps/sync/node_modules/.bin/tsx apps/web/test/canvas/canvas-interaction.mjs
import assert from "node:assert/strict";
import { withCanvas } from "../../../../docs/qa/canvas-input.mjs";
import { addCard, createFrame, pinLivePanel, placeItem, LOCAL, moveBy } from "../../../../packages/doc/src/index.ts";

function check(name, ok, detail) {
  console.log(`[${ok ? "PASS" : "FAIL"}] ${name} ${detail}`);
  if (!ok) process.exitCode = 1;
}

const sheets = [
  ["image", "image-sheet-media"],
  ["design-kit", "kit-sheet-cover"],
  ["site-template", "site-sheet-page"],
  ["video", "video-sheet-player-video"],
];

async function seed(doc, first) {
  const items = new Map(await Promise.all(sheets.map(async ([kind]) => [kind, await first(kind)])));
  const place = (kind, x, y, display) => placeItem(doc, {
    itemId: items.get(kind), itemKind: kind, x, y, display, width: 320, height: 300, cache: { title: kind },
  }, LOCAL);
  const ids = sheets.map(([kind], i) => place(kind, (i % 2) * 440 - 450, i < 2 ? -210 : 160, "sheet"));
  placeItem(doc, {
    itemId: await first("font-family"), itemKind: "font-family", x: 410, y: 200,
    display: "sheet", width: 390, height: 360, cache: { title: "Sample" },
  }, LOCAL);
  return { ids, card: place("image", 380, -160, "card") };
}

async function point(loc) {
  await loc.waitFor();
  const b = await loc.boundingBox();
  const x = Math.floor(b.x + b.width * 0.72), y = Math.floor(b.y + b.height * 0.4);
  assert(await loc.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [x, y]), String(loc));
  return { x, y };
}

async function drag(page, { x, y }, dx, dy) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
}

await withCanvas(seed, async (page, { ids, card }, doc) => {
  const el = (id) => page.getByTestId(id);
  const box = (id) => el("canvas-node-" + id).boundingBox();
  await page.evaluate(() => {
    window.cancelCount = 0;
    window.addEventListener("pointercancel", () => window.cancelCount++, true);
  });
  for (const [i, [kind, media]] of sheets.entries()) {
    const loc = el(media);
    await loc.waitFor();
    if (kind !== "video") await loc.evaluate((img) => img.decode());
    for (const busy of [false, true]) {
      let ticks = 0, passed = 0;
      const timer = busy && setInterval(() => moveBy(doc, [card], ++ticks % 2 ? 1 : -1, 0, "agent:fixture"), 55);
      const start = await page.evaluate(() => window.cancelCount);
      try {
        for (let n = 0; n < 10; n++) {
          const dx = n % 2 ? -48 : 48, dy = n % 2 ? -18 : 18;
          const at = await point(loc);
          const before = await box(ids[i]);
          await drag(page, at, dx, dy);
          const after = await box(ids[i]);
          if (after.x - before.x === dx && after.y - before.y === dy) passed++;
        }
      } finally {
        clearInterval(timer);
      }
      const cancelled = await page.evaluate(() => window.cancelCount) - start;
      check("M6 " + kind + (busy ? " busy" : " idle"), passed === 10 && !cancelled && (!busy || ticks),
        `${passed}/10 pointercancel=${cancelled}`);
    }
  }

  const input = el("font-sheet-sample-text");
  await input.waitFor();
  const field = await input.boundingBox();
  await drag(page, { x: field.x + 6, y: field.y + field.height / 2 }, 70, 0);
  const selected = await input.evaluate((el) => el.selectionEnd - el.selectionStart);
  check("M6 sheet text selection", selected > 0, `characters=${selected}`);

  const before = await box(card);
  const x = before.x + before.width / 2, y = before.y + before.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 90, y + 30);
  await page.mouse.move(x + 100, -5);
  await page.mouse.up();
  const after = await box(card);
  const dx = after.x - before.x, dy = after.y - before.y;
  check("M6b release outside host", dx === 90 && dy === 30, `delta=(${dx},${dy})`);

  const overscroll = await el("canvas-host").evaluate((host) =>
    [document.documentElement, document.body, host].map((el) => getComputedStyle(el).overscrollBehaviorX));
  check("M18 overscroll", overscroll.every((value) => value === "none"), overscroll.join("/"));
  const cdp = await page.context().newCDPSession(page);
  async function wheel(name, at, deltaX, deltaY, pan) {
    const view = () => page.evaluate(() => window.stash.canvas.viewport());
    const before = await view();
    await page.evaluate(() => {
      window.wheelEvent = null;
      window.addEventListener("wheel", (e) => { window.wheelEvent = e; }, { capture: true, once: true, passive: true });
    });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...at, deltaX, deltaY });
    await page.waitForFunction(() => window.wheelEvent);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const prevented = await page.evaluate(() => window.wheelEvent.defaultPrevented);
    const after = await view();
    const dx = after.x - before.x, dy = after.y - before.y;
    check("M18 " + name, prevented === (deltaX !== 0) && dx === (pan ? -deltaX : 0) && dy === (pan ? -deltaY : 0),
      `defaultPrevented=${prevented} view=(${dx},${dy})`);
  }
  for (const target of ["image-sheet-media", "video-sheet-player-video", "bare"]) {
    for (const dx of [91, -91]) {
      await wheel(target, target === "bare" ? { x: 1350, y: 100 } : await point(el(target)), dx, 0, true);
    }
  }
  addCard(doc, { cardKind: "note", body: "Line\n".repeat(60), x: -725, y: -160, width: 200, height: 240 }, LOCAL);
  pinLivePanel(doc, {
    libraryId: "chat", version: 1, source: 'root = Palette("Sample", ["#112233", "#445566"])',
    targetIds: [], x: -695, y: 135, width: 240, height: 240,
  }, LOCAL);
  const note = el("canvas-card-body-text");
  const panel = el("canvas-live-panel-body").locator("[data-panel-scroll]");
  await wheel("note body", await point(note), -91, 0, true);
  await wheel("pinned panel body", await point(panel), 91, 0, true);
  await wheel("vertical note", await point(note), 0, 91, false);
  const noteTop = await note.evaluate((el) => el.scrollTop);
  check("M18 note scroll", noteTop > 0, `scrollTop=${noteTop}`);

  // Model a new panel renderer that leaves its image natively draggable.
  await panel.evaluate(async (el) => {
    const img = new Image(80, 60);
    img.src = document.querySelector('[data-testid="image-sheet-media"]').currentSrc;
    el.prepend(img);
    await img.decode();
  });
  const start = await page.evaluate(() => window.cancelCount);
  const from = await panel.boundingBox();
  await drag(page, await point(panel.locator("img")), 48, 18);
  const to = await panel.boundingBox();
  const cancelled = await page.evaluate(() => window.cancelCount) - start;
  check("M6 pinned panel picture", to.x - from.x === 48 && to.y - from.y === 18 && !cancelled,
    `delta=(${to.x-from.x},${to.y-from.y}) pointercancel=${cancelled}`);

  await wheel("diagonal sheet", await point(el("image-sheet-media")), 91, 13, true);
  await wheel("vertical sheet", await point(el("image-sheet-media")), 0, 91, false);
  await wheel("rail", await point(el("canvas-rail")), 91, 0, false);
  await wheel("dock", await point(el("agent-pill")), 91, 0, false);
  await el("canvas-rail-layers").click();
  await wheel("sidebar", await point(el("canvas-sidebar")), 91, 0, false);
  await el("canvas-rail-assets").click();
  await wheel("tray", await point(el("canvas-tray")), -91, 0, false);
  await el("canvas-sidebar-close").click();
  await page.setViewportSize({ width: 1440, height: 340 });
  const strip = el("canvas-toolbar-scroll");
  await strip.evaluate((el) => { el.scrollTop = 0; });
  await wheel("vertical rail", await point(strip), 0, 91, false);
  const top = await strip.evaluate((el) => el.scrollTop);
  check("M18 rail scroll", top > 0, `scrollTop=${top}`);
  await page.goto(new URL("/", page.url()).href);
  await page.waitForFunction(() => !!window.stash?.library);
  const root = await page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorX);
  check("M18 library", root === "auto", root);
});

// Site sections use native drag in the canvas inspector, outside the world.
await withCanvas((doc) => createFrame(doc, {
  name: "Sample", makeType: "site", x: 0, y: 0, width: 640, height: 480,
}, LOCAL), async (page, frame) => {
  const el = (id) => page.getByTestId(id);
  await el("maker-frame-label-" + frame).click();
  await el("site-start").click();
  await el("site-plan-empty").waitFor();
  for (const type of ["hero", "gallery"]) {
    await el("site-plan-add").click();
    await el("site-plan-add-" + type).click();
  }
  await el("site-plan-move-gallery").dragTo(el("site-plan-section-hero"));
  const order = await el("site-plan-sections").locator(":scope > li").evaluateAll((rows) =>
    rows.map((row) => row.dataset.testid.replace("site-plan-section-", "")).join(","));
  check("M6 site plan reorder", order === "gallery,hero", `order=${order}`);
});
