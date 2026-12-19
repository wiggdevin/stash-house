import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { cleanDoc, polish, sourceOf } from "../src/doccleaner";

const p = (...xs: string[]) => `${xs.join("\n\n")}\n`;
const WEBFLOW = p(
  "# Ledgerhouse — Accounting Website Template",
  "Product page: https://www.webestica.com/webflow-templates/accounting-website-template\nLive demo: https://ledgerhouse-wbs.webflow.io/\nTech: Webflow · Price: $59 · Categories: Finance, Consulting, Business",
  "## Product page text (verbatim, in page order)", "Framer Templates", "Webflow Templates", "Bootstrap Templates", "Tailwind Templates", "Contact Us",
  "Ledgerhouse is a website template for independent accountants who want a site that feels friendly, not corporate.",
  "What is Ledgerhouse?", "Ledgerhouse is an accounting website template with an approachable design. It shows your pricing openly.",
  "Built to bring in clients who are ready to book", "Small practices win work by being clear, not by being big.",
  "How to edit Ledgerhouse without code", "Ledgerhouse is built in Webflow, so you make every change in Webflow’s visual editor.",
  "How to launch your accounting website in 3 steps", "Get Ledgerhouse", "and open it in Webflow.",
  "Ledgerhouse features", "Approachable design:", "A warm palette and rounded cards.", "Open pricing layout:", "Publish your rates.",
  "SEO optimized:", "Semantic structure. Google PageSpeed SEO score: 100/100.", "Performance optimized:", "Google PageSpeed performance score: 95/100.",
  "Fully responsive:", "Works on desktop, tablet, and mobile.", "Free design assets:", "Fonts, icons, and visual assets.",
  "What’s included with Ledgerhouse", "12 pages, including Home, About, Services", "Who Ledgerhouse is for", "Accounting firms:", "Accountants and CPA firms",
  "Buy on Webflow", "$59", "Webflow All-Access Pass", "$199/per year All-Access Pass", "More templates",
  "Webestica sells premium website templates for Framer, Webflow, Bootstrap 5, and Figma.", "Contact Us",
);
const BOOTSTRAP = p(
  "# Mizzle — Mizzle – Bootstrap Technology, SaaS and Startup Template", "Tech: Bootstrap, SASS, Gulp · Price: $49 · Categories: Technology",
  "## Product page text (verbatim, in page order)", "Framer Templates", "Contact Us", "Back to all Templates", "Mizzle – Bootstrap Technology Template",
  "Reviewed by the Bootstrap team", "6 months technical support", "Live Preview", "Overview",
  "Meet Mizzle, a clean theme for SaaS and startups. Pre-designed pages and a stylish design. Built on Bootstrap 5.",
  "Developer friendly", "Automated workflow with Gulp.", "Feature list", "Crafted with the latest Bootstrap 5",
  "Dark mode with a live toggle switch", "Multiple home page demos", "100% money-back guarantee", "Support", "Support portal URL: https://support.webestica.com/",
);
const FRAMER = p(
  "# Saucy Rig — Food Truck & Catering Website Template", "Tech: Framer · Price: FREE",
  "## Product page text (verbatim, in page order)", "Framer Templates", "Contact Us", "What is Saucy Rig?",
  "Saucy Rig is a bold, conversion-focused website template for food trucks, built in Framer. It includes a weekly truck schedule. You can edit and publish it without writing any code.",
  "Saucy Rig features", "Weekly truck schedule and a catering page with a quote form", "Playful street-food look with sticker badges and a grain texture",
  "Page-load and scroll-in animations", "Easy to customize with color styles", "SEO-ready structure, scoring 100/100 on Google PageSpeed SEO",
  "What's included with Saucy Rig", "10 professionally designed pages",
);
const WIZIXO = p(
  "# Wizixo — Wizixo – Bootstrap Corporate and Business Template", "## Product page text (verbatim, in page order)", "Overview",
  "Wizixo – A premium, responsive, fresh & clean bootstrap theme. If you have been looking for a truly multipurpose BootStrap 5 theme, then your search should end here! It comes with multiple pages for Business, Corporate or Blog.",
  "Features", "A versatile and modern theme, perfect for your brand new website", "Beautifully handcrafted and built with attention to detail for your needs",
  "Smartly responsive – Your visitors see the same design on every screen.", "Touch swipe supported carousel",
  "Professional and on-time support via the online ticket support system", "Lifetime free updates", "Support",
);
const PROMPT = '````text\nBuild a landing page for "COGNITRA". Use `framer-motion`.\n\n---\n\n## FONT\n\n```\n@import url(x);\n```\n\n\n\nGet it for FREE   \n````';
const MOTION = p(
  "# Neo Museum", "MotionSites design study for Neo Museum in the Website category. The supplied design uses a dark palette, video integration.",
  "Category: Website", "[MotionSites detail](https://motionsites.ai/?prompt=neo-museum)",
  "## Typefaces", "- Inter (https://fonts.googleapis.com/css2?family=Inter:wght@300;400&display=swap)\n- JetBrains Mono (https://fonts.googleapis.com/css2?family=Inter:wght@300;400&display=swap)",
  "## Links", "- [MotionSites detail](https://motionsites.ai/?prompt=neo-museum)\n- [Typeface stylesheet](https://fonts.googleapis.com/css2?family=Inter)",
  "## Prompt", PROMPT, "## Shipped asset bundle", "- 01.png (assets/bundle-01-01.png)",
  "## MotionSites detail links", "- [Open this design in Claude](https://claude.ai/new?q=Use%20MotionSites)\n- [Build with Manus](https://manus.im/?utm_source=motionsites)",
  "## Palette", "Sampled from cover image", "- Cover colour 1 `#2367d8`",
);

