// Ported from stash-library mock-server/test/doccleaner.test.mjs (feat/excalidraw-canvas) with the cleaner itself;
// the normalizePacket block stays there (packets.mjs is not ported). cleanDoc takes (doc, source) here.
// @ts-nocheck: fixtures and assertions are kept as in the original
// Packet doc cleaning: fixtures are shaped like the real captured docs (webestica product pages,
// MotionSites prompts, rebrand write-ups, font and CTA entries), trimmed.
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { cleanAssetLabel, cleanBuilderLead, cleanDoc, cleanLinks, cleanSummary, cleanTags, polish, sourceOf } from '../src/doccleaner';

const WEBFLOW = `# Ledgerhouse — Accounting Website Template

Product page: https://www.webestica.com/webflow-templates/accounting-website-template
Live demo: https://ledgerhouse-wbs.webflow.io/
Tech: Webflow · Price: $59 · Categories: Finance, Consulting, Business

## Product page text (verbatim, in page order)

Framer Templates

Webflow Templates

Bootstrap Templates

Tailwind Templates

Contact Us

Ledgerhouse is a website template for independent accountants who want a site that feels friendly, not corporate.

What is Ledgerhouse?

Ledgerhouse is an accounting website template with an approachable design. It shows your pricing openly.

Built to bring in clients who are ready to book

Small practices win work by being clear, not by being big.

How to edit Ledgerhouse without code

Ledgerhouse is built in Webflow, so you make every change in Webflow’s visual editor.

How to launch your accounting website in 3 steps

Get Ledgerhouse

and open it in Webflow.

Ledgerhouse features

Approachable design:

A warm palette and rounded cards.

Open pricing layout:

Publish your rates.

SEO optimized:

Semantic structure. Google PageSpeed SEO score: 100/100.

Performance optimized:

Google PageSpeed performance score: 95/100.

Fully responsive:

Works on desktop, tablet, and mobile.

Free design assets:

Fonts, icons, and visual assets.

What’s included with Ledgerhouse

12 pages, including Home, About, Services

Who Ledgerhouse is for

Accounting firms:

Accountants and CPA firms

Buy on Webflow

$59

Webflow All-Access Pass

$199/per year All-Access Pass

More templates

Webestica sells premium website templates for Framer, Webflow, Bootstrap 5, and Figma.

Contact Us
`;

const BOOTSTRAP = `# Mizzle — Mizzle – Bootstrap Technology, SaaS and Startup Template

Tech: Bootstrap, SASS, Gulp · Price: $49 · Categories: Technology

## Product page text (verbatim, in page order)

Framer Templates

Contact Us

Back to all Templates

Mizzle – Bootstrap Technology Template

Reviewed by the Bootstrap team

6 months technical support

Live Preview

Overview

Meet Mizzle, a clean theme for SaaS and startups. Pre-designed pages and a stylish design. Built on Bootstrap 5.

Developer friendly

Automated workflow with Gulp.

Feature list

Crafted with the latest Bootstrap 5

Dark mode with a live toggle switch

Multiple home page demos

100% money-back guarantee

Support

Support portal URL: https://support.webestica.com/
`;

const PROMPT = '````text\nBuild a landing page for "COGNITRA". Use `framer-motion`.\n\n---\n\n## FONT\n\n```\n@import url(x);\n```\n\n\n\nGet it for FREE   \n````';
const MOTION = `# Neo Museum

MotionSites design study for Neo Museum in the Website category. The supplied design uses a dark palette, video integration.

Category: Website

[MotionSites detail](https://motionsites.ai/?prompt=neo-museum)

## Typefaces

- Inter (https://fonts.googleapis.com/css2?family=Inter:wght@300;400&display=swap)
- JetBrains Mono (https://fonts.googleapis.com/css2?family=Inter:wght@300;400&display=swap)

## Links

- [MotionSites detail](https://motionsites.ai/?prompt=neo-museum)
- [Typeface stylesheet](https://fonts.googleapis.com/css2?family=Inter)

## Prompt

${PROMPT}

## Shipped asset bundle

- 01.png (assets/bundle-01-01.png)

## MotionSites detail links

- [Open this design in Claude](https://claude.ai/new?q=Use%20MotionSites)
- [Build with Manus](https://manus.im/?utm_source=motionsites)

## Palette

Sampled from cover image

- Cover colour 1 \`#2367d8\`
`;

