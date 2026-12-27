// What a visitor holds on a piece, against a plain model of it: the real player in jsdom, with time and input by hand.
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileMotion, mountMotion, validateMotionSpec } from "../src/motion-studio";
import { KINDS, holds, model, seeded, type Kind } from "./fixtures/motion-holds";

// jsdom is a dependency of apps/web, as playwright-core is one of this package for the tests there.
const { JSDOM } = createRequire(new URL("../../../apps/web/package.json", import.meta.url))("jsdom") as { JSDOM: new (html: string, o: object) => { window: any } };
const PATH: Record<string, string[]> = { out: [], card: ["card"], btn: ["btn", "card"], lone: ["lone"] };
const had = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
beforeAll(() => { Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: (el: any) => el.ownerDocument.defaultView.getComputedStyle(el) }); });
afterAll(() => { if (had) Object.defineProperty(globalThis, "getComputedStyle", had); else delete (globalThis as any).getComputedStyle; });

/** A piece on a page, and the same visitor for it and for the model. */
function visit(kind: Kind, before: (root: any) => void = () => {}) {
  const setup = holds(kind), checked = validateMotionSpec(setup.spec); if (!checked.ok) throw new Error(checked.errors.map((e) => e.message).join("\n"));
  const { window: win } = new JSDOM(`<div id="root" class="sm-stage">${checked.spec.html}</div><button id="else"></button>`, { pretendToBeVisual: true }), page = win.document, root = page.getElementById("root");
  let now = 0, frames: ((t: number) => void)[] = [], quiet = false, visible = true;
  win.requestAnimationFrame = (fn: (t: number) => void) => frames.push(fn); win.cancelAnimationFrame = (n: number) => { frames[n - 1] = () => {}; };
  Object.defineProperty(win.performance, "now", { value: () => now });
  const query = Object.assign(new win.EventTarget(), {}); Object.defineProperty(query, "matches", { get: () => quiet }); win.matchMedia = () => query;
  const { matches } = win.Element.prototype; win.Element.prototype.matches = function (this: any, s: string) { return s === ":focus-visible" ? visible && page.activeElement === this : matches.call(this, s); };
  // A host page that keeps to itself what ends.
  let hushed = false; for (const type of ["pointerup", "pointercancel", "keyup"]) page.addEventListener(type, (e: any) => { if (hushed) e.stopPropagation(); }, true);
  before(root); const player = mountMotion(root, compileMotion(checked.spec), { interactive: true }), m = model(setup); m.loops(kind === "looping");
  const part = (name: string) => root.querySelector(`[data-part="${name}"]`), at = new Map([[1, "out"], [2, "out"]]), down = new Set<number>(), keys = new Set<string>(), button = part("btn"), log: string[] = [];
  const target = (name: string) => (name === "out" ? page.body : (part(name) ?? part("card")));
  const point = (type: string, el: any, pointerId: number, bubbles = true, button = 0) => el.dispatchEvent(new win.PointerEvent(type, { pointerId, bubbles, button, cancelable: true }));
  const chain = (name: string) => PATH[name]!.filter((p) => part(p));
  const focused = () => { let el = page.activeElement; const out: string[] = []; for (; el && el !== page; el = el.parentElement) if (el.dataset?.part) out.push(el.dataset.part); return out; };
  const press = (key: string) => key.replace("NumpadEnter", "Enter").replace("Space", " ");
  const step = (ms: number) => { now += ms; const due = frames; frames = []; for (const fn of due) fn(now); };
  const wait = (ms: number) => { for (let t = 0; t < ms; t += 50) step(50); };
  const x = (name: string) => Number(/translate(?:3d|X)?\(([-\d.]+)px/.exec(part(name).style.transform)?.[1] ?? 0);
  const acts = {
    move(id: number, to: string) {
      if (to === "btn" && !part("btn")) to = "card";
      const was = at.get(id)!, from = chain(was), into = chain(to); at.set(id, to); point("pointerover", target(to), id);
      for (const p of from) if (!into.includes(p)) { point("pointerleave", part(p), id, false); m.drop((i, by) => i.part === p && by === `over ${id}`); }
      const fresh = into.filter((p) => !from.includes(p)).reverse(); for (const p of fresh) { point("pointerenter", part(p), id, false); m.take("hover", [p], `over ${id}`); }
    },
    hush(on: boolean) { hushed = on; },
    /** The right button opens a menu, which keeps the release to itself. */
    menu(id: number, button: number) { if (!down.has(id)) point("pointerdown", target(at.get(id)!), id, true, button); },
    /** Shows a moment, as the editor does. What was held is held no more. */
    seek(ms: number) { void player.seek(ms); m.drop(() => true); down.clear(); const shown = player.currentMs(); wait(100); release(); wait(400); if (player.currentMs() !== shown) throw new Error(`${kind}: it is at ${player.currentMs()} ms, not where it was put, ${shown}, after ${log.join(" ")}`); },
    down(id: number) { if (down.has(id)) return; down.add(id); m.take("press", chain(at.get(id)!), `pointer ${id}`); point("pointerdown", target(at.get(id)!), id); },
    up(id: number) { if (!down.delete(id)) return; m.drop((_, by) => by === `pointer ${id}`); point("pointerup", target(at.get(id)!), id); },
    cancel(id: number) { down.delete(id); m.drop((_, by) => by === `pointer ${id}` || by === `over ${id}`); point("pointercancel", target(at.get(id)!), id); for (const p of chain(at.get(id)!)) point("pointerleave", part(p), id, false); at.set(id, "out"); },
    focus(to: string, shown: boolean) {
      if (to === "btn" && !part("btn")) return;
      const el = to === "out" ? null : part(to), was = focused(), into = el ? chain(to) : []; if (el === page.activeElement) return;
      visible = shown; m.drop((i, by) => /^(focus|key)/.test(by) && was.includes(i.part) && !into.includes(i.part)); if (el && !shown) m.drop((i, by) => by === "focus" && into.includes(i.part));
      if (el && shown) m.take("hover", into, "focus");
      if (el) el.focus(); else page.activeElement.blur();
    },
    keydown(code: string) { const on = focused(), repeat = keys.has(code); keys.add(code); if (!repeat) m.take("press", on, `key ${code}`); page.activeElement.dispatchEvent(new win.KeyboardEvent("keydown", { code, key: press(code), repeat, bubbles: true, cancelable: true })); },
    keyup(code: string) { keys.delete(code); m.drop((_, by) => by === `key ${code}`); page.activeElement.dispatchEvent(new win.KeyboardEvent("keyup", { code, key: press(code), bubbles: true })); },
    leave() { m.drop((_, by) => by === "focus"); m.drop((_, by) => /^(pointer|key)/.test(by)); down.clear(); win.dispatchEvent(new win.Event("blur")); page.activeElement.blur(); },
    refresh() { player.refresh(); },
    /** Takes the button away, or puts it back, or another one in its place. */
    swap(how: "off" | "on" | "new" | "same") {
      const el = part("btn"); if ((how === "on") === !!el) return;
      const gone = page.activeElement === el; if (gone && el) m.drop((_, by) => by === "focus" || by.startsWith("key"));
      if (el) m.drop((i, by) => i.part === "btn" && (how !== "same" || !by.startsWith("pointer")));
      if (how === "on") part("card").append(button); else { el.remove(); if (how === "new") part("card").append(el.cloneNode()); if (how === "same") part("card").append(el); }
      for (const [id, where] of at) if (where === "btn") { at.set(id, "card"); point("pointerover", part("card"), id); }
      player.refresh();
    },
    still(on: boolean) { if (quiet === on) return; quiet = on; m.loops(kind === "looping" && !on); m.again(); query.dispatchEvent(new win.Event("change")); },
    wait,
  };
  type Act = { [K in keyof typeof acts]: [K, ...Parameters<(typeof acts)[K]>] }[keyof typeof acts];
  const act = ([name, ...args]: Act) => { log.push(`${name}(${args.join(", ")})`); (acts[name] as (...a: unknown[]) => void)(...args); };
  /** Lets everything come to its place, and looks whether that is the right one, and stays so. */
  const check = (why = "") => {
    wait(2500);
    for (let n = 0; n < 2; n++, wait(200)) for (const clock of kind === "owned" ? ["knob", "mark"] : ["knob"]) {
      const want = m.want(clock), got = x(clock), ok = want === null ? player.playing() && got >= 0 && got <= 10 : got === want;
      if (!ok) throw new Error(`${why}${kind}: ${clock} is at ${got}${player.playing() ? " and moving" : ""}, not ${want ?? "in the loop"}, with ${m.says()} held, after ${log.join(" ")}`);
    }
  };
  const release = () => { for (const id of [1, 2]) { act(["up", id]); act(["move", id, "out"]); } for (const code of [...keys]) act(["keyup", code]); act(["focus", "out", false]); };
  return { act, check, release, x, m, page, part, win, player, end: () => { player.destroy(); win.close(); } };
}
type Visit = ReturnType<typeof visit>;
type Act = Parameters<Visit["act"]>[0];

function wander(seed: number, long: number) {
  const pick = seeded(seed), one = <T>(list: readonly T[]): T => list[pick(list.length)]!, kind = KINDS[seed % KINDS.length]!, two = pick(2) === 1, v = visit(kind), why = `seed ${seed}, `;
  const id = () => (two ? 1 + pick(2) : 1), code = () => one(["Space", "Enter", "NumpadEnter"]);
  for (let n = 0; n < long; n++) {
    v.act(one<() => Act>([
      () => ["move", id(), one(["out", "card", "btn", "btn", "lone"])], () => ["move", id(), one(["out", "card", "btn"])], () => ["down", id()], () => ["down", id()], () => ["up", id()], () => ["up", id()], () => ["cancel", id()], () => ["menu", id(), 1 + pick(2)], () => ["hush", pick(2) === 0],
      () => ["focus", one(["card", "btn", "btn", "lone", "out"]), pick(3) > 0], () => ["keydown", code()], () => ["keydown", code()], () => ["keyup", code()], () => ["leave"], () => ["refresh"], () => ["swap", one(["off", "on", "on", "new", "same"])], () => ["still", pick(3) === 0], () => ["wait", 50 * pick(8)],
    ])());
    if (pick(3) === 0) v.check(why);
  }
  v.check(why); v.release(); v.check(why);
  if (!v.part("btn")) v.act(["swap", "on"]);
  // Nothing is left over: the next press works, and lets go.
  for (const act of [["move", 1, "btn"], ["down", 1], ["up", 1], ["move", 1, "out"], ["focus", "btn", false], ["keydown", "Enter"], ["keyup", "Enter"]] as Act[]) { v.act(act); v.check(why); }
  v.end();
}

describe("what is held on a piece", () => {
  it.each(KINDS)("is shown as the newest that is held, else rest, whatever a visitor does (%s)", async (kind) => {
    const failed: string[] = [], only = Number(process.env.HOLDS_SEED) || 0, from = KINDS.indexOf(kind) + KINDS.length;
    for (let n = 0; n < (only ? 1 : 750); n++) { const seed = only || from + n * KINDS.length; if (only && seed % KINDS.length !== KINDS.indexOf(kind)) break; try { wander(seed, 4 + (n % 22)); } catch (e) { failed.push(String((e as Error).message)); }
      // Vitest gives up on a file that does not let it report for a minute, and says so as an error of the whole run.
      await new Promise((done) => setImmediate(done)); }
    // The shortest one says the most. HOLDS_SEED runs one seed alone.
    expect(failed.length, failed.sort((a, b) => a.length - b.length)[0]).toBe(0);
  }, 120_000);

  const names: Record<string, Act[]> = {
    "a window that is left while a key is down": [["focus", "btn", true], ["keydown", "Enter"], ["leave"], ["wait", 500], ["keyup", "Enter"], ["focus", "btn", false], ["keydown", "Enter"], ["keyup", "Enter"]],
    "a window that is left while a pointer is down": [["move", 1, "btn"], ["down", 1], ["leave"], ["move", 1, "out"]],
    "a button that is taken away while it is pressed, and put back": [["move", 1, "btn"], ["down", 1], ["swap", "off"], ["up", 1], ["swap", "on"], ["move", 1, "btn"], ["down", 1], ["up", 1]],
    "another button in the place of a pressed one": [["move", 1, "btn"], ["down", 1], ["swap", "new"], ["move", 1, "btn"], ["down", 1], ["up", 1]],
    "a pointer that leaves the inner hover during a press, and lets go over the outer one": [["move", 1, "btn"], ["down", 1], ["move", 1, "card"], ["up", 1]],
    "a pointer that leaves a control with the focus": [["focus", "btn", true], ["move", 1, "btn"], ["move", 1, "out"]],
    "a focus that goes while the pointer stays": [["move", 1, "btn"], ["focus", "btn", true], ["focus", "out", true]],
    "both Enter keys": [["focus", "btn", true], ["keydown", "Enter"], ["keydown", "NumpadEnter"], ["keyup", "Enter"], ["keyup", "NumpadEnter"]],
    "reduced motion that comes and goes during a press": [["move", 1, "btn"], ["down", 1], ["still", true], ["still", false], ["up", 1], ["still", true], ["down", 1], ["up", 1], ["move", 1, "out"]],
    "a press again while the one before is on its way back": [["move", 1, "btn"], ["down", 1], ["wait", 100], ["up", 1], ["wait", 50], ["down", 1], ["up", 1]],
    "a press with the mouse under a hover that came after a key": [["focus", "btn", false], ["keydown", "Enter"], ["move", 1, "btn"], ["keyup", "Enter"], ["down", 1], ["up", 1]],
    "a right click whose menu is closed with Escape": [["move", 1, "btn"], ["menu", 1, 2], ["move", 1, "out"], ["move", 1, "btn"], ["menu", 1, 1]],
    "a host page that stops what ends": [["hush", true], ["move", 1, "btn"], ["down", 1], ["up", 1], ["down", 1], ["cancel", 1], ["focus", "btn", false], ["keydown", "Enter"], ["keyup", "Enter"]],
    "a press, a key and the focus on a part in another": [["move", 1, "btn"], ["down", 1], ["up", 1], ["move", 1, "out"], ["focus", "btn", true], ["keydown", "Enter"], ["keyup", "Enter"]],
    "a press that ends where it began, before a frame was drawn": [["move", 1, "btn"], ["down", 1], ["up", 1], ["move", 1, "out"]],
  };
  it("puts back the styles that it changed, and no others", () => {
    const v = visit("shared", (root) => root.querySelector('[data-part="knob"]').setAttribute("style", "transform: rotate(3deg) !important; color: red")), knob = v.part("knob").style;
    v.act(["move", 1, "btn"]); v.check(); knob.setProperty("outline-width", "2px"); knob.setProperty("color", "blue"); v.part("card").style.setProperty("color", "green"); v.player.destroy();
    expect([knob.transform, knob.getPropertyPriority("transform"), knob.getPropertyValue("outline-width"), knob.color, v.part("card").getAttribute("style"), v.part("lone").hasAttribute("style")]).toEqual(["rotate(3deg)", "important", "2px", "blue", "color: green;", false]);
  });

  it("knows how long each finger has stayed on a press", () => {
    // jsdom has no fingers of its own.
    const v = visit("shared"), btn = v.part("btn"), touch = (type: string, id: number, at: number, all = 1) => { const e = new v.win.Event(type, { bubbles: true, cancelable: true }); Object.defineProperties(e, { timeStamp: { value: at }, changedTouches: { value: [{ identifier: id }] }, touches: { value: Array.from({ length: all }) } }); btn.dispatchEvent(e); return e.defaultPrevented; };
    touch("touchstart", 1, 1000); touch("touchstart", 2, 1500, 2);
    expect([touch("touchmove", 1, 1550), touch("touchmove", 2, 1550)]).toEqual([true, false]);
    v.act(["refresh"]); expect([touch("touchmove", 1, 1560), touch("touchmove", 2, 1560), touch("touchmove", 3, 1560)]).toEqual([true, false, false]);
    touch("touchstart", 1, 2000); expect(touch("touchmove", 1, 2100)).toBe(false); v.end();
  });

  it.each(["owned", "shared"] as const)("stays where it is put, whatever is let go after that (%s)", (kind) => {
    const all: Act[][] = [[["move", 1, "btn"]], [["move", 1, "btn"], ["down", 1]], [["focus", "btn", true], ["keydown", "Enter"]]];
    for (const held of all) for (const ms of [500, 1200, 1400, 1600]) { const v = visit(kind); for (const act of held) v.act(act); v.act(["seek", ms]); expect(v.player.currentMs()).toBe(ms); v.end(); }
  });

  for (const [name, all] of Object.entries(names)) it.each(KINDS)(`follows ${name} (%s)`, (kind) => {
    // Once with time for each step, and once at a stroke.
    for (const slow of [true, false]) { const v = visit(kind); for (const act of all) { v.act(act); if (slow) v.check(); } v.check(); v.release(); v.check(); v.end(); }
  });
});
