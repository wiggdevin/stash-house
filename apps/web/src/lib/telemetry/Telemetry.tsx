"use client";
import { isLoopbackHost } from "@stash/schema";
import { usePathname } from "next/navigation";
import type { PostHog } from "posthog-js";
import { useEffect } from "react";
import { captureAllowed, clientErrorProperties, hostScrubber, placeOf, PLACEHOLDER_ORIGIN, REPLAY_MASKING, sanitizeEvent, templateUrl } from "./privacy";

const sdk: { ph?: PostHog; loading: boolean; pausedByUs: boolean } = { loading: false, pausedByUs: false };
const reconcile = (ph: PostHog, allowed: boolean) => {
  if (!allowed) { if (!sdk.pausedByUs || ph.sessionRecordingStarted()) { sdk.pausedByUs = true; ph.stopSessionRecording(); } }
  else if (sdk.pausedByUs) { sdk.pausedByUs = false; ph.startSessionRecording(); }
};

export function Telemetry({ token, apiHost, privateOrigins }: { token: string; apiHost: string; privateOrigins: readonly string[] }) {
  const allowed = captureAllowed(usePathname() ?? "");
  useEffect(() => {
    if (sdk.ph) return reconcile(sdk.ph, allowed);
    if (!allowed || sdk.loading) return;
    sdk.loading = true;
    import("posthog-js/full/no-external").then(({ default: posthog }) => {
      sdk.loading = false;
      const now = captureAllowed(location.pathname);
      if (!posthog.__loaded) {
        if (!now) return;
        const access = isLoopbackHost(location.hostname) ? "loopback" : "remote";
        const scrub = hostScrubber([location, ...privateOrigins.flatMap((o) => placeOf(o) ?? [])]);
        posthog.init(token, {
          api_host: apiHost, rewriteRequestPath: (u) => { u.pathname = u.pathname.replace(/\/+$/, ""); return u; },
          persistence: "localStorage", person_profiles: "identified_only", capture_pageview: "history_change",
          save_referrer: false, save_campaign_params: false, disable_capture_url_hashes: true,
          autocapture: { capture_copied_text: false, capture_value_css_selector_allowlist: [] },
          mask_all_text: true, mask_all_element_attributes: true, mask_personal_data_properties: true, rageclick: true,
          capture_dead_clicks: false, capture_exceptions: false, capture_heatmaps: false, capture_performance: false,
          enable_recording_console_log: false, disable_surveys: true, disable_product_tours: true, disable_web_experiments: true,
          disable_conversations: true, disable_external_dependency_loading: true, advanced_disable_feature_flags: true,
          session_recording: {
            maskAllInputs: true, maskTextSelector: "*", maskTextFn: REPLAY_MASKING.maskTextFn,
            maskAttributeFn: (n, v, el) => REPLAY_MASKING.maskAttributeFn(n, v, el), blockSelector: 'input[type="file"]',
            maskCapturedNetworkRequestFn: (r) => { const t = templateUrl(r.name, location.origin); return { ...r, name: PLACEHOLDER_ORIGIN + (t === "*" ? "/[path]" : t) }; },
            captureCanvas: { recordCanvas: false }, compress_events: false, recordCrossOriginIframes: false, recordHeaders: false, recordBody: false,
          },
          before_send: (e) => sanitizeEvent(e, location.pathname, location.origin, scrub),
          loaded: (ph) => {
            ph.register({ stash_access: access });
            const report = (e: unknown) => ph.capture("client_error", clientErrorProperties(e, location.pathname));
            addEventListener("error", (e) => report(e.error));
            addEventListener("unhandledrejection", (e) => report(e.reason));
          },
        });
      }
      sdk.ph = posthog;
      reconcile(posthog, now);
    }).catch(() => { sdk.loading = false; });
  }, [allowed, token, apiHost, privateOrigins]);
  return null;
}