describe('sourceOf', () => {
  it('reads the source folder from the packet path', () => {
    assert.equal(sourceOf('packets/webestica/accounting-website-template'), 'webestica');
    assert.equal(sourceOf('packets/refero-styles/a24'), 'refero-styles');
    assert.equal(sourceOf(null), null);
  });
});

describe('cleanDoc webestica', () => {
  it('keeps title, about and the real features of a Webflow page', () => {
    const out = cleanDoc(WEBFLOW, 'webestica');
    assert.match(out, /^# Ledgerhouse — Accounting Website Template/);
    assert.match(out, /## About/);
    assert.match(out, /feels friendly, not corporate/);
    assert.match(out, /approachable design\. It shows your pricing openly/);
    assert.match(out, /- \*\*Approachable design:\*\* A warm palette/);
    assert.match(out, /- \*\*Open pricing layout:\*\*/);
    assert.doesNotMatch(out, /Built to bring in clients|Small practices/);
  });

  it('drops builder, marketing, price, PageSpeed and nav lines', () => {
    const out = cleanDoc(WEBFLOW, 'webestica');
    for (const bad of [/framer/i, /webflow/i, /bootstrap/i, /tailwind/i, /contact us/i, /get ledgerhouse/i, /all-access/i, /more templates/i, /pagespeed/i, /\$\d/, /SEO/, /responsive/i, /free design assets/i, /Product page:/, /Live demo:/, /Tech:/]) {
      assert.doesNotMatch(out, bad);
    }
  });

  it('rebuilds a Bootstrap page from Overview and the feature list', () => {
    const out = cleanDoc(BOOTSTRAP, 'webestica');
    assert.match(out, /^# Mizzle — Technology, SaaS and Startup Template/);
    assert.match(out, /Meet Mizzle, a clean theme for SaaS and startups\. Pre-designed pages and a stylish design\./);
    assert.doesNotMatch(out, /Bootstrap 5|Built on/);
    assert.match(out, /- Dark mode with a live toggle switch/);
    assert.match(out, /- Multiple home page demos/);
    assert.doesNotMatch(out, /money-back|Crafted with|support|Gulp|Developer friendly/i);
  });
});

describe('cleanDoc motionsites', () => {
  it('keeps the prompt byte for byte and drops links, bundle listing and raw stylesheet URLs', () => {
    const out = cleanDoc(MOTION, 'motionsites');
    assert.ok(out.includes(`## Prompt\n\n${PROMPT}\n`), 'prompt block unchanged, including its noise-looking lines and trailing spaces');
    assert.match(out, /Website design with a dark palette, video integration\./);
    assert.match(out, /- Inter\n- JetBrains Mono/);
    assert.match(out, /## Palette/);
    assert.doesNotMatch(out, /googleapis|motionsites\.ai|## Links|Shipped asset|Manus|claude\.ai|MotionSites design study/);
  });
});

describe('cleanDoc other sources', () => {
  it('strips provenance markers and non-content sections from rebrand write-ups', () => {
    const doc = '# Audion\n\n## Overview\n\n[Observation] A science plate that sells ads. [Source] Founded in Paris.\n\n## Illustration\n\nNot documented.\n\n## Shots\n\n01. Wordmark — Wordmark — tags: wordmark\n\n## Links\n\n- Rebrand page: https://x.test\n';
    const out = cleanDoc(doc, 'rebrand-shots');
    assert.match(out, /A science plate that sells ads\. Founded in Paris\./);
    assert.doesNotMatch(out, /\[Source\]|\[Observation\]|Illustration|## Shots|## Links/);
  });

  it('drops the font licence text and keeps the CSS and description', () => {
    const doc = '# Alfa Slab One\n\n- Classification: Slab serif\n\n## CSS\n\n```css\nfont-family: "Alfa Slab One";\n```\n\n## Google Fonts description\n\nA heavy slab.\n\n## Licence (OFL.txt)\n\n```\nThis Font Software is licensed under the SIL Open Font License\n```\n';
    const out = cleanDoc(doc, 'fonts');
    assert.match(out, /font-family: "Alfa Slab One";/);
    assert.match(out, /A heavy slab\./);
    assert.doesNotMatch(out, /Licence|Open Font License/);
  });

  it('drops the CTA judge line and empty taxonomy bullets, and the Logosystem placeholder', () => {
    const cta = '# Bloxspring\n\n## Taxonomy\n\n- Category: All types, Button\n- Mode:\n\n## Why it is here\n\nCream space.\n\nGroups: button · judge score 7/10\n';
    const out = cleanDoc(cta, 'cta-gallery');
    assert.match(out, /Category: All types, Button/);
    assert.doesNotMatch(out, /judge score|Mode:/);
    const logo = '# Andmore\n\n- Format: animated logo\n- Logosystem entry: https://logosystem.co/logo/andmore\n\n## Description (from Logosystem)\n\n(animated entry; Logosystem gives no description text)\n';
    const l = cleanDoc(logo, 'logosystem');
    assert.match(l, /Format: animated logo/);
    assert.doesNotMatch(l, /Description|logosystem\.co/);
  });

  it('leaves design text that only mentions a builder word', () => {
    const doc = '# A24\n\n## Overview\n\nA template page type with a Webflow-like grid. The Newsletter field sits under the footer.\n\n### Newsletter field\n\nGet in touch link in the nav.\n';
    assert.equal(cleanDoc(doc, 'refero-styles').trim(), doc.trim());
  });

  it('never returns an empty doc: a doc made only of chrome falls back to the original', () => {
    const doc = 'Contact Us\n\nBuy now\n';
    assert.equal(cleanDoc(doc, 'cta-gallery'), doc);
    assert.equal(cleanDoc('', 'webestica'), '');
  });
});

describe('cleanLinks, cleanTags, cleanSummary', () => {
  it('drops promo links and keeps source, bundle, stylesheet and video links', () => {
    const links = [
      { label: 'MotionSites detail', url: 'https://motionsites.ai/?prompt=a' },
      { label: 'Shipped asset bundle', url: 'https://drive.google.com/drive/folders/1?usp=sharing' },
      { label: 'Typeface stylesheet', url: 'https://fonts.googleapis.com/css2?family=Inter' },
      { label: 'Original video', url: 'https://cdn.test/a.mp4' },
      { label: 'Open this design in Claude', url: 'https://claude.ai/new?q=x' },
      { label: 'Remix with AI in MotionSites Studio', url: 'https://studio.motionsites.ai/?utm_source=motionsites' },
      { label: 'Build with Google AI Studio', url: 'https://aistudio.google.com/apps?utm_source=motionsites' },
      { label: 'Build with Manus', url: 'https://manus.im/?utm_source=motionsites' },
      { label: 'Buy Now (link only, not opened)', url: 'https://webflow.com/templates/html/x' },
      { label: 'Referenced in design', url: 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js' },
      { label: 'Referenced in design', url: 'https://claude.ai/new?q=x' },
    ];
    assert.deepEqual(cleanLinks(links).map((l) => l.label), ['MotionSites detail', 'Shipped asset bundle', 'Typeface stylesheet', 'Original video', 'Referenced in design']);
    assert.equal(cleanLinks(links).at(-1).url, 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js', 'a dependency stays, a builder launch link goes');
    assert.deepEqual(cleanLinks(undefined), []); // typed port: a missing list reads as empty
  });

  it('normalises tags for display', () => {
    assert.deepEqual(cleanTags(['bold-color', ' Bold color ', 'e-commerce dtc', '', 'web', 'WEB', 'real_estate', 7]), ['Bold color', 'E commerce dtc', 'Web', 'Real estate']);
    assert.deepEqual(cleanTags(undefined), []);
  });

  it('turns the MotionSites boilerplate into a plain summary', () => {
    assert.equal(cleanSummary('motionsites', 'MotionSites design study for Neo Museum in the Website category. The supplied design uses a dark palette, video integration.'), 'Website design with a dark palette, video integration.');
    assert.equal(cleanSummary('refero-styles', 'Warm editorial style.'), 'Warm editorial style.');
  });
});

describe('builder words in summaries and captions', () => {
  it('rewrites a builder lead in a webestica summary', () => {
    assert.equal(cleanSummary('webestica', 'Webflow template for an accounting firm. Light grey canvas.'), 'Site for an accounting firm. Light grey canvas.');
    assert.equal(cleanSummary('webestica', 'Free Framer template for a cabin rental.'), 'Site for a cabin rental.');
    assert.equal(cleanBuilderLead('Bootstrap 5 blog and magazine theme: news grids.'), 'Blog and magazine site: news grids.');
    assert.equal(cleanSummary('refero-styles', 'Webflow template stays here.'), 'Webflow template stays here.');
  });
  it('drops bracketed URLs and seller domains from captions', () => {
    assert.equal(cleanAssetLabel('Pricing page (https://ledgerhouse-wbs.webflow.io/pricing) — full page'), 'Pricing page — full page');
    assert.equal(cleanAssetLabel('Product page image (webestica.com)'), 'Product page image');
    assert.equal(cleanAssetLabel('Home — full page at 1440 wide'), 'Home — full page at 1440 wide');
  });
});

const FRAMER = `# Saucy Rig — Food Truck & Catering Website Template

Tech: Framer · Price: FREE

## Product page text (verbatim, in page order)

Framer Templates

Contact Us

What is Saucy Rig?

Saucy Rig is a bold, conversion-focused website template for food trucks, built in Framer. It includes a weekly truck schedule. You can edit and publish it without writing any code.

Saucy Rig features

Weekly truck schedule and a catering page with a quote form

Playful street-food look with sticker badges and a grain texture

Page-load and scroll-in animations

Easy to customize with color styles

SEO-ready structure, scoring 100/100 on Google PageSpeed SEO

What's included with Saucy Rig

10 professionally designed pages
`;

const WIZIXO = `# Wizixo — Wizixo – Bootstrap Corporate and Business Template

## Product page text (verbatim, in page order)

Overview

Wizixo – A premium, responsive, fresh & clean bootstrap theme. If you have been looking for a truly multipurpose BootStrap 5 theme, then your search should end here! It comes with multiple pages for Business, Corporate or Blog.

Features

A versatile and modern theme, perfect for your brand new website

Beautifully handcrafted and built with attention to detail for your needs

Smartly responsive – Your visitors see the same design on every screen.

Touch swipe supported carousel

Professional and on-time support via the online ticket support system

Lifetime free updates

Support
`;

describe('cleanDoc webestica: what the product is and its real features', () => {
  it('Framer: keeps the answer to "What is X?" without the builder clause, and standalone feature rows', () => {
    const out = cleanDoc(FRAMER, 'webestica');
    assert.match(out, /^## About\n\nSaucy Rig is a bold, conversion-focused website template for food trucks\. It includes a weekly truck schedule\.$/m);
    assert.doesNotMatch(out, /What is Saucy Rig|Framer|without writing/);
    assert.match(out, /- Weekly truck schedule and a catering page with a quote form/);
    assert.match(out, /- Playful street-food look with sticker badges and a grain texture/);
    assert.match(out, /- Page-load and scroll-in animations/);
    assert.doesNotMatch(out, /customize|SEO|PageSpeed|included/i);
  });

  it('keeps a product description whose sentence ends in a builder clause', () => {
    const doc = FRAMER.replace('built in Framer. It includes a weekly truck schedule.', 'building a personal brand around their own name, built in Framer. It includes credentials.');
    assert.match(cleanDoc(doc, 'webestica'), /building a personal brand around their own name\. It includes credentials\./);
  });

  it('Bootstrap: drops slogans and sales sentences, keeps UI features that say "responsive" or "supported"', () => {
    const out = cleanDoc(WIZIXO, 'webestica');
    assert.match(out, /^Wizixo – A responsive, fresh & clean theme\. It comes with multiple pages for Business, Corporate or Blog\.$/m);
    assert.match(out, /- Smartly responsive – Your visitors see the same design on every screen\./);
    assert.match(out, /- Touch swipe supported carousel/);
    assert.doesNotMatch(out, /search should end|versatile|handcrafted|attention to detail|ticket|Lifetime|premium|bootstrap/i);
  });
});

describe('cleanDoc fences', () => {
  it('keeps the lines of a four-backtick block that holds a three-backtick example, byte for byte', () => {
    const doc = '# T\n\n## Notes\n\nBuy now\n\n````md\nBuy now\n```\nBuy now\n```\nGet it for FREE\n````\n\nafter\nBuy now\n';
    const out = cleanDoc(doc, 'refero-styles');
    assert.ok(out.includes('````md\nBuy now\n```\nBuy now\n```\nGet it for FREE\n````'), out);
    assert.doesNotMatch(out.split('````')[2], /Buy now/, 'the line after the block is chrome again');
  });

  it('does not strip provenance markers inside a fence, and strips them outside', () => {
    const doc = '# T\n\n## Overview\n\n[Source] one\n\n```\n[Source] code\n```\n\n[Source] two\n';
    const out = cleanDoc(doc, 'rebrand-shots');
    assert.match(out, /^one$/m);
    assert.match(out, /^\[Source\] code$/m);
    assert.match(out, /^two$/m);
  });
});

// Found by a TypeSafe Jev pass over all 1,451 cleaned docs (2026-11-29).
describe('polish', () => {
  it('drops a nested title that repeats the doc title, the empty wrapper heading and the "(verbatim)" label', () => {
    const doc = '# Alleima — Intro film\n\n## Palette\n\n- Black: #000000\n\n## Rebrand write-up (verbatim)\n\n# Alleima\n\n## Overview\n\nAlleima is a materials business.\n';
    const out = cleanDoc(doc, 'rebrand-bentos');
    assert.equal((out.match(/^# /gm) ?? []).length, 1, out);
    assert.doesNotMatch(out, /verbatim|Rebrand write-up/, out);
    assert.match(out, /^## Overview\n\nAlleima is a materials business\.$/m);
  });

  it('keeps a heading with content, demotes a different nested title, strips "(verbatim)" from CTA headings', () => {
    const out = polish('# 11x.ai\n\n## Gallery description (verbatim)\n\nHire our workers.\n\n# Other\n\ntext\n');
    assert.match(out, /^## Gallery description\n\nHire our workers\.$/m);
    assert.match(out, /^## Other$/m);
  });

  it('drops punctuation-only bullets, empty headings and random catalogue ids; decodes entities outside code', () => {
    const out = polish('# T\n\n## Features\n\n- )\n- Dark mode &amp; light\n\n####\nKey attributes\n\nOriginal catalogue title: snczq24r2t\n\nUse `&amp;` here\n');
    assert.doesNotMatch(out, /^- \)$/m);
    assert.match(out, /^- Dark mode & light$/m);
    assert.doesNotMatch(out, /^####/m);
    assert.doesNotMatch(out, /catalogue title/);
    assert.match(out, /`&amp;`/);
  });

  it('never edits fenced code or protected sections, and closes a fence left open', () => {
    const fenced = '```css\n.\n- )\n&amp;\n\n\n\n# Title\n```';
    const out = polish(`# T\n\n## Notes\n\n${fenced}\n\n## Prompt\n\nRaw &amp; kept\n)\n\n## Code\n\n\`\`\`js\nlet a = 1;\n`);
    assert.ok(out.includes(fenced), out);
    assert.match(out, /^Raw &amp; kept\n\)$/m);
    assert.ok(out.trimEnd().endsWith('let a = 1;\n```'), out);
  });
});
