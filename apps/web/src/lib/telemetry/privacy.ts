export const VISIBLE_ATTRIBUTE = "data-telemetry-visible";
const VISIBLE_SELECTOR = `[${VISIBLE_ATTRIBUTE}]`;
export const ALLOWED_ROUTES = ["/", "/b/[boardId]", "/boards", "/new", "/search", "/i/[itemId]", "/canvas", "/canvas/[canvasId]", "/makes/site/[makeId]"] as const;
export const BLOCKED_ROUTES = ["/motion", "/motion/[id]", "/design", "/inbox", "/inspiration", "/inspiration/[id]", "/connect-extension", "/connect-assistant", "/connect-agents", "/agent-log"] as const;
const ROUTES: readonly string[] = [...ALLOWED_ROUTES, ...BLOCKED_ROUTES], ALLOWED = new Set<string>(ALLOWED_ROUTES);
const WORKSPACE = /^\/w\/[A-Za-z0-9_-]+(?=\/|$)/, WORKSPACE_TEMPLATE = "/w/[workspace]", UNKNOWN_PATH = "/[path]";
export const PLACEHOLDER_ORIGIN = "https://stash-house.invalid", PLACEHOLDER_HOST = "stash-house.invalid";

export function routeTemplate(pathname: string): string | null {
  const path = pathname.split(/[?#]/)[0]!;
  if (!path.startsWith("/")) return null;
  const workspace = WORKSPACE.test(path), parts = path.replace(WORKSPACE, "").split("/").filter(Boolean);
  for (const route of ROUTES) {
    const pattern = route.split("/").filter(Boolean);
    if (pattern.length === parts.length && pattern.every((p, i) => p.startsWith("[") || p === parts[i])) return workspace ? WORKSPACE_TEMPLATE + (route === "/" ? "" : route) : route;
  }
  return null;
}
export function captureAllowed(pathname: string): boolean {
  const t = routeTemplate(pathname);
  return t !== null && ALLOWED.has(t.slice(t.startsWith(WORKSPACE_TEMPLATE) ? WORKSPACE_TEMPLATE.length : 0) || "/");
}
export function templateUrl(value: string, pageOrigin: string): string {
  let url: URL;
  try { url = new URL(value, pageOrigin); } catch { return "*"; }
  return url.origin !== pageOrigin ? "*" : url.pathname.startsWith("/_next/static/") ? url.pathname : routeTemplate(url.pathname) ?? UNKNOWN_PATH;
}
export const maskText = (text: string, element?: Element | null) => (element?.closest?.(VISIBLE_SELECTOR) ? text : text.replace(/\S/g, "*"));

const words = (s: string) => new Set(s.split(" "));
const TEXT_ATTRS = words("title alt placeholder label content download summary aria-label aria-description aria-valuetext aria-placeholder aria-roledescription aria-keyshortcuts");
const URL_ATTRS = words("href src action formaction poster xlink:href cite data background ping");
const REF_ATTRS = words("id for form list headers popovertarget anchor itemref aria-labelledby aria-describedby aria-controls aria-owns aria-activedescendant aria-errormessage aria-details aria-flowto");
const CSS_ATTRS = words("style _csstext clip-path mask filter marker-start marker-mid marker-end fill stroke");
const KEPT_ATTRS = words(
  "class role type lang dir charset rel as loading decoding crossorigin async defer nomodule fetchpriority sizes media xmlns xmlns:xlink width height hidden disabled tabindex focusable autocomplete muted loop playsinline autoplay controls preload checked selected multiple required readonly open draggable contenteditable spellcheck inputmode enterkeyhint autocapitalize autocorrect min max step rows cols colspan rowspan maxlength minlength scope method target accept inert popover translate " +
  "viewbox preserveaspectratio version d cx cy r rx ry x y x1 x2 y1 y2 dx dy points transform fill-rule fill-opacity clip-rule stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset stroke-miterlimit stroke-opacity opacity offset stop-color stop-opacity gradientunits gradienttransform patternunits text-anchor dominant-baseline vector-effect color-interpolation-filters stddeviation in in2 result operator values " +
  "aria-hidden aria-expanded aria-pressed aria-current aria-haspopup aria-live aria-selected aria-checked aria-modal aria-busy aria-disabled aria-invalid aria-required aria-readonly aria-multiline aria-multiselectable aria-orientation aria-sort aria-atomic aria-relevant aria-autocomplete aria-level aria-posinset aria-setsize aria-valuemin aria-valuemax aria-valuenow aria-colcount aria-colindex aria-rowcount aria-rowindex aria-colspan aria-rowspan",
);
const RRWEB_STATE = /^rr_(?:width|height|scroll(?:Left|Top)|media(?:State|CurrentTime|PlaybackRate|Muted|Loop|Volume)|open)$/;
const TOKEN = /^x-[rf]\d+$/, tokens = new Map<string, string>();
let tokenCount = 0;
function opaque(value: string, kind: "r" | "f"): string {
  if (TOKEN.test(value)) return value;
  const key = kind + value;
  let token = tokens.get(key);
  if (!token) { if (tokens.size >= 10_000) tokens.clear(); tokens.set(key, (token = `x-${kind}${++tokenCount}`)); }
  return token;
}

const KEPT_FAMILIES = words("serif sans-serif monospace cursive fantasy system-ui ui-serif ui-sans-serif ui-monospace ui-rounded emoji math fangsong inherit initial unset revert revert-layer");
KEPT_FAMILIES.add("inter variable");
const scrubFamily = (name: string) => {
  const bare = name.trim().replace(/^(["'])(.*)\1$/, "$2");
  return !bare || KEPT_FAMILIES.has(bare.toLowerCase()) || bare.startsWith("__") || TOKEN.test(bare) ? name : `"${opaque(bare, "f")}"`;
};
const scrubFamilies = (value: string) =>
  /var\(/i.test(value)
    ? value.replace(/"[^"]*"|'[^']*'/g, scrubFamily)
    : value.replace(/[^,!]+|![^,]*/g, (p) => { if (p.startsWith("!")) return p; const o = scrubFamily(p); return o === p ? p : p.match(/^\s*/)![0] + o; });

export const scrubCss = (css: string): string =>
  !/url\(|font|stash-font-/i.test(css) ? css : css
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi, (whole, dq?: string, sq?: string, bare?: string) => {
      const url = dq ?? sq ?? bare ?? "";
      return url.includes("/_next/static/") ? whole : url.startsWith("#") ? `url(#${opaque(url.slice(1), "r")})` : "url()";
    })
    .replace(/stash-font-[A-Za-z0-9_-]+/g, (f) => opaque(f, "f"))
    .replace(/(font-family\s*:\s*)([^;}]*)/gi, (_w, head: string, v: string) => head + scrubFamilies(v));

export function maskAttribute(name: string, value: string, element?: Element | null, pageOrigin = location.origin): string {
  const key = name.toLowerCase();
  if (key === "class") return value.replace(/(^|\s)language-\S+/g, "$1language-*");
  if (KEPT_ATTRS.has(key) || RRWEB_STATE.test(name)) return value;
  if (REF_ATTRS.has(key)) return value.replace(/\S+/g, (id) => opaque(id, "r"));
  if (URL_ATTRS.has(key)) return templateUrl(value, pageOrigin);
  if (CSS_ATTRS.has(key)) return scrubCss(value);
  if (TEXT_ATTRS.has(key) && element?.closest?.(VISIBLE_SELECTOR)) return value;
  return "*".repeat(Math.min(value.length, 8));
}
export const REPLAY_MASKING = { maskTextFn: maskText, maskAttributeFn: maskAttribute, scrubCss } as const;

const isPlainObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
export function scrubSnapshot(value: unknown): unknown {
  if (typeof value === "string") return scrubCss(value);
  if (Array.isArray(value)) return value.map(scrubSnapshot);
  if (!isPlainObj(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = scrubSnapshot(v);
  if (typeof value.property === "string" && /^font(?:-family)?$/i.test(value.property) && typeof out.value === "string") out.value = scrubFamilies(out.value);
  return out;
}

type Place = { origin: string; host: string; hostname: string };
export function placeOf(origin: string): Place | null {
  try { const u = new URL(origin); return { origin: u.origin, host: u.host, hostname: u.hostname }; } catch { return null; }
}
const redactWorkspace = (s: string) => (s.includes("/w/") ? s.replace(/(^|[\s"'(=,]|\.invalid)\/w\/[A-Za-z0-9_-]+(?=[/?#"'\s)]|$)/g, "$1" + WORKSPACE_TEMPLATE) : s);
export const redactSearchQuery = (s: string) =>
  s.includes("q=") || /q%3D/i.test(s) ? s.replace(/([?&]q=)[^&#\s"'<>]*/g, "$1*").replace(/((?:%3F|%26)q%3D)(?:(?!%26|%23)[^&#\s"'<>])*/gi, "$1*") : s;

export function hostScrubber(places: readonly Place[]): (value: unknown) => unknown {
  const pairs: [string, string][] = places.flatMap((p): [string, string][] => [[p.origin, PLACEHOLDER_ORIGIN], [p.host, PLACEHOLDER_HOST], [p.hostname, PLACEHOLDER_HOST]])
    .filter(([from]) => from).sort((a, b) => b[0].length - a[0].length);
  const replace = (s: string) => { let out = s; for (const [f, t] of pairs) if (out.includes(f)) out = out.split(f).join(t); return redactWorkspace(redactSearchQuery(out)); };
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? replace(v) : Array.isArray(v) ? v.map(walk) : isPlainObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [replace(k), walk(x)])) : v;
  return walk;
}

const ALLOWED_EVENTS = new Set(["$pageview", "$pageleave", "$autocapture", "$rageclick", "$snapshot", "client_error"]);
const DROPPED_PROPERTY = /^(?:title|\$el_text|\$external_click_url)$|referr|^\$initial_|^\$session_entry_|utm_|campaign|clid$|^mc_|^\$search_engine/i;
const PAGE_URL_PROPS = new Set(["$current_url", "$prev_pageview_url"]), PATH_PROPS = new Set(["$pathname", "$prev_pageview_pathname"]);
const ERROR_NAME = /^[A-Z][A-Za-z]{0,48}(?:Error|Exception)$/;
const pageAllowed = (v: string, origin: string) => { try { const u = new URL(v, origin); return u.origin === origin && captureAllowed(u.pathname); } catch { return false; } };

type Event = { event?: string; properties?: Record<string, unknown>; $set?: unknown; $set_once?: unknown };
export function sanitizeEvent<E extends Event>(event: E | null, pathname: string, pageOrigin: string, scrub: (v: unknown) => unknown): E | null {
  if (!event || !ALLOWED_EVENTS.has(event.event ?? "") || !captureAllowed(pathname)) return null;
  if (typeof event.properties?.$current_url === "string" && !pageAllowed(event.properties.$current_url, pageOrigin)) return null;
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(event.properties ?? {})) {
    if (DROPPED_PROPERTY.test(k)) continue;
    if (PAGE_URL_PROPS.has(k) || PATH_PROPS.has(k)) {
      if (typeof v !== "string" || !pageAllowed(v, pageOrigin)) continue;
      const t = templateUrl(v, pageOrigin);
      props[k] = PAGE_URL_PROPS.has(k) && t !== "*" ? PLACEHOLDER_ORIGIN + t : t;
    } else props[k] = k === "$host" ? PLACEHOLDER_HOST : k === "$snapshot_data" ? scrubSnapshot(v) : v;
  }
  const out: Event = { ...event, properties: scrub(props) as Record<string, unknown> };
  delete out.$set; delete out.$set_once;
  return out as E;
}
export function clientErrorProperties(error: unknown, pathname: string): { error_name: string; route: string } {
  const name = error !== null && typeof error === "object" && typeof (error as { name?: unknown }).name === "string" ? (error as { name: string }).name : "";
  return { error_name: ERROR_NAME.test(name) ? name : error instanceof Error ? "Error" : "NonError", route: routeTemplate(pathname) ?? UNKNOWN_PATH };
}
