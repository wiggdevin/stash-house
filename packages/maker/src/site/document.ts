/**
 * The page shell around a site's sections: one stylesheet, no scripts, no remote anything. A scroll-mode page adds the
 * vendored runtime stylesheet before it and the two runtime scripts at the end of the body (scroll.ts), nothing else.
 */
import { escAttr, escText } from "./html";
import { SCROLL_BODY_TAGS, SCROLL_HEAD_TAGS } from "./scroll";

export interface PageShell {
  lang: string;
  siteTitle: string;
  pageTitle: string;
  body: string;
  scroll?: boolean;
  /** The site's shared header and footer, already rendered for this page (absent: the page has only <main>). */
  header?: string;
  footer?: string;
}

export function pageDocument(p: PageShell): string {
  const title = p.pageTitle === p.siteTitle ? p.siteTitle : `${p.pageTitle} | ${p.siteTitle}`;
  return `<!doctype html>
<html lang="${escAttr(p.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Stash House site maker">
<title>${escText(title)}</title>
${p.scroll ? `${SCROLL_HEAD_TAGS}\n` : ""}<link rel="stylesheet" href="styles.css">
</head>
<body>
${p.header ? `${p.header}\n` : ""}<main>
${p.body}
</main>
${p.footer ? `${p.footer}\n` : ""}${p.scroll ? `${SCROLL_BODY_TAGS}\n` : ""}</body>
</html>
`;
}
