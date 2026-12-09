/** The item credit line, shared by the item modal and the info panel (slice 2G). */

/** The data's placeholder credit ("Credit the maker named in sourceUrl."), with or without a trailing clause. */
const PLACEHOLDER = /^Credit the maker named in (?:sourceUrl|the source)(?=[.;])/;

/** The host a source URL points at, without `www.`; null for a missing or non-http(s) URL. */
export function sourceHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.hostname.replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

/**
 * The credit line people read (slice 2G; Neon review: the modal showed the literal "named in sourceUrl"). The
 * placeholder becomes "Credit the maker on <host>", and any clause after it (the licence note) stays. Other
 * attribution text is the owner's own words and is left alone.
 */
export function creditLine(attribution: string, sourceUrl: string | null | undefined): string {
  if (!PLACEHOLDER.test(attribution)) return attribution;
  const host = sourceHost(sourceUrl);
  return attribution.replace(PLACEHOLDER, host ? `Credit the maker on ${host}` : "Credit the maker named at the source");
}
