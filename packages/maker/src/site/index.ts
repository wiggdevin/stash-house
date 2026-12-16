/**
 * Website maker (Maker-D): static HTML plus Tailwind compiled at build time, parse5 edits keyed by data-stash-id,
 * CSP preview with an injected selection script, self-contained export. Rules: docs/CONTRACT.md "Site rules".
 */
export const SITE_MODULE_BUILT = true;

export {
  BoundMediaMissing,
  boundFontsOnDisk,
  buildSite,
  canonicalSiteSpec,
  mediaBindingKey,
  type SiteBindings,
  type SiteBoundFonts,
  linkTargetWarnings,
  popoverProblems,
  POPOVER_OFF,
  maxStashCounter,
  mediaFileName,
  rebuildSiteSection,
  sectionRange,
  scrubVideoRefs,
  specMediaRefs,
  specMediaUses,
  sectionMediaRefs,
  type SiteMediaUse,
  SiteBuildError,
  type ResolvedMedia,
  type SiteBuildInput,
  type SiteBuildOutput,
  type SiteFontSource,
  type SiteSectionRebuildInput,
} from "./build";
export { cssMatchesBase, SITE_NEEDS_REBUILD, SiteWriteError, verifySiteBase, writeSiteChange, type SiteBaseInput, type SiteRevPage, type SiteWriteErrorCode, type SiteWriteInput, type SiteWriteOp, type SiteWriteResult } from "./write";
export { readSiteBase, type SiteReadBody, type SiteReadFilter } from "./read";
export { applySiteEdit, elementText, findByStashId, SiteEditError } from "./edit";
export { cssMediaNames, exportSite, htmlProblems, pageMediaNames, plainFile, revMediaNames, SiteExportError, type SiteExportResult } from "./export";
export { escAttr, escText, pageFile, safeClassTokens, safeHref } from "./html";
export { idAllocator } from "./ids";
export { injectPreviewScript, SELECTION_SCRIPT, SELECTION_SCRIPT_HASH, SITE_PREVIEW_CSP } from "./preview";
export { placeholderHits, newPlaceholderHits } from "./placeholders";
export { duplicateIdWarning, parseStashRef, sanitizeFragment, type MediaRef, type MediaSlot, type SanitizeResult } from "./sanitize";
export { compileSiteCss, cssProblems, defaultTailwindDir, SiteCssError, themeCss, type SiteFontFace, type SiteTheme } from "./tailwind";
export {
  addRuntimeIntegrity,
  copyScrollRuntime,
  isScrollSiteDir,
  readScrollRuntime,
  readStoredScrollRuntime,
  runtimeIntegrity,
  SCROLL_BODY_TAGS,
  SCROLL_FALLBACK_CSS,
  SCROLL_HEAD_TAGS,
  SCROLL_PREVIEW_CSP,
  SCROLL_RUNTIME_FOLDER,
  SCROLL_SCRIPT_SRCS,
  SCROLL_SITE_FILES,
  ScrollRuntimeError,
  scrollRuntimeProblems,
} from "./scroll";
export { SCROLL_RUNTIME_SERVED_HASHES, SCROLL_RUNTIME_STORED_HASHES, SCROLL_RUNTIME_VERSION } from "./runtime/hashes";
/** Scrub-ready video encode (owned by the scroll-site slice; lives with the clip tools that run ffmpeg). */
export { encodeScrubVideo, ScrubEncodeError, scrubEncodeArgs, scrubPosterArgs, SCRUB_MAX_SECONDS, SCRUB_PRESET, type ScrubEncoded } from "../clip/scrub-encode";
export { colourToken, normalizedRgb } from "./colors";
