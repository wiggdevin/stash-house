/**
 * What telemetry may send (owner: telemetry N7). Privacy by default: pure helpers shared by the client component
 * and the tests.
 *
 * - Replay masks all text and every input (`maskTextSelector: "*"`, `maskAllInputs`). Only text inside an element
 *   marked `data-telemetry-visible` (opt-in UI chrome) stays readable.
 * - Replay attributes: only structural attributes stay as they are; ids and id references become opaque tokens, link
 *   and media URLs become route templates, CSS loses media URLs and library font names, everything else is masked.
 * - Events: only the names in `ALLOWED_EVENTS`, only on an allowed page route, with route templates in place of
 *   concrete paths and no query, hash, referrer, campaign or initial-attribution fields.
 * - Credential and pairing pages (`BLOCKED_ROUTES`) and any page not listed send nothing (fail closed).
 */

/** Opt-in attribute for UI chrome whose text may stay readable in replay. Never put it on user content. */
export const VISIBLE_ATTRIBUTE = "data-telemetry-visible";
const VISIBLE_SELECTOR = `[${VISIBLE_ATTRIBUTE}]`;

/** Page routes (app/**\/page.tsx, without route groups) where telemetry may run. */
export const ALLOWED_ROUTES = [
  "/", "/b/[boardId]", "/boards", "/new", "/search", "/i/[itemId]", "/canvas", "/canvas/[canvasId]", "/makes/site/[makeId]",
] as const;
/** Credential and pairing pages: no replay and no event while one is open. */
export const BLOCKED_ROUTES = ["/connect-extension", "/connect-assistant", "/connect-agents", "/agent-log"] as const;
const ROUTES: readonly string[] = [...ALLOWED_ROUTES, ...BLOCKED_ROUTES];
const ALLOWED = new Set<string>(ALLOWED_ROUTES);
const WORKSPACE = /^\/w\/[A-Za-z0-9_-]+(?=\/|$)/;
const WORKSPACE_TEMPLATE = "/w/[workspace]";

/** The route template of a pathname (`/b/abc` → `/b/[boardId]`, `/w/x/b/abc` → `/w/[workspace]/b/[boardId]`);
 * null when no page route matches. Query and hash are never part of it. */
