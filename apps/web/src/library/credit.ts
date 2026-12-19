const PLACEHOLDER = /^Credit the maker named in (?:sourceUrl|the source)(?=[.;])/;

export function sourceHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.replace(/^www\./, "") || null : null;
  } catch { return null; }
}

export function creditLine(attribution: string, sourceUrl: string | null | undefined): string {
  if (!PLACEHOLDER.test(attribution)) return attribution;
  const host = sourceHost(sourceUrl);
  return attribution.replace(PLACEHOLDER, host ? `Credit the maker on ${host}` : "Credit the maker named at the source");
}
