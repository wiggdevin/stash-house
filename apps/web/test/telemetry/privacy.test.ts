import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  ALLOWED_ROUTES, BLOCKED_ROUTES, captureAllowed, clientErrorProperties, hostScrubber, maskAttribute, maskText, placeOf,
  PLACEHOLDER_HOST, PLACEHOLDER_ORIGIN, redactSearchQuery, routeTemplate, sanitizeEvent, scrubCss, templateUrl, VISIBLE_ATTRIBUTE,
} from "@/lib/telemetry/privacy";

const origin = "https://stash.example.test:5731", scrub = hostScrubber([placeOf(origin)!]);

it("classifies every page route, fails closed, and templates routes/URLs", () => {
  const pages: string[] = [], app = resolve("src/app");
  const walk = (d: string) => { for (const f of readdirSync(d, { withFileTypes: true })) if (f.isDirectory()) walk(join(d, f.name)); else if (f.name === "page.tsx") pages.push(join(d, f.name)); };
  walk(app);
  const routes = pages.map((p) => relative(app, p).split("/").slice(0, -1)).filter((p) => !p.some((s) => s.startsWith("@"))).map((p) => "/" + p.filter((s) => !/^\(.*\)$/.test(s)).join("/"));
  expect(new Set(routes)).toEqual(new Set([...ALLOWED_ROUTES, ...BLOCKED_ROUTES]));
  expect(BLOCKED_ROUTES).toEqual(expect.arrayContaining(["/inbox", "/inspiration", "/inspiration/[id]", "/connect-extension", "/connect-agents", "/agent-log"]));
  for (const p of ["/agent-log", "/w/personal/agent-log", "/connect-extension", "/connect-agents", "/w/personal/connect-extension", "/w/ws_1/connect-agents", "/auth/account", "/some/new/page", "/b", "/b/x/y", "", "b/x"]) expect(captureAllowed(p), p).toBe(false);
  for (const p of ["/", "/b/board-1", "/search", "/w/personal", "/w/personal/canvas/main", "/i/item_9"]) expect(captureAllowed(p), p).toBe(true);
  expect([routeTemplate("/b/my-board-id"), routeTemplate("/w/team1/i/item7?x=1#h"), routeTemplate("/w/team1"), routeTemplate("/api/media/abc")]).toEqual(["/b/[boardId]", "/w/[workspace]/i/[itemId]", "/w/[workspace]", null]);
  expect([templateUrl("/search?q=zqsecret&board=b1#top", origin), templateUrl(origin + "/canvas/cv_42", origin), templateUrl("/api/media/item_9/thumb.png", origin), templateUrl("/_next/static/chunks/a.js", origin), templateUrl("https://elsewhere.example.test/private?id=1", origin)]).toEqual(["/search", "/canvas/[canvasId]", "/[path]", "/_next/static/chunks/a.js", "*"]);
});

