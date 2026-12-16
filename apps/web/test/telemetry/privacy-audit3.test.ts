/**
 * Audit 2026-12-15 (wave 3), telemetry privacy: a fenced code block's info string does not reach replay through
 * react-markdown's class="language-<word>", and a concrete workspace id in the ingest path (google mode's
 * api_host "/w/<id>/ingest") does not reach PostHog through $lib_custom_api_host or the replay config event.
 */
import { expect, it } from "vitest";
import { hostScrubber, maskAttribute, placeOf, sanitizeEvent } from "@/lib/telemetry/privacy";

const origin = "https://stash.example.test:5731";
const scrub = hostScrubber([placeOf(origin)!]);

it("replay keeps a code block's class but not the word from its info string", () => {
  expect(maskAttribute("class", "language-acme-launch", null, origin)).toBe("language-*");
  expect(maskAttribute("class", "prose language-acme_launch x", null, origin)).toBe("prose language-* x");
  expect(maskAttribute("class", "flex items-center", null, origin)).toBe("flex items-center");
});

it("the workspace id in the ingest path becomes /w/[workspace] in event properties and replay events", () => {
  const event = {
    event: "$snapshot",
    properties: {
      $current_url: origin + "/w/acme-client/b/123",
      $lib_custom_api_host: "/w/acme-client/ingest",
      $snapshot_data: [{ type: 5, data: { tag: "$posthog_config", payload: { config: { api_host: "/w/acme-client/ingest" } } } }],
    },
  };
  const out = sanitizeEvent(event, "/w/acme-client/b/123", origin, scrub)!;
  expect(JSON.stringify(out)).not.toContain("acme-client");
  expect(out.properties!.$lib_custom_api_host).toBe("/w/[workspace]/ingest");
});

it("leaves paths that only contain a w segment alone", () => {
  expect(scrub("/_next/static/chunks/w/abc.js")).toBe("/_next/static/chunks/w/abc.js");
  expect(scrub("/ingest")).toBe("/ingest");
});
