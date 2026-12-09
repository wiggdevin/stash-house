# Vendored scroll runtime (scroll-mode sites)

Immutable files. Do not edit them; a new upstream version replaces them and updates `hashes.ts` and the test.

| File | Source | sha256 |
|---|---|---|
| `scrollcraft.js` | nateherkai/scroll-craft v0.3.1, commit `75d81f74e83692add18cd7a8a8e078b8a887a579`, `plugins/nateherk-design/skills/scroll-craft/engine/scrollcraft.js` (byte-identical) | `4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39` |
| `scrollcraft.css` | same commit, `engine/scrollcraft.css` (byte-identical) | `e19eb3aa73b0944626ca56e6e427c76f44753481e04d60f4bac20e8cf1d7758a` |
| `boot.js` | Stash House (scroll spike, 2026-12-07): mounts the runtime with no inline script | `59b9f65a26c77cb58afd45f9b397b2143c6437100992bc5e4c22060f0ffd8619` |

`LICENSE` is the upstream MIT licence (Copyright (c) 2026 Nate Herk); it ships with every scroll-mode export.
The builder copies these files only when `spec.mode === "scroll"` (wave 2); a static site gets none of them.