export function routeTemplate(pathname: string): string | null {
  const path = pathname.split(/[?#]/)[0]!;
  if (!path.startsWith("/")) return null; // "" (no pathname yet) or a relative value: not a page
  const workspace = WORKSPACE.test(path);
  const parts = path.replace(WORKSPACE, "").split("/").filter(Boolean);
  for (const route of ROUTES) {
    const pattern = route.split("/").filter(Boolean);
    if (pattern.length === parts.length && pattern.every((p, i) => p.startsWith("[") || p === parts[i]))
      return workspace ? WORKSPACE_TEMPLATE + (route === "/" ? "" : route) : route;
  }
  return null;
}

/** True only on a listed, non-blocked page route. Unknown routes are refused. */
export function captureAllowed(pathname: string): boolean {
  const template = routeTemplate(pathname);
  return template !== null && ALLOWED.has(template.slice(template.startsWith(WORKSPACE_TEMPLATE) ? WORKSPACE_TEMPLATE.length : 0) || "/");
}

/** Stand-in origin: `.invalid` never resolves (RFC 2606). The real page host never leaves the browser. */
export const PLACEHOLDER_ORIGIN = "https://stash-house.invalid";
export const PLACEHOLDER_HOST = "stash-house.invalid";
const UNKNOWN_PATH = "/[path]";

/** A URL as telemetry may see it: same-origin pages become their route template, build assets keep their path,
 * anything else same-origin becomes `/[path]`; other origins and unparsable values become `*`. No query or hash. */
export function templateUrl(value: string, pageOrigin: string): string {
  let url: URL;
  try {
    url = new URL(value, pageOrigin);
  } catch {
    return "*";
  }
  if (url.origin !== pageOrigin) return "*";
  if (url.pathname.startsWith("/_next/static/")) return url.pathname;
  return routeTemplate(url.pathname) ?? UNKNOWN_PATH;
}

/** Replay `maskTextFn`, called for all text (`maskTextSelector: "*"`): kept only inside opt-in chrome. */
export function maskText(text: string, element?: Element | null): string {
  return element?.closest?.(VISIBLE_SELECTOR) ? text : text.replace(/\S/g, "*");
}

/** Attributes that can carry user text. Masked in replay unless opt-in chrome. */
export const TEXT_ATTRIBUTES = [
  "title", "alt", "placeholder", "label", "content", "download", "summary", "aria-label", "aria-description",
  "aria-valuetext", "aria-placeholder", "aria-roledescription", "aria-keyshortcuts",
] as const;
const textAttribute = new Set<string>(TEXT_ATTRIBUTES);
/** Attributes holding a URL: rewritten to a route template. */
const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction", "poster", "xlink:href", "cite", "data", "background", "ping"]);
/** Attributes whose value names other elements by id (ids can be built from user text, e.g. a prompt variable
 * name): each space-separated id becomes an opaque token, so a label still points at its input in replay. */
const REFERENCE_ATTRIBUTES = new Set([
  "id", "for", "form", "list", "headers", "popovertarget", "anchor", "itemref", "aria-labelledby", "aria-describedby",
  "aria-controls", "aria-owns", "aria-activedescendant", "aria-errormessage", "aria-details", "aria-flowto",
]);
/** Attributes that hold CSS or may hold `url(#id)`: scrubbed by `scrubCss`. `_cssText` is rrweb's inlined stylesheet. */
const CSS_ATTRIBUTES = new Set(["style", "_csstext", "clip-path", "mask", "filter", "marker-start", "marker-mid", "marker-end", "fill", "stroke"]);
/** Structural attributes kept as they are: fixed by the app's code, never built from user data. Compared in lower
 * case (SVG names such as viewBox keep their case in the DOM). Anything not listed anywhere here is masked. */
const KEPT_ATTRIBUTES = new Set([
  "class", "role", "type", "lang", "dir", "charset", "rel", "as", "loading", "decoding", "crossorigin", "async", "defer",
  "nomodule", "fetchpriority", "sizes", "media", "xmlns", "xmlns:xlink", "width", "height", "hidden", "disabled", "tabindex",
  "focusable", "autocomplete", "muted", "loop", "playsinline", "autoplay", "controls", "preload", "checked", "selected",
  "multiple", "required", "readonly", "open", "draggable", "contenteditable", "spellcheck", "inputmode", "enterkeyhint",
  "autocapitalize", "autocorrect", "min", "max", "step", "rows", "cols", "colspan", "rowspan", "maxlength", "minlength",
  "scope", "method", "target", "accept", "inert", "popover", "translate",
  // SVG geometry and paint (icons and canvas shapes)
  "viewbox", "preserveaspectratio", "version", "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "x2", "y1", "y2", "dx", "dy",
  "points", "transform", "fill-rule", "fill-opacity", "clip-rule", "stroke-width", "stroke-linecap", "stroke-linejoin",
  "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "stroke-opacity", "opacity", "offset", "stop-color",
  "stop-opacity", "gradientunits", "gradienttransform", "patternunits", "text-anchor", "dominant-baseline", "vector-effect",
  "color-interpolation-filters", "stddeviation", "in", "in2", "result", "operator", "values",
  // ARIA state: booleans, enums and numbers set by code
  "aria-hidden", "aria-expanded", "aria-pressed", "aria-current", "aria-haspopup", "aria-live", "aria-selected", "aria-checked",
  "aria-modal", "aria-busy", "aria-disabled", "aria-invalid", "aria-required", "aria-readonly", "aria-multiline",
  "aria-multiselectable", "aria-orientation", "aria-sort", "aria-atomic", "aria-relevant", "aria-autocomplete", "aria-level",
  "aria-posinset", "aria-setsize", "aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-colcount", "aria-colindex",
  "aria-rowcount", "aria-rowindex", "aria-colspan", "aria-rowspan",
]);
/** rrweb's own layout and media-state attributes (numbers and enums). `rr_dataURL` is not among them. */
const RRWEB_STATE = /^rr_(?:width|height|scroll(?:Left|Top)|media(?:State|CurrentTime|PlaybackRate|Muted|Loop|Volume)|open)$/;
const mask = (value: string) => "*".repeat(Math.min(value.length, 8));

/** Opaque per-page-load tokens: the same value always maps to the same token, so links between elements survive,
 * but the value itself never leaves the browser. A counter, not a hash: short names cannot be guessed back. */
const TOKEN = /^x-[rf]\d+$/;
const tokens = new Map<string, string>();
let tokenCount = 0;
function opaque(value: string, kind: "r" | "f"): string {
  if (TOKEN.test(value)) return value; // already a token (the snapshot walker runs after maskAttribute)
  const key = kind + value;
  let token = tokens.get(key);
  if (!token) {
    if (tokens.size >= 10_000) tokens.clear(); // bounded; later links may break, nothing leaks
    token = `x-${kind}${++tokenCount}`;
    tokens.set(key, token);
  }
  return token;
}

/** Families that say nothing about the library: CSS generic and global keywords, the app's bundled font, and
 * next/font's generated names. */
const KEPT_FAMILIES = new Set([
  "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-serif", "ui-sans-serif", "ui-monospace",
  "ui-rounded", "emoji", "math", "fangsong", "inherit", "initial", "unset", "revert", "revert-layer", "inter variable",
]);
function scrubFamily(name: string): string {
  const bare = name.trim().replace(/^(["'])(.*)\1$/, "$2");
  return !bare || KEPT_FAMILIES.has(bare.toLowerCase()) || bare.startsWith("__") || TOKEN.test(bare) ? name : `"${opaque(bare, "f")}"`;
}
/** A font-family value: every family name that is not kept becomes an opaque token. With `var()` in it, only
 * quoted names are replaced (the app quotes every library-derived name). */
function scrubFamilies(value: string): string {
  if (/var\(/i.test(value)) return value.replace(/"[^"]*"|'[^']*'/g, (q) => scrubFamily(q));
  return value.replace(/[^,!]+|![^,]*/g, (part) => {
    if (part.startsWith("!")) return part;
    const out = scrubFamily(part);
    return out === part ? part : part.match(/^\s*/)![0] + out;
  });
}

/** Replay CSS scrub (inline styles, inlined stylesheets, `<style>` text, CSSOM rule and declaration events):
 * `url(...)` is emptied unless it is a build asset under `/_next/static/` or an in-page `#id` (made opaque);
 * library font family names (`stash-font-<item id>` and a font's own name) become opaque tokens. */
export function scrubCss(css: string): string {
  if (!/url\(|font|stash-font-/i.test(css)) return css;
  return css
    // Quoted forms first, so a ")" inside a quoted path cannot end the match early.
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi, (whole, dq?: string, sq?: string, bare?: string) => {
      const url = dq ?? sq ?? bare ?? "";
      return url.includes("/_next/static/") ? whole : url.startsWith("#") ? `url(#${opaque(url.slice(1), "r")})` : "url()";
    })
    .replace(/stash-font-[A-Za-z0-9_-]+/g, (family) => opaque(family, "f"))
    .replace(/(font-family\s*:\s*)([^;}]*)/gi, (_w, head: string, value: string) => head + scrubFamilies(value));
}

/** Replay `maskAttributeFn`. Only structural attributes are kept as they are (`KEPT_ATTRIBUTES`); id references
 * become opaque tokens, URLs become route templates, CSS goes through `scrubCss`, text attributes are masked unless
 * the element is opt-in chrome, and everything else (`value`, `name`, `data-*`, `srcset`, unknown names) is masked. */
export function maskAttribute(name: string, value: string, element?: Element | null, pageOrigin = location.origin): string {
  const key = name.toLowerCase();
  // react-markdown names a fenced code block's class after its info string (```acme-launch → language-acme-launch).
  if (key === "class") return value.replace(/(^|\s)language-\S+/g, "$1language-*");
  if (KEPT_ATTRIBUTES.has(key) || RRWEB_STATE.test(name)) return value;
  if (REFERENCE_ATTRIBUTES.has(key)) return value.replace(/\S+/g, (id) => opaque(id, "r"));
  if (URL_ATTRIBUTES.has(key)) return templateUrl(value, pageOrigin);
  if (CSS_ATTRIBUTES.has(key)) return scrubCss(value);
  if (textAttribute.has(key) && element?.closest?.(VISIBLE_SELECTOR)) return value;
  return mask(value);
}

/** The replay masking options, shared by Telemetry.tsx and the tests so both use the same functions. */
export const REPLAY_MASKING = { maskTextFn: maskText, maskAttributeFn: maskAttribute, scrubCss } as const;

/** Replay events can carry CSS outside attributes: `<style>` text nodes (rrweb does not pass them to maskTextFn),
 * CSSOM rule inserts and `{ property, value }` declarations. Every string in `$snapshot_data` goes through
 * `scrubCss`; a declaration of `font-family` has its value scrubbed as a family list. */
export function scrubSnapshot(value: unknown): unknown {
  if (typeof value === "string") return scrubCss(value);
  if (Array.isArray(value)) return value.map(scrubSnapshot);
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const o = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) out[k] = scrubSnapshot(v);
    if (typeof o.property === "string" && /^font(?:-family)?$/i.test(o.property) && typeof out.value === "string")
      out.value = scrubFamilies(out.value as string);
    return out;
  }
  return value;
}

type Place = { origin: string; host: string; hostname: string };

/** The place of an absolute origin such as `https://stash.example.test:5731`; null when it is not a URL. */
export function placeOf(origin: string): Place | null {
  try {
    const u = new URL(origin);
    return { origin: u.origin, host: u.host, hostname: u.hostname };
  } catch {
    return null;
  }
}

/** Replaces each place's origin, host and hostname, redacts a search query (`redactSearchQuery`) and a concrete
 * workspace id (`redactWorkspace`), in every string at any depth. A second line of defence for replay data (inlined
 * CSS URLs, the meta event); the places are the page's own and the configured remote origins, since a loopback page
 * still renders the remote origin. */
export function hostScrubber(places: readonly Place[]): (value: unknown) => unknown {
  // Longest first, so an origin is replaced whole before its host or hostname could split it.
  const pairs: [string, string][] = places
    .flatMap((p): [string, string][] => [[p.origin, PLACEHOLDER_ORIGIN], [p.host, PLACEHOLDER_HOST], [p.hostname, PLACEHOLDER_HOST]])
    .filter(([from]) => from)
    .sort((a, b) => b[0].length - a[0].length);
  const replace = (s: string) => {
    let out = s;
    for (const [from, to] of pairs) if (out.includes(from)) out = out.split(from).join(to);
    return redactWorkspace(redactSearchQuery(out));
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return replace(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[replace(k)] = walk(v);
      return out;
    }
    return value;
  };
  return walk;
}

/** A path that starts with `/w/<id>` (google mode's ingest api_host `/w/<id>/ingest`, which posthog-js copies into
 * `$lib_custom_api_host` and the replay config event) names the workspace: it becomes `/w/[workspace]`. */
export function redactWorkspace(s: string): string {
  return s.includes("/w/") ? s.replace(/(^|[\s"'(=,]|\.invalid)\/w\/[A-Za-z0-9_-]+(?=[/?#"'\s)]|$)/g, "$1" + WORKSPACE_TEMPLATE) : s;
}

/** The library search puts typed text in the URL (`/search?q=<text>`): the value goes, plain or percent-encoded. */
export function redactSearchQuery(s: string): string {
  return s.includes("q=") || /q%3D/i.test(s)
    ? s.replace(/([?&]q=)[^&#\s"'<>]*/g, "$1*").replace(/((?:%3F|%26)q%3D)(?:(?!%26|%23)[^&#\s"'<>])*/gi, "$1*")
    : s;
}

/** The only events sent. `client_error` replaces exception autocapture (see `clientErrorProperties`). */
export const ALLOWED_EVENTS: ReadonlySet<string> = new Set(["$pageview", "$pageleave", "$autocapture", "$rageclick", "$snapshot", "client_error"]);
/** Properties never sent: page title, referrers, campaign and click ids, first-touch and session-entry
 * attribution, link targets and element text. */
const DROPPED_PROPERTY = /^(?:title|\$el_text|\$external_click_url)$|referr|^\$initial_|^\$session_entry_|utm_|campaign|clid$|^mc_|^\$search_engine/i;
/** URL properties: `$current_url` decides whether the event may go; the others only describe it. */
const PAGE_URL_PROPERTIES = new Set(["$current_url", "$prev_pageview_url"]);
const PATH_PROPERTIES = new Set(["$pathname", "$prev_pageview_pathname"]);

/** True when a URL is a same-origin page on an allowed route; false for another origin or an unparsable value. */
function pageAllowed(value: string, pageOrigin: string): boolean {
  try {
    const url = new URL(value, pageOrigin);
    return url.origin === pageOrigin && captureAllowed(url.pathname);
  } catch {
    return false;
  }
}

type Event = { event?: string; properties?: Record<string, unknown>; $set?: unknown; $set_once?: unknown };

/**
 * `before_send`. Returns null (nothing is sent) for an event not in `ALLOWED_EVENTS`, when the page is not an
 * allowed route, or when the event's own `$current_url` is not. Otherwise: drops `$set`/`$set_once` and the
 * attribution properties, turns page URLs and paths into route templates, and scrubs hosts from everything left
 * (replay data included: Telemetry.tsx sets `compress_events: false`).
 */
export function sanitizeEvent<E extends Event>(event: E | null, pathname: string, pageOrigin: string,
  scrub: (value: unknown) => unknown): E | null {
  if (!event || !ALLOWED_EVENTS.has(event.event ?? "") || !captureAllowed(pathname)) return null;
  const current = event.properties?.$current_url;
  if (typeof current === "string" && !pageAllowed(current, pageOrigin)) return null;
  const props: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event.properties ?? {})) {
    if (DROPPED_PROPERTY.test(key)) continue;
    if (PAGE_URL_PROPERTIES.has(key) || PATH_PROPERTIES.has(key)) {
      // A blocked, unlisted or foreign page is not named at all (e.g. the previous page was /connect-extension).
      if (typeof value !== "string" || !pageAllowed(value, pageOrigin)) continue;
      const template = templateUrl(value, pageOrigin);
      props[key] = PAGE_URL_PROPERTIES.has(key) && template !== "*" ? PLACEHOLDER_ORIGIN + template : template;
    } else if (key === "$host") {
      props[key] = PLACEHOLDER_HOST;
    } else if (key === "$snapshot_data") {
      props[key] = scrubSnapshot(value);
    } else {
      props[key] = value;
    }
  }
  const out: Event = { ...event, properties: scrub(props) as Record<string, unknown> };
  delete out.$set;
  delete out.$set_once;
  return out as E;
}

/** Error names worth counting; anything else (code can set a name to any text) is reported as "Error". */
const ERROR_NAME = /^[A-Z][A-Za-z]{0,48}(?:Error|Exception)$/;

/** `client_error` properties: the error's name (pattern-checked) and the route template. No message, no stack. */
export function clientErrorProperties(error: unknown, pathname: string): { error_name: string; route: string } {
  const name = error !== null && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
    ? (error as { name: string }).name : "";
  return {
    error_name: ERROR_NAME.test(name) ? name : error instanceof Error ? "Error" : "NonError",
    route: routeTemplate(pathname) ?? UNKNOWN_PATH,
  };
}
