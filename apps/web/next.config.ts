import type { NextConfig } from "next";
import { readAuthConfig } from "./src/lib/auth/config";

readAuthConfig();

/** Bytes of a request body Next passes through the proxy (see `experimental` below). */
export const PROXY_BODY_MAX = 201 * 1024 * 1024;

const config: NextConfig = {
  // Parallel builders share one checkout: each runs with its own build folder (for example `.tmp/next-1a`).
  distDir: process.env.STASH_NEXT_DIST ?? ".next",
  transpilePackages: ["@stash/schema", "@stash/data", "@stash/doc", "@stash/maker", "@stash/agent"],
  // Maker export drives headless Chromium on the server; keep playwright-core out of the bundle.
  serverExternalPackages: ["playwright-core"],
  // Media is served by /media/* route handlers from the data home.
  images: { unoptimized: true },
  poweredByHeader: false,
  // Keep the actual loopback URL in Google-mode rewrites. NextURL normalizes 127.0.0.1
  // to localhost, which otherwise turns an internal rewrite into a second HTTP request.
  skipProxyUrlNormalize: readAuthConfig().mode === "google",
  // Callback codes and invitation capabilities are query parameters, and a signed media address opens its file; never
  // include either in dev access logs.
  logging: { incomingRequests: { ignore: [/^\/(?:api\/)?auth(?:\/|$)/, /^(?:\/w\/[^/]+)?\/media\/motion\//] } },
  // The dev indicator covered the bottom-left of every page and the canvas tray (QA 2026-12-06 gap 13).
  devIndicators: false,
  // Next dev blocks its dev resources (HMR socket, chunks) for hosts other than localhost, so a page opened at
  // 127.0.0.1 rendered but never hydrated (QA 2026-12-07). The contract's QA commands use 127.0.0.1.
  allowedDevOrigins: ["127.0.0.1"],
  // OpenUI dev tools off (roadmap 2026-12-08 "Settled design" 3): react-lang auto-mounts them in development and they
  // load a CDN script. Turbopack (dev and build) resolves the package to an empty module. No `webpack` key: Next 16
  // fails a Turbopack build that finds one.
  turbopack: { resolveAlias: { "@openuidev/devtools": "./stubs/openui-devtools.ts" } },
  // proxy.ts runs on every route, and Next keeps only the first `proxyClientMaxBodySize` bytes of a body it hands on
  // (default 10 MB), so a 12 MB image reached /api/ext/saves cut and failed as "bad input" (real-Chrome D2). 201 MB is
  // above every route's own cap (uploads and ext saves: UPLOAD_MAX_BYTES 200 MB + 64 KB form room), so each route sees
  // the whole body up to its cap, and a longer body still arrives longer than the cap and gets that route's 413.
  experimental: { proxyClientMaxBodySize: PROXY_BODY_MAX, authInterrupts: true },
};

export default config;
