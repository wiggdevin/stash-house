// The Saver panel never loads a page-supplied URL itself (review 1z B1 follow-up). A live run showed the thumbnail
// <img src="https://public.example/r.png"> following a 302 to http://127.0.0.1:<port>/secret.png: an <img> follows
// redirects and the policy check only saw the first address. Thumbnails come from the service worker ("thumb",
// fetched under media.ts with no redirects) as data: URLs. The panel needs chrome.* and a DOM, so this reads its source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");

test("every <img> in the panel takes its src from a service-worker thumbnail (data: URL), never a page URL", () => {
  const imgs = [...src.matchAll(/el\("img",\s*\{([^}]*)\}/g)].map((m) => m[1]!);
  assert.ok(imgs.length > 0, "the panel still shows thumbnails");
  for (const props of imgs) {
    const srcProp = /\bsrc:\s*([\w.]+)/.exec(props)?.[1];
    assert.equal(srcProp, "thumb", `img src must be the thumbnail data URL, got: ${props.trim()}`);
  }
  assert.match(src, /type:\s*"thumb"/, "thumbnails are asked from the service worker");
  assert.doesNotMatch(src, /\.src\s*=/, "no direct src assignment");
});

test("an arriving thumbnail updates only its own cell, not the whole panel (typing in the board fields is kept)", () => {
  // Review W5: the thumbnails go through the panel's one ThumbQueue; its definition and loadThumbs together.
  const body = /const thumbQueue = new ThumbQueue[\s\S]*?\nfunction loadThumbs[\s\S]*?\n}\n/.exec(src)?.[0];
  assert.ok(body, "loadThumbs exists");
  assert.doesNotMatch(body, /\brender\(\)/, "loadThumbs must not re-render the panel");
  assert.match(body, /showThumb\(/, "loadThumbs fills the one cell");
});
