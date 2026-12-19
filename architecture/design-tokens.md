# SOP: design tokens

Owner: integrator (`apps/web/src/app/globals.css`, `architecture/design-tokens.md`).

1. Start with the existing global tokens and component patterns. Keep any local reference captures private.
2. Add the RGB triplet to `:root`, `.theme-dark` and `.theme-light`, then map it in `@theme inline`.
3. Builders use classes only (`bg-gray-900`, `text-muted-foreground`, `rounded-grid`, `h-nav`, `px-page`). No hex values in components.
4. For a pattern with no Savee precedent (font tester, recipe steps), document it here before reuse.
5. Check contrast against the real surface (gray-900 cards on the page-dark background), not against white.