describe("doccleaner", () => {
  it("reads the source folder from the packet path", () => {
    assert.equal(sourceOf("packets/webestica/accounting-website-template"), "webestica");
    assert.equal(sourceOf("packets/refero-styles/a24"), "refero-styles");
    assert.equal(sourceOf(null), null);
  });

  it("cleans Webflow, Bootstrap, Framer and Wizixo webestica pages", () => {
    const wf = cleanDoc(WEBFLOW, "webestica");
    assert.match(wf, /^# Ledgerhouse — Accounting Website Template/);
    assert.match(wf, /## About[\s\S]*feels friendly, not corporate[\s\S]*approachable design\. It shows your pricing openly/);
    assert.match(wf, /- \*\*Approachable design:\*\* A warm palette[\s\S]*- \*\*Open pricing layout:\*\*/);
    for (const bad of [/Built to bring in clients|Small practices/, /framer/i, /webflow/i, /bootstrap/i, /tailwind/i, /contact us/i, /get ledgerhouse/i, /all-access/i, /more templates/i, /pagespeed/i, /\$\d/, /SEO/, /responsive/i, /free design assets/i, /Product page:/, /Live demo:/, /Tech:/])
      assert.doesNotMatch(wf, bad);

    const bs = cleanDoc(BOOTSTRAP, "webestica");
    assert.match(bs, /^# Mizzle — Technology, SaaS and Startup Template/);
    assert.match(bs, /Meet Mizzle, a clean theme for SaaS and startups\. Pre-designed pages and a stylish design\./);
    assert.match(bs, /- Dark mode with a live toggle switch[\s\S]*- Multiple home page demos/);
    assert.doesNotMatch(bs, /Bootstrap 5|Built on|money-back|Crafted with|support|Gulp|Developer friendly/i);

    const fr = cleanDoc(FRAMER, "webestica");
    assert.match(fr, /^## About\n\nSaucy Rig is a bold, conversion-focused website template for food trucks\. It includes a weekly truck schedule\.$/m);
    assert.match(fr, /- Weekly truck schedule and a catering page with a quote form/);
    assert.match(fr, /- Playful street-food look with sticker badges and a grain texture/);
    assert.match(fr, /- Page-load and scroll-in animations/);
    assert.doesNotMatch(fr, /What is Saucy Rig|Framer|without writing|customize|SEO|PageSpeed|included/i);
    assert.match(cleanDoc(FRAMER.replace("built in Framer. It includes a weekly truck schedule.", "building a personal brand around their own name, built in Framer. It includes credentials."), "webestica"), /building a personal brand around their own name\. It includes credentials\./);

    const wz = cleanDoc(WIZIXO, "webestica");
    assert.match(wz, /^Wizixo – A responsive, fresh & clean theme\. It comes with multiple pages for Business, Corporate or Blog\.$/m);
    assert.match(wz, /- Smartly responsive – Your visitors see the same design on every screen\./);
    assert.match(wz, /- Touch swipe supported carousel/);
    assert.doesNotMatch(wz, /search should end|versatile|handcrafted|attention to detail|ticket|Lifetime|premium|bootstrap/i);
  });

  it("cleans motionsites while keeping the prompt verbatim", () => {
    const out = cleanDoc(MOTION, "motionsites");
    assert.ok(out.includes(`## Prompt\n\n${PROMPT}\n`));
    assert.match(out, /Website design with a dark palette, video integration\./);
    assert.match(out, /- Inter\n- JetBrains Mono/);
    assert.match(out, /## Palette/);
    assert.doesNotMatch(out, /googleapis|motionsites\.ai|## Links|Shipped asset|Manus|claude\.ai|MotionSites design study/);
  });

  it("cleans rebrand, fonts, cta-gallery, logosystem, refero-styles, chrome-only fallbacks and fences", () => {
    const reb = cleanDoc("# Audion\n\n## Overview\n\n[Observation] A science plate that sells ads. [Source] Founded in Paris.\n\n## Illustration\n\nNot documented.\n\n## Shots\n\n01. Wordmark\n\n## Links\n\n- Rebrand page: https://x.test\n", "rebrand-shots");
    assert.match(reb, /A science plate that sells ads\. Founded in Paris\./);
    assert.doesNotMatch(reb, /\[Source\]|\[Observation\]|Illustration|## Shots|## Links/);

    const fnt = cleanDoc('# Alfa Slab One\n\n- Classification: Slab serif\n\n## CSS\n\n```css\nfont-family: "Alfa Slab One";\n```\n\n## Google Fonts description\n\nA heavy slab.\n\n## Licence (OFL.txt)\n\n```\nSIL Open Font License\n```\n', "fonts");
    assert.match(fnt, /font-family: "Alfa Slab One";[\s\S]*A heavy slab\./);
    assert.doesNotMatch(fnt, /Licence|Open Font License/);

    const cta = cleanDoc("# Bloxspring\n\n## Taxonomy\n\n- Category: All types, Button\n- Mode:\n\n## Why it is here\n\nCream space.\n\nGroups: button · judge score 7/10\n", "cta-gallery");
    assert.match(cta, /Category: All types, Button/);
    assert.doesNotMatch(cta, /judge score|Mode:/);

    const logo = cleanDoc("# Andmore\n\n- Format: animated logo\n- Logosystem entry: https://logosystem.co/logo/andmore\n\n## Description (from Logosystem)\n\n(animated entry; Logosystem gives no description text)\n", "logosystem");
    assert.match(logo, /Format: animated logo/);
    assert.doesNotMatch(logo, /Description|logosystem\.co/);

    const ref = "# A24\n\n## Overview\n\nA template page type with a Webflow-like grid. The Newsletter field sits under the footer.\n\n### Newsletter field\n\nGet in touch link in the nav.\n";
    assert.equal(cleanDoc(ref, "refero-styles").trim(), ref.trim());
    assert.equal(cleanDoc("Contact Us\n\nBuy now\n", "cta-gallery"), "Contact Us\n\nBuy now\n");
    assert.equal(cleanDoc("", "webestica"), "");

    const fenced4 = cleanDoc("# T\n\n## Notes\n\nBuy now\n\n````md\nBuy now\n```\nBuy now\n```\nGet it for FREE\n````\n\nafter\nBuy now\n", "refero-styles");
    assert.ok(fenced4.includes("````md\nBuy now\n```\nBuy now\n```\nGet it for FREE\n````"));
    assert.doesNotMatch(fenced4.split("````")[2]!, /Buy now/);

    const markers = cleanDoc("# T\n\n## Overview\n\n[Source] one\n\n```\n[Source] code\n```\n\n[Source] two\n", "rebrand-shots");
    assert.match(markers, /^one$/m);
    assert.match(markers, /^\[Source\] code$/m);
    assert.match(markers, /^two$/m);
  });

  it("polishes duplicate titles, verbatim labels, empty/junk lines, entities, and unclosed fences", () => {
    const out1 = cleanDoc("# Alleima — Intro film\n\n## Palette\n\n- Black: #000000\n\n## Rebrand write-up (verbatim)\n\n# Alleima\n\n## Overview\n\nAlleima is a materials business.\n", "rebrand-bentos");
    assert.equal((out1.match(/^# /gm) ?? []).length, 1);
    assert.doesNotMatch(out1, /verbatim|Rebrand write-up/);
    assert.match(out1, /^## Overview\n\nAlleima is a materials business\.$/m);

    const out2 = polish("# 11x.ai\n\n## Gallery description (verbatim)\n\nHire our workers.\n\n# Other\n\ntext\n");
    assert.match(out2, /^## Gallery description\n\nHire our workers\.$/m);
    assert.match(out2, /^## Other$/m);

    const out3 = polish("# T\n\n## Features\n\n- )\n- Dark mode &amp; light\n\n####\nKey attributes\n\nOriginal catalogue title: snczq24r2t\n\nUse `&amp;` here\n");
    assert.doesNotMatch(out3, /^- \)|^####|catalogue title/m);
    assert.match(out3, /^- Dark mode & light$/m);
    assert.match(out3, /`&amp;`/);

    const fenced = "```css\n.\n- )\n&amp;\n\n\n\n# Title\n```";
    const out4 = polish(`# T\n\n## Notes\n\n${fenced}\n\n## Prompt\n\nRaw &amp; kept\n)\n\n## Code\n\n\`\`\`js\nlet a = 1;\n`);
    assert.ok(out4.includes(fenced));
    assert.match(out4, /^Raw &amp; kept\n\)$/m);
    assert.ok(out4.trimEnd().endsWith("let a = 1;\n```"));
  });
});
