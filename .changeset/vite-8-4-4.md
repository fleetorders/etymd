---
"etymd": patch
---

Dependency-tree refresh: vite moves 8.3.5 → 8.4.4 under vitest, the
in-range fix for the critical advisory against the network-exposed
development server (vite 8.3.0–8.3.6). No direct dependency changes —
vitest stays 4.1.11; the refresh also picks up the in-range fixes for
esbuild (0.27.2, below the advisory window) and semver (7.8.6) in the
same lockfile. Dev tooling only; nothing in the published artifact
changes.
