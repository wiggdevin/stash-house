# SOP: add or change an item kind

1. Integrator:
   - add the payload schema and union member in `packages/schema/src/kinds.ts`
   - add the `CANVAS_SPEC` entry in `canvas.ts`
   - add a fixture in `fixtures.ts`
   - add a `KIND_RENDERERS` key (fallback) in `apps/web/src/kinds/registry.ts`
   - run `pnpm -r typecheck` (the mapped types flag every gap)
2. B: implement `Card` (from `ItemSummary` only), `Detail` and `Sheet` in `apps/web/src/kinds/<kind>/`, and swap them into the registry.
3. Tests: the fixture parses, the registry covers every kind, and a component test renders Card, Detail and Sheet from the fixture.
4. Record any new UI pattern in `architecture/design-tokens.md` (integrator).
