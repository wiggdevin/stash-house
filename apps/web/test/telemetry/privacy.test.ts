/** N7 telemetry privacy: route gate (fail closed), route templates, replay text and attribute masks, event policy. */
import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  ALLOWED_ROUTES, BLOCKED_ROUTES, captureAllowed, clientErrorProperties, hostScrubber, maskAttribute, maskText, placeOf,
  PLACEHOLDER_HOST, PLACEHOLDER_ORIGIN, redactSearchQuery, routeTemplate, sanitizeEvent, scrubCss, templateUrl, VISIBLE_ATTRIBUTE,
} from "@/lib/telemetry/privacy";

const origin = "https://stash.example.test:5731";
const scrub = hostScrubber([placeOf(origin)!]);

it("classifies every page route as allowed or blocked, so a new page sends nothing until it is listed", () => {
  const pages: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) walk(join(dir, f.name));
      else if (f.name === "page.tsx") pages.push(join(dir, f.name));
    }
  };
  const app = resolve("src/app");
  walk(app);
  const routes = pages.map(p => relative(app, p).split("/").slice(0, -1))
    .filter(parts => !parts.some(s => s.startsWith("@"))) // parallel-route slots (the item modal) share their page's URL
    .map(parts => "/" + parts.filter(s => !/^\(.*\)$/.test(s)).join("/"));
  expect(new Set(routes)).toEqual(new Set([...ALLOWED_ROUTES, ...BLOCKED_ROUTES]));
  expect(BLOCKED_ROUTES).toEqual(expect.arrayContaining(["/connect-extension", "/connect-agents", "/agent-log"]));
});

it("refuses credential pages and unknown routes, with or without a workspace prefix", () => {
  for (const p of ["/agent-log", "/w/personal/agent-log", "/connect-extension", "/connect-agents", "/w/personal/connect-extension", "/w/ws_1/connect-agents",
    "/auth/account", "/some/new/page", "/b", "/b/x/y", "", "b/x"]) expect(captureAllowed(p), p).toBe(false);
  for (const p of ["/", "/b/board-1", "/search", "/w/personal", "/w/personal/canvas/main", "/i/item_9"]) expect(captureAllowed(p), p).toBe(true);
});

it("turns concrete URLs into route templates without query or hash", () => {
  expect(routeTemplate("/b/my-board-id")).toBe("/b/[boardId]");
  expect(routeTemplate("/w/team1/i/item7?x=1#h")).toBe("/w/[workspace]/i/[itemId]");
  expect(routeTemplate("/w/team1")).toBe("/w/[workspace]");
  expect(routeTemplate("/api/media/abc")).toBeNull();
  expect(templateUrl("/search?q=zqsecret&board=b1#top", origin)).toBe("/search");
  expect(templateUrl(origin + "/canvas/cv_42", origin)).toBe("/canvas/[canvasId]");
  expect(templateUrl("/api/media/item_9/thumb.png", origin)).toBe("/[path]");
  expect(templateUrl("/_next/static/chunks/a.js", origin)).toBe("/_next/static/chunks/a.js");
  expect(templateUrl("https://elsewhere.example.test/private?id=1", origin)).toBe("*");
});

it("masks all replay text except opt-in chrome", () => {
  document.body.innerHTML = `<nav ${VISIBLE_ATTRIBUTE}><a>Boards</a></nav><main><p>My private board</p><p data-testid="user-code">QWER-7788</p></main>`;
  const boards = document.querySelector("a")!;
  const priv = document.querySelector("main p")!;
  const code = document.querySelector('[data-testid="user-code"]')!;
  expect(maskText("Boards", boards)).toBe("Boards");
  expect(maskText("My private board", priv)).toBe("** ******* *****");
  expect(maskText("QWER-7788", code)).toBe("*********");
  expect(maskText("x", null)).toBe("*");
});

