# SOP: design tokens

Owner: integrator (`apps/web/src/app/globals.css`, `docs/design/DESIGN.md`).

1. Look in `capture/bundle/captured/0fb97bfae83ceea6.css` and `capture/screens/` first. A Savee value wins over an invented one.
2. Add the RGB triplet to `:root`, `.theme-dark` and `.theme-light`, then map it in `@theme inline`.
3. Builders use classes only (`bg-gray-900`, `text-muted-foreground`, `rounded-grid`, `h-nav`, `px-page`). No hex values in components.
4. For a pattern with no Savee precedent (font tester, recipe steps), write it into DESIGN.md "New kinds" before reuse.
5. Check contrast against the real surface (gray-900 cards on the page-dark background), not against white.