it("masks replay text, attributes, structural ids, code classes, and CSS", () => {
  document.body.innerHTML = `<nav ${VISIBLE_ATTRIBUTE}><a>Boards</a><button title="Open boards">x</button></nav><main><p>My private board</p><p data-testid="user-code">QWER-7788</p></main><a id="l" href="/b/b_1"><img alt="photo of me" src="/api/media/m1.png"></a><input value="typed">`;
  const [boards, chrome, priv, code, link, img, input] = ["nav a", "button", "main p", '[data-testid="user-code"]', "#l", "img", "input"].map((s) => document.querySelector(s)!);
  expect([maskText("Boards", boards), maskText("My private board", priv), maskText("QWER-7788", code), maskText("x", null)]).toEqual(["Boards", "** ******* *****", "*********", "*"]);
  expect([maskAttribute("title", "Open boards", chrome, origin), maskAttribute("title", "Board: holiday", link, origin), maskAttribute("data-testid", "x", chrome, origin), maskAttribute("href", "/b/b_1", link, origin), maskAttribute("href", "/search?q=zq#x", link, origin), maskAttribute("src", origin + "/api/media/m1.png", img, origin), maskAttribute("style", "background:url(/api/media/m1.png)", link, origin), maskAttribute("class", "rounded-xl p-5", link, origin)])
    .toEqual(["Open boards", "********", "*", "/b/[boardId]", "/search", "/[path]", "background:url()", "rounded-xl p-5"]);
  for (const [k, v, el, bad] of [["aria-label", "Results for zq", link, "zq"], ["placeholder", "Search zq", input, "zq"], ["alt", "photo of me", img, "photo"], ["data-testid", "board-tile-b_1", link, "b_1"], ["value", "typed", input, "typed"], ["srcset", "/api/media/m1.png 2x", img, "m1"]] as const) expect(maskAttribute(k, v, el, origin)).not.toContain(bad);
  const id = maskAttribute("id", "r1-zqprivvar", input, origin);
  expect([/^x-r\d+$/.test(id), maskAttribute("for", "r1-zqprivvar", input, origin), maskAttribute("name", "zqprivvar", input, origin), maskAttribute("x-made-up", "zqsecret", input, origin), maskAttribute("aria-expanded", "true", input, origin), maskAttribute("viewBox", "0 0 24 24", input, origin), maskAttribute("fill", "currentColor", input, origin)])
    .toEqual([true, id, "********", "********", "true", "0 0 24 24", "currentColor"]);
  expect([/^x-r\d+ x-r\d+$/.test(maskAttribute("aria-labelledby", "r1-zqprivvar other-zq", input, origin)), /^url\(#x-r\d+\)$/.test(maskAttribute("fill", "url(#grad-zq)", input, origin)), maskAttribute("class", "language-acme-launch", null, origin), maskAttribute("class", "prose language-acme_launch x", null, origin), maskAttribute("class", "flex items-center", null, origin)])
    .toEqual([true, true, "language-*", "prose language-* x", "flex items-center"]);

  const face = '@font-face{font-family:"stash-font-it_zqfont";src:url("/w/personal/media/zqdir/f.woff2") format("woff2");}';
  const out = scrubCss(face), inline = scrubCss('font-family: "stash-font-it_zqfont", "Zq Private Face", "Inter Variable", system-ui, sans-serif; font-size: 12px');
  expect([/font-family:"x-f\d+";src:url\(\) format\("woff2"\)/.test(out), /zq|media/.test(out), maskAttribute("_cssText", face, null, origin), /zq|Private/.test(inline), inline.includes('"Inter Variable", system-ui, sans-serif; font-size: 12px')])
    .toEqual([true, false, out, false, true]);
  expect([scrubCss(inline), scrubCss("src:url(/_next/static/media/a.woff2)"), scrubCss(`src:url("/media/zq (v2)/name.ttf") format("truetype")`), scrubCss(`src:url('/media/zq (v2)/name.ttf')`), scrubCss("--font: var(--x, 'Zq Face', serif)"), scrubCss("font-family: var(--x, 'Zq Face', serif)").includes("Zq")])
    .toEqual([inline, "src:url(/_next/static/media/a.woff2)", `src:url() format("truetype")`, "src:url()", "--font: var(--x, 'Zq Face', serif)", false]);
});

it("sanitizes events, snapshots, workspace paths, search queries, and client errors", () => {
  const snapOut = sanitizeEvent({
    event: "$snapshot",
    properties: {
      $current_url: origin + "/w/acme-client/canvas/cv_1", $lib_custom_api_host: "/w/acme-client/ingest",
      $snapshot_data: [
        { type: 2, data: { node: { childNodes: [{ type: 3, textContent: '@font-face{font-family:"stash-font-zqitem";src:url(/media/zq.woff2)}' }] } } },
        { type: 3, data: { source: 8, adds: [{ rule: '.a{font-family:"Zq Face",serif}', index: 0 }] } },
        { type: 3, data: { source: 13, set: { property: "font-family", value: '"Zq Face", sans-serif' } } },
        { type: 5, data: { tag: "$posthog_config", payload: { config: { api_host: "/w/acme-client/ingest" } } } },
      ],
    },
  }, "/w/acme-client/canvas/cv_1", origin, scrub)!;
  expect([snapOut.properties!.$lib_custom_api_host, /zq|Zq|media|acme-client/.test(JSON.stringify(snapOut)), JSON.stringify(snapOut).includes("sans-serif"), scrub("/_next/static/chunks/w/abc.js"), scrub("/ingest")]).toEqual(["/w/[workspace]/ingest", false, true, "/_next/static/chunks/w/abc.js", "/ingest"]);

  const url = origin + "/b/b_secret?q=zqsecret&board=b1#frag";
  const pv = sanitizeEvent({
    event: "$pageview",
    properties: { $current_url: url, $host: "stash.example.test:5731", $pathname: new URL(url).pathname, title: "Search: zqsecret", $referrer: "https://news.example.test/thread?id=9", $referring_domain: "news.example.test", $prev_pageview_pathname: "/b/b_old", $session_entry_url: url, $session_entry_referrer: "https://news.example.test/", utm_source: "mail", gclid: "abc", $initial_current_url: url, $search_engine: "google", $session_id: "s", token: "phc_x" },
    $set: { $current_url: url }, $set_once: { $initial_referrer: "https://news.example.test/" },
  }, "/b/b_secret", origin, scrub)!;
  expect([pv.properties, "$set" in pv, "$set_once" in pv, /b_secret|b_old|zqsecret|frag|news\.example|stash\.example/.test(JSON.stringify(pv))])
    .toEqual([{ $current_url: PLACEHOLDER_ORIGIN + "/b/[boardId]", $host: PLACEHOLDER_HOST, $pathname: "/b/[boardId]", $prev_pageview_pathname: "/b/[boardId]", $session_id: "s", token: "phc_x" }, false, false, false]);

  const back = (prev: string) => sanitizeEvent({ event: "$pageview", properties: { $current_url: origin + "/w/team1/b/b_9", $prev_pageview_pathname: prev, $prev_pageview_url: origin + prev } }, "/w/team1/b/b_9", origin, scrub)!.properties!;
  for (const prev of ["/connect-extension", "/w/team1/connect-agents", "/api/secret", "/unlisted"]) expect([back(prev).$prev_pageview_pathname, back(prev).$prev_pageview_url]).toEqual([undefined, undefined]);
  expect(back("/w/team1/canvas/cv_1")).toMatchObject({ $current_url: PLACEHOLDER_ORIGIN + "/w/[workspace]/b/[boardId]", $prev_pageview_pathname: "/w/[workspace]/canvas/[canvasId]" });
  for (const [e, p] of [[{ event: "$pageview", properties: { $current_url: "https://elsewhere.example.test/b/1" } }, "/"], [{ event: "$autocapture", properties: { $current_url: origin + "/connect-extension" } }, "/connect-extension"], [{ event: "$snapshot", properties: {} }, "/w/personal/connect-agents"], [{ event: "$pageleave", properties: { $current_url: origin + "/connect-extension" } }, "/"], [{ event: "$pageview", properties: {} }, "/unknown-new-page"], [null, "/"]] as const) expect(sanitizeEvent(e as never, p, origin, scrub)).toBeNull();
  for (const event of ["$exception", "$web_vitals", "$dead_click", "$$heatmap", "$identify", "$opt_in", "survey shown", "custom"]) expect(sanitizeEvent({ event, properties: {} }, "/", origin, scrub)).toBeNull();

  const errProps = clientErrorProperties(Object.assign(new TypeError("failed at zqprivate"), { stack: "TypeError: zqprivate" }), "/canvas/cv_private");
  expect([errProps, clientErrorProperties(Object.assign(new Error("x"), { name: "bad name Error" }), "/").error_name, clientErrorProperties("zqprivate", "/connect-agents"), clientErrorProperties(new DOMException("m", "AbortError"), "/x/y")])
    .toEqual([{ error_name: "TypeError", route: "/canvas/[canvasId]" }, "Error", { error_name: "NonError", route: "/connect-agents" }, { error_name: "AbortError", route: "/[path]" }]);
  expect(JSON.stringify(sanitizeEvent({ event: "client_error", properties: { ...errProps, $current_url: origin + "/canvas/cv_private" } }, "/canvas/cv_private", origin, scrub))).not.toMatch(/zqprivate|cv_private|stash\.example\.test/);

  const loop = hostScrubber([placeOf("http://127.0.0.1:5720")!, placeOf(origin)!, placeOf("https://sync.example.test")!]);
  const scrubbed = JSON.stringify(loop({ meta: "http://127.0.0.1:5720/b", css: `url(${origin}/a.png)`, sync: "sync.example.test", q: "/search?q=zqsecret" }));
  expect([/stash\.example\.test|sync\.example\.test|127\.0\.0\.1:5720|zqsecret/.test(scrubbed), scrubbed.includes(PLACEHOLDER_ORIGIN + "/b"), placeOf("not a url"), redactSearchQuery("https%3A%2F%2Fx%2Fsearch%3Fq%3Dred%26kind%3Dfont"), redactSearchQuery("/faq=1?eq=2")])
    .toEqual([false, true, null, "https%3A%2F%2Fx%2Fsearch%3Fq%3D*%26kind%3Dfont", "/faq=1?eq=2"]);
});
