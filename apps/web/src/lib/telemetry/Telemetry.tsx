"use client";
/**
 * Usage telemetry (owner: telemetry N7). Mounted by the root layout only when STASH_POSTHOG_HOST and STASH_POSTHOG_KEY
 * are both set; posthog-js is imported here on demand, so with telemetry off no PostHog code is fetched. Renders
 * nothing. The browser talks only to the app's own `/ingest` route (lib/telemetry/ingest.ts).
 *
 * Bundle: `posthog-js/full/no-external` inlines session replay and has no script loader, so nothing is fetched from
 * `/static/*` or a CDN. Privacy rules live in ./privacy.ts.
 *
 * Route gate: on a credential page or an unlisted route (`captureAllowed`), PostHog is not started; if it already
 * runs, replay stops and `before_send` drops every event until an allowed page opens again. The gate state lives at
 * module level (`sdk`), so it holds across remounts.
 *
 * Off switch: the layout reads the env per request, so turning telemetry off takes effect on the next full page
 * load. A tab that is already open keeps its loaded SDK until then; its requests get 404 from /ingest.
 */
import { isLoopbackHost } from "@stash/schema";
import { usePathname } from "next/navigation";
import type { PostHog } from "posthog-js";
import { useEffect } from "react";
import { captureAllowed, clientErrorProperties, hostScrubber, placeOf, PLACEHOLDER_ORIGIN, REPLAY_MASKING, sanitizeEvent, templateUrl } from "./privacy";

/** Module state, one per page load like the posthog-js singleton it mirrors. Kept outside the component so a
 * remounted instance (layout change, error boundary) knows what an earlier one did: `pausedByUs` means our route
 * gate stopped replay, and only then does an allowed page start it again. */
const sdk: { ph?: PostHog; loading: boolean; pausedByUs: boolean } = { loading: false, pausedByUs: false };

/** Brings the loaded SDK in line with the current page. A blocked page stops replay (also replay the SDK started
 * on its own, e.g. after remote config arrived); an allowed page restarts only replay our gate stopped.
 * `startSessionRecording()` with no argument keeps the project's replay setting and sampling in force. */
function reconcile(ph: PostHog, allowed: boolean) {
  if (!allowed) {
    if (!sdk.pausedByUs || ph.sessionRecordingStarted()) { sdk.pausedByUs = true; ph.stopSessionRecording(); }
  } else if (sdk.pausedByUs) {
    sdk.pausedByUs = false;
    ph.startSessionRecording();
  }
}

/** `privateOrigins`: configured remote origins, scrubbed like the page origin (the DOM can carry them). */
export function Telemetry({ token, apiHost, privateOrigins }: { token: string; apiHost: string; privateOrigins: readonly string[] }) {
  const allowed = captureAllowed(usePathname() ?? "");
  useEffect(() => {
    if (sdk.ph) return reconcile(sdk.ph, allowed);
    if (!allowed || sdk.loading) return; // a blocked page never fetches the SDK
    sdk.loading = true;
    import("posthog-js/full/no-external").then(({ default: posthog }) => {
      sdk.loading = false;
      const now = captureAllowed(location.pathname); // the page may have changed while loading
      if (!posthog.__loaded) {
        if (!now) return;
        start(posthog, token, apiHost, privateOrigins);
      }
      sdk.ph = posthog;
      reconcile(posthog, now);
    }).catch(() => { sdk.loading = false; }); // telemetry never breaks the app
  }, [allowed, token, apiHost, privateOrigins]);
  return null;
}

function start(posthog: PostHog, token: string, apiHost: string, privateOrigins: readonly string[]) {
  const access = isLoopbackHost(location.hostname) ? "loopback" : "remote";
  const scrub = hostScrubber([location, ...privateOrigins.flatMap((o) => placeOf(o) ?? [])]);
  posthog.init(token, {
    api_host: apiHost,
    // PostHog paths end in "/"; Next would 308 them. The route restores the canonical upstream path.
    rewriteRequestPath: (url) => {
      url.pathname = url.pathname.replace(/\/+$/, "");
      return url;
    },
    persistence: "localStorage", // no PostHog cookie on the app origin
    person_profiles: "identified_only", // anonymous per browser; nothing calls identify
    capture_pageview: "history_change", // app-router navigations are history changes
    save_referrer: false,
    save_campaign_params: false,
    disable_capture_url_hashes: true,
    // Autocapture sends what kind of element was clicked and where, never its text or attributes.
    autocapture: { capture_copied_text: false, capture_value_css_selector_allowlist: [] },
    mask_all_text: true,
    mask_all_element_attributes: true,
    mask_personal_data_properties: true,
    rageclick: true,
    // Explicit offs: a remote project setting cannot turn these on.
    capture_dead_clicks: false,
    capture_exceptions: false, // replaced by the constrained client_error event below
    capture_heatmaps: false,
    capture_performance: false,
    enable_recording_console_log: false,
    disable_surveys: true,
    disable_product_tours: true,
    disable_web_experiments: true,
    disable_conversations: true,
    disable_external_dependency_loading: true,
    // No /flags call: flags are unused, and that request sends person properties without passing before_send.
    // Remote config (replay and autocapture settings) still loads.
    advanced_disable_feature_flags: true,
    session_recording: {
      maskAllInputs: true,
      maskTextSelector: "*", // all text; maskText keeps only opt-in chrome
      maskTextFn: REPLAY_MASKING.maskTextFn,
      // Structural attributes only; ids become opaque tokens and CSS is scrubbed (privacy.ts). Style text and CSSOM
      // events are scrubbed again in before_send (scrubSnapshot), since rrweb does not pass them to these hooks.
      maskAttributeFn: (name, value, element) => REPLAY_MASKING.maskAttributeFn(name, value, element),
      blockSelector: 'input[type="file"]', // maskAllInputs records file names; block the element instead
      // The meta event's page URL goes through this hook: a route template, never a concrete path or query.
      maskCapturedNetworkRequestFn: (request) => {
        const template = templateUrl(request.name, location.origin);
        return { ...request, name: PLACEHOLDER_ORIGIN + (template === "*" ? "/[path]" : template) };
      },
      captureCanvas: { recordCanvas: false }, // the canvas is DOM; never record <canvas> pixels
      compress_events: false, // so before_send sees replay data; the request body is still gzipped
      recordCrossOriginIframes: false,
      recordHeaders: false,
      recordBody: false,
    },
    before_send: (event) => sanitizeEvent(event, location.pathname, location.origin, scrub),
    loaded: (ph) => {
      ph.register({ stash_access: access });
      const report = (error: unknown) => { ph.capture("client_error", clientErrorProperties(error, location.pathname)); };
      addEventListener("error", (e) => report(e.error));
      addEventListener("unhandledrejection", (e) => report(e.reason));
    },
  });
}
