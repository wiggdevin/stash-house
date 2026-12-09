/**
 * Hover Save button (slice 2F), a content script registered only while the person has it on (sw.ts `stash-hover`).
 * It shows a small Save button on images of at least 160 × 160 px after a 120 ms rest, like Savee's.
 * - No layout shift: one fixed-position host on <html>, 0 × 0, moved only by transform; nothing in the page flows.
 * - Host CSS cannot reach it: a closed shadow root and `all: initial !important` on the host.
 * - Only a real click saves (`isTrusted`); the worker reads the page address and title from the tab, not from here.
 * - Off: the worker unregisters the script and sends `stash-hover-teardown`, which removes every listener and node.
 * - QA: with `hoverProbe` set, each transition's per-frame rect and opacity go to the worker (docs/qa/design-companion/2f).
 */
import { eligible, enterAnimation, exitAnimation, HOVER_INTENT_MS, hoverFailure, placeButton } from "./hover-logic.ts";

declare global {
  interface Window {
    __stashHover?: () => void;
  }
}

(function start() {
  if (window.top !== window || window.__stashHover) return;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const host = document.createElement("stash-house-hover");
  host.style.cssText =
    "all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; contain: layout style !important; display: block !important;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    :host { all: initial; }
    button { all: initial; box-sizing: border-box; position: fixed; top: 0; left: 0; display: none; align-items: center; justify-content: center; gap: 6px;
      width: 72px; height: 32px; border-radius: 999px; background: #0a0a0a; color: #fafafa; font: 600 13px/1 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      box-shadow: 0 1px 0 rgba(255,255,255,.12) inset, 0 6px 20px rgba(0,0,0,.28); cursor: pointer; pointer-events: auto; will-change: transform, opacity; transform-origin: 20% 50%; }
    button:hover { background: #1c1c1c; }
    button:focus-visible { outline: 2px solid #fafafa; outline-offset: 2px; }
    button[data-state="saved"] { background: #1d9e55; }
    button[data-state="error"] { background: #e5484d; width: auto; padding: 0 12px; white-space: nowrap; }
    svg { width: 14px; height: 14px; }
  </style><button type="button" aria-label="Save to Stash House"><svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 2.5h8v11l-4-2.6-4 2.6z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg><span>Save</span></button>`;
  const btn = root.querySelector("button")!;
  const label = root.querySelector("span")!;
  document.documentElement.append(host);

  let target: HTMLImageElement | null = null;
  let intent: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let shown = false;
  let anim: Animation | null = null;
  let probe = false;
  void chrome.runtime.sendMessage({ type: "hover-probe-on" }).then((r) => (probe = (r as { data?: unknown } | undefined)?.data === true)).catch(() => undefined);

  /** QA only: sample the button's rect and opacity every frame while an animation runs. */
  function sample(a: Animation, name: string) {
    if (!probe) return;
    const out: { t: number; x: number; y: number; w: number; h: number; o: number }[] = [];
    const t0 = performance.now();
    const tick = () => {
      const r = btn.getBoundingClientRect();
      out.push({ t: Math.round(performance.now() - t0), x: r.x, y: r.y, w: r.width, h: r.height, o: Number(getComputedStyle(btn).opacity) });
      if (a.playState === "running") requestAnimationFrame(tick);
      else void chrome.runtime.sendMessage({ type: "hover-probe", name, reduced: reduced.matches, samples: out }).catch(() => undefined);
    };
    requestAnimationFrame(tick);
  }

  function show(img: HTMLImageElement) {
    const r = img.getBoundingClientRect();
    if (!eligible(r, innerWidth, innerHeight)) return;
    const p = placeButton(r, innerWidth, innerHeight);
    clearTimeout(hideTimer);
    target = img;
    btn.style.transform = `translate(${p.x}px, ${p.y}px)`;
    if (shown) {
      if (anim?.playState === "running") anim.finish(); // moved to another image mid-spring: land at the new place
      return;
    }
    shown = true;
    btn.dataset.state = "";
    label.textContent = "Save";
    btn.removeAttribute("title");
    btn.setAttribute("aria-label", "Save to Stash House");
    btn.style.display = "flex";
    anim?.cancel();
    // The spring runs on an inner property set (scale and rise) composed after the placement transform.
    const e = enterAnimation(reduced.matches);
    anim = btn.animate(e.keyframes.map((k) => ({ ...k, transform: `translate(${p.x}px, ${p.y}px) ${k.transform ?? ""}`.trim() })), e.options);
    sample(anim, "enter");
  }
  function hide(now = false) {
    clearTimeout(intent);
    clearTimeout(hideTimer);
    if (!shown) return;
    const go = () => {
      shown = false;
      target = null;
      anim?.cancel();
      const base = btn.style.transform;
      const x = exitAnimation(reduced.matches);
      const a = (anim = btn.animate(x.keyframes.map((k) => ({ ...k, transform: `${base} ${k.transform ?? ""}`.trim() })), x.options));
      sample(a, "exit");
      a.onfinish = () => {
        if (!shown) btn.style.display = "none";
      };
    };
    if (now) go();
    else hideTimer = setTimeout(go, 180);
  }

  const mediaOf = (n: EventTarget | null): HTMLImageElement | null => (n instanceof HTMLImageElement && n.currentSrc ? n : null);
  const onOver = (e: PointerEvent) => {
    if (e.composedPath()[0] === btn || e.target === host) {
      clearTimeout(hideTimer);
      return;
    }
    const img = mediaOf(e.target);
    clearTimeout(intent);
    if (!img) {
      if (shown) hide();
      return;
    }
    if (img === target && shown) {
      clearTimeout(hideTimer);
      return;
    }
    intent = setTimeout(() => show(img), HOVER_INTENT_MS);
  };
  const onOut = (e: PointerEvent) => {
    if (!e.relatedTarget) hide();
  };
  const onScroll = () => hide(true);
  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.isTrusted || !target || btn.dataset.state === "saving") return;
    const img = target;
    btn.dataset.state = "saving";
    label.textContent = "Saving";
    chrome.runtime
      .sendMessage({ type: "hover-save", url: img.currentSrc, kind: "image", alt: img.alt, w: img.naturalWidth, h: img.naturalHeight })
      .then((r) => {
        const ok = (r as { ok?: boolean } | undefined)?.ok === true;
        if (ok) {
          btn.dataset.state = "saved";
          label.textContent = "Saved";
        } else fail(r);
      })
      .catch((e: unknown) => fail({ error: e instanceof Error ? e.message : undefined }))
      .finally(() => {
        // A failure stays up longer: it carries a next step to read.
        hideTimer = setTimeout(() => hide(true), btn.dataset.state === "error" ? 3200 : 1200);
      });
  };
  const fail = (r: unknown) => {
    const f = hoverFailure(r);
    btn.dataset.state = "error";
    label.textContent = f.label;
    btn.title = f.reason;
    btn.setAttribute("aria-label", f.aria);
    // The failure pill is wider than Save: place it again by its own width so it stays on screen.
    if (target) {
      const p = placeButton(target.getBoundingClientRect(), innerWidth, innerHeight, btn.offsetWidth);
      btn.style.transform = `translate(${p.x}px, ${p.y}px)`;
    }
  };
  const opts = { capture: true, passive: true } as const;
  document.addEventListener("pointerover", onOver, opts);
  document.addEventListener("pointerout", onOut, opts);
  addEventListener("scroll", onScroll, opts);
  addEventListener("resize", onScroll, opts);
  btn.addEventListener("click", onClick);

  function teardown() {
    clearTimeout(intent);
    clearTimeout(hideTimer);
    document.removeEventListener("pointerover", onOver, opts);
    document.removeEventListener("pointerout", onOut, opts);
    removeEventListener("scroll", onScroll, opts);
    removeEventListener("resize", onScroll, opts);
    chrome.runtime.onMessage.removeListener(onMessage);
    host.remove();
    delete window.__stashHover;
  }
  const onMessage = (m: unknown) => {
    if ((m as { type?: string } | null)?.type === "stash-hover-teardown") teardown();
  };
  chrome.runtime.onMessage.addListener(onMessage);
  window.__stashHover = teardown;
})();