it("masks text, value and data attributes, and templates URL attributes", () => {
  document.body.innerHTML = `<nav ${VISIBLE_ATTRIBUTE}><button title="Open boards">x</button></nav><a href="/b/b_1"><img alt="photo of me" src="/api/media/m1.png"></a><input value="typed">`;
  const chrome = document.querySelector("button")!;
  const link = document.querySelector("a")!;
  const img = document.querySelector("img")!;
  const input = document.querySelector("input")!;
  expect(maskAttribute("title", "Open boards", chrome, origin)).toBe("Open boards");
  expect(maskAttribute("title", "Board: holiday", link, origin)).toBe("********");
  expect(maskAttribute("aria-label", "Results for zq", link, origin)).not.toContain("zq");
  expect(maskAttribute("placeholder", "Search zq", input, origin)).not.toContain("zq");
  expect(maskAttribute("alt", "photo of me", img, origin)).not.toContain("photo");
  expect(maskAttribute("data-testid", "board-tile-b_1", link, origin)).not.toContain("b_1");
  expect(maskAttribute("data-testid", "x", chrome, origin)).toBe("*"); // data-* is never readable, even in chrome
  expect(maskAttribute("value", "typed", input, origin)).not.toContain("typed");
  expect(maskAttribute("href", "/b/b_1", link, origin)).toBe("/b/[boardId]");
  expect(maskAttribute("href", "/search?q=zq#x", link, origin)).toBe("/search");
  expect(maskAttribute("src", origin + "/api/media/m1.png", img, origin)).toBe("/[path]");
  expect(maskAttribute("srcset", "/api/media/m1.png 2x", img, origin)).not.toContain("m1");
  expect(maskAttribute("style", "background:url(/api/media/m1.png)", link, origin)).toBe("background:url()");
  expect(maskAttribute("class", "rounded-xl p-5", link, origin)).toBe("rounded-xl p-5");
});

