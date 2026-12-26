# Architecture SOPs

Layer A of A.N.T.: how to do recurring jobs in this repo. When a fix teaches a lesson, write it into the SOP it belongs to.

| SOP | Use when |
|---|---|
| `data-adapter.md` | stash-library-data changes shape, a new packet type appears, or an item fails to build |
| `add-item-kind.md` | adding or changing an item kind or its payload |
| `canvas-ops.md` | changing what the canvas doc stores or how it is written |
| `agent-research.md` | changing the agent research route, its sources, result contract or save evidence |
| `stage.md` | changing the stage scene, its clock, checks, edits or the AR export (`@stash/scene`) |
| `motion-studio.md` | changing the motion spec, its player, measuring, scoring, agent runs or the `/motion` pages, or going back to an older release |
| `design-tokens.md` | choosing UI components, extending theme tokens, migrating screens or updating the UI baseline |
| `cloud-run.md` | building in parallel with Claude cloud sessions, or landing their PRs |
| `verification.md` | before any commit or hand-off |
