/**
 * Empty stand-in for @openuidev/devtools (roadmap 2026-12-08 "Settled design" 3). In development @openuidev/react-lang
 * auto-mounts the devtools widget, which loads a CDN script; next.config.ts aliases the package here so nothing mounts
 * and nothing leaves the machine. The auto-mount reads `OpenUIDevtools`, so it renders nothing.
 */
export function OpenUIDevtools(): null {
  return null;
}
export default OpenUIDevtools;