it("keeps only structural attributes; ids become opaque tokens that still link a label to its input", () => {
  const input = document.createElement("input");
  const id = maskAttribute("id", "r1-zqprivvar", input, origin);
  expect(id).toMatch(/^x-r\d+$/);
  expect(maskAttribute("for", "r1-zqprivvar", input, origin)).toBe(id); // same value, same token
  expect(maskAttribute("aria-labelledby", "r1-zqprivvar other-zq", input, origin)).toMatch(/^x-r\d+ x-r\d+$/);
  expect(maskAttribute("aria-controls", "frame-zqframe", input, origin)).not.toContain("zq");
  expect(maskAttribute("name", "zqprivvar", input, origin)).toBe("********");
  expect(maskAttribute("aria-roledescription", "zqnote", input, origin)).not.toContain("zq");
  expect(maskAttribute("x-made-up", "zqsecret", input, origin)).toBe("********"); // unknown: masked
  expect(maskAttribute("aria-expanded", "true", input, origin)).toBe("true");
  expect(maskAttribute("viewBox", "0 0 24 24", input, origin)).toBe("0 0 24 24");
  expect(maskAttribute("fill", "url(#grad-zq)", input, origin)).toMatch(/^url\(#x-r\d+\)$/);
  expect(maskAttribute("fill", "currentColor", input, origin)).toBe("currentColor");
});

it("scrubs media URLs and library font names out of CSS, keeping build assets and generic families", () => {
  const face = '@font-face{font-family:"stash-font-it_zqfont";src:url("/w/personal/media/zqdir/f.woff2") format("woff2");}';
  const out = scrubCss(face);
  expect(out).not.toMatch(/zq|media/);
  expect(out).toMatch(/font-family:"x-f\d+";src:url\(\) format\("woff2"\)/);
  const inline = 'font-family: "stash-font-it_zqfont", "Zq Private Face", "Inter Variable", system-ui, sans-serif; font-size: 12px';
  const scrubbed = scrubCss(inline);
  expect(scrubbed).not.toContain("zq");
  expect(scrubbed).not.toContain("Private");
  expect(scrubbed).toContain('"Inter Variable", system-ui, sans-serif; font-size: 12px');
  expect(scrubCss(scrubbed)).toBe(scrubbed); // idempotent: before_send runs it again over replay data
  expect(scrubCss("src:url(/_next/static/media/a.woff2)")).toBe("src:url(/_next/static/media/a.woff2)");
  expect(scrubCss(`src:url("/media/zq (v2)/name.ttf") format("truetype")`)).toBe(`src:url() format("truetype")`);
  expect(scrubCss(`src:url('/media/zq (v2)/name.ttf')`)).toBe("src:url()");
  expect(scrubCss("--font: var(--x, 'Zq Face', serif)")).toBe("--font: var(--x, 'Zq Face', serif)"); // not a font-family
  expect(scrubCss("font-family: var(--x, 'Zq Face', serif)")).not.toContain("Zq");
  expect(maskAttribute("_cssText", face, null, origin)).toBe(out);
});

it("scrubs CSS in replay data that never passed the attribute hook (style text, CSSOM rules, declarations)", () => {
  const event = {
    event: "$snapshot",
    properties: {
      $current_url: origin + "/canvas/cv_1",
      $snapshot_data: [
        { type: 2, data: { node: { childNodes: [{ type: 3, textContent: '@font-face{font-family:"stash-font-zqitem";src:url(/media/zq.woff2)}' }] } } },
        { type: 3, data: { source: 8, adds: [{ rule: '.a{font-family:"Zq Face",serif}', index: 0 }] } },
        { type: 3, data: { source: 13, set: { property: "font-family", value: '"Zq Face", sans-serif' } } },
      ],
    },
  };
  const out = JSON.stringify(sanitizeEvent(event, "/canvas/cv_1", origin, scrub));
  expect(out).not.toMatch(/zq|Zq|media/);
  expect(out).toContain("sans-serif");
});

const pageview = (url: string) => ({
  event: "$pageview",
  properties: {
    $current_url: url, $host: "stash.example.test:5731", $pathname: new URL(url).pathname, title: "Search: zqsecret",
    $referrer: "https://news.example.test/thread?id=9", $referring_domain: "news.example.test", $prev_pageview_pathname: "/b/b_old",
    $session_entry_url: url, $session_entry_referrer: "https://news.example.test/", utm_source: "mail", gclid: "abc",
    $initial_current_url: url, $search_engine: "google", $session_id: "s", token: "phc_x",
  } as Record<string, unknown>,
  $set: { $current_url: url }, $set_once: { $initial_referrer: "https://news.example.test/" },
});

it("sends route templates only: no path ids, query, hash, referrer, attribution, title or host", () => {
  const out = sanitizeEvent(pageview(origin + "/b/b_secret?q=zqsecret&board=b1#frag"), "/b/b_secret", origin, scrub)!;
  expect(out.properties).toEqual({
    $current_url: PLACEHOLDER_ORIGIN + "/b/[boardId]", $host: PLACEHOLDER_HOST, $pathname: "/b/[boardId]",
    $prev_pageview_pathname: "/b/[boardId]", $session_id: "s", token: "phc_x",
  });
  expect(out).not.toHaveProperty("$set");
  expect(out).not.toHaveProperty("$set_once");
  expect(JSON.stringify(out)).not.toMatch(/b_secret|b_old|zqsecret|frag|news\.example|stash\.example/);
});

it("does not name a blocked, unlisted or foreign previous page", () => {
  const back = (prev: string) => sanitizeEvent({ event: "$pageview", properties: { $current_url: origin + "/w/team1/b/b_9", $prev_pageview_pathname: prev, $prev_pageview_url: origin + prev } }, "/w/team1/b/b_9", origin, scrub)!.properties!;
  for (const prev of ["/connect-extension", "/w/team1/connect-agents", "/api/secret", "/unlisted"]) {
    expect(back(prev), prev).not.toHaveProperty("$prev_pageview_pathname");
    expect(back(prev), prev).not.toHaveProperty("$prev_pageview_url");
  }
  expect(back("/w/team1/canvas/cv_1")).toMatchObject({ $current_url: PLACEHOLDER_ORIGIN + "/w/[workspace]/b/[boardId]", $prev_pageview_pathname: "/w/[workspace]/canvas/[canvasId]" });
  const foreign = sanitizeEvent({ event: "$pageview", properties: { $current_url: "https://elsewhere.example.test/b/1" } }, "/", origin, scrub);
  expect(foreign).toBeNull(); // an event claiming another origin's page is not sent
});

it("drops every event on a credential page, events not on the allowlist, and $exception", () => {
  const code = "QWER-7788";
  expect(sanitizeEvent({ event: "$autocapture", properties: { $current_url: origin + "/connect-extension", note: code } }, "/connect-extension", origin, scrub)).toBeNull();
  expect(sanitizeEvent({ event: "$snapshot", properties: { $snapshot_data: [{ data: code }] } }, "/w/personal/connect-agents", origin, scrub)).toBeNull();
  // A late event whose own URL is a credential page, sent after the user left it.
  expect(sanitizeEvent({ event: "$pageleave", properties: { $current_url: origin + "/connect-extension" } }, "/", origin, scrub)).toBeNull();
  for (const event of ["$exception", "$web_vitals", "$dead_click", "$$heatmap", "$identify", "$opt_in", "survey shown", "custom"])
    expect(sanitizeEvent({ event, properties: {} }, "/", origin, scrub), event).toBeNull();
  expect(sanitizeEvent({ event: "$pageview", properties: {} }, "/unknown-new-page", origin, scrub)).toBeNull();
  expect(sanitizeEvent(null, "/", origin, scrub)).toBeNull();
});

it("reports an exception as its name and route only", () => {
  const secret = "failed to load canvas node zqprivate at /Users/someone/private/file.png";
  const err = new TypeError(secret);
  err.stack = "TypeError: " + secret + "\n    at https://stash.example.test:5731/_next/static/a.js:1:2";
  const props = clientErrorProperties(err, "/canvas/cv_private");
  expect(props).toEqual({ error_name: "TypeError", route: "/canvas/[canvasId]" });
  const named = Object.assign(new Error("x"), { name: "zqprivate name with spaces Error" });
  expect(clientErrorProperties(named, "/").error_name).toBe("Error");
  expect(clientErrorProperties("zqprivate rejection string", "/connect-agents")).toEqual({ error_name: "NonError", route: "/connect-agents" });
  expect(clientErrorProperties(new DOMException("m", "AbortError"), "/x/y")).toEqual({ error_name: "AbortError", route: "/[path]" });
  const out = sanitizeEvent({ event: "client_error", properties: { ...props, $current_url: origin + "/canvas/cv_private" } as Record<string, unknown> }, "/canvas/cv_private", origin, scrub)!;
  expect(JSON.stringify(out)).not.toMatch(/zqprivate|Users|cv_private|stash\.example\.test/);
});

it("scrubs configured hosts and the search query from replay data at any depth", () => {
  const loop = hostScrubber([placeOf("http://127.0.0.1:5720")!, placeOf(origin)!, placeOf("https://sync.example.test")!]);
  const out = JSON.stringify(loop({ meta: "http://127.0.0.1:5720/b", css: `url(${origin}/a.png)`, sync: "sync.example.test", q: "/search?q=zqsecret" }));
  expect(out).not.toMatch(/stash\.example\.test|sync\.example\.test|127\.0\.0\.1:5720|zqsecret/);
  expect(out).toContain(PLACEHOLDER_ORIGIN + "/b");
  expect(placeOf("not a url")).toBeNull();
  expect(redactSearchQuery("https%3A%2F%2Fx%2Fsearch%3Fq%3Dred%26kind%3Dfont")).toBe("https%3A%2F%2Fx%2Fsearch%3Fq%3D*%26kind%3Dfont");
  expect(redactSearchQuery("/faq=1?eq=2")).toBe("/faq=1?eq=2");
});
