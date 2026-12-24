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

// The panel already links the source and shows the title. Licence links and maker names stay.
export function shortCredit(attribution: string, sourceUrl: string | null | undefined, title: string): string {
  const line = creditLine(attribution, sourceUrl);
  if (!sourceUrl || !line.includes(`(${sourceUrl})`)) return line;
  const short = line.replaceAll(`(${sourceUrl})`, "").replace(/ {2,}/g, " ").replace(/ (?=[,.;]|$)/g, "");
  return short.replace(/\.$/, "") === title.trim().replace(/\.$/, "") ? "" : short;
}
