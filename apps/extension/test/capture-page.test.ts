// pickRegion on a small fake DOM: only what the overlay uses (createElement, attachShadow, querySelector,
// documentElement.append, window key listeners, requestAnimationFrame).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cancelPick, pickRegion } from "../src/capture-page.ts";

class FakeEl {
  style: Record<string, string> & { cssText?: string } = {};
  classList = { add() {}, remove() {} };
  listeners: Record<string, ((e: unknown) => void)[]> = {};
  parent: FakeEl | null = null;
  kids: FakeEl[] = [];
  tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  attachShadow() {
    const els = new Map<string, FakeEl>();
    return {
      set innerHTML(_: string) {},
      querySelector: (sel: string) => els.get(sel) ?? (els.set(sel, new FakeEl(sel)), els.get(sel)!),
    };
  }
  addEventListener(type: string, f: (e: unknown) => void) {
    (this.listeners[type] ??= []).push(f);
  }
  setPointerCapture() {}
  append(k: FakeEl) {
    k.parent = this;
    this.kids.push(k);
  }
  remove() {
    if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this);
    this.parent = null;
  }
}

function page() {
  const root = new FakeEl("html");
  const keys: ((e: unknown) => void)[] = [];
  const g = globalThis as Record<string, unknown>;
  const saved = Object.fromEntries(["document", "addEventListener", "removeEventListener", "requestAnimationFrame", "innerHeight", "__stashPickCancel"].map((k) => [k, g[k]]));
  Object.assign(g, {
    document: {
      documentElement: root,
      createElement: (tag: string) => new FakeEl(tag),
      querySelector: (sel: string) => root.kids.find((k) => k.tag === sel) ?? null,
    },
    addEventListener: (_: string, f: (e: unknown) => void) => keys.push(f),
    removeEventListener: (_: string, f: (e: unknown) => void) => keys.splice(keys.indexOf(f), 1),
    requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
    innerHeight: 800,
  });
  return {
    hosts: () => root.kids.filter((k) => k.tag === "stash-house-region"),
    keys,
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

test("audit2: a second region pick on the same page ends the first; only one overlay is ever on the page", async () => {
  const p = page();
  try {
    const first = pickRegion();
    assert.equal(p.hosts().length, 1);
    const second = pickRegion();
    assert.equal(p.hosts().length, 1, "the first overlay (and its dimming) is gone before the second is shown");
    assert.equal(await first, null, "the first pick ends as cancelled");
    assert.equal(p.keys.length, 1, "only the second pick's key listener is left");
    assert.equal(cancelPick(), true, "the worker's cancel reaches the second pick");
    assert.equal(await second, null);
    assert.equal(p.hosts().length, 0);
  } finally {
    p.restore();
  }
});
