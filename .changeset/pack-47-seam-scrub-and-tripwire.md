---
"etymd": patch
---

Gate pack 47: the repo-owned seam runs scrubbed on pre-push, and every seam
call gains a tripwire.

- A `.local` seam's guard whose tests build fixture repositories could hand
  git's exported `GIT_*` names to a child git, which ignores its own `--cwd`
  and operates on the real repository instead of the scratch one — with a
  linked worktree's `GIT_DIR` it re-initialised the clone and wrote
  `core.bare=true` into the shared config, leaving every checkout refusing
  every command. The pre-push seam call now runs through the hook's own
  scrub (`run_gate`), which is emitted before the seam for that purpose; a
  push-side guard needs none of those names.
- The commit-time seams (pre-commit, commit-msg) are deliberately NOT
  scrubbed: `git commit --only`/`-o`/`-a` point the hook at a temporary
  index through `GIT_INDEX_FILE`, and a staged-file guard must read that
  index. The generated comment now teaches the per-child idiom instead of
  the old whole-environment one: wrap the fixture-building command alone in
  `git rev-parse --local-env-vars` unsets.
- Every seam call, in all three hooks, is wrapped in a tripwire: the
  repository's identity (core.bare, HEAD, the common config's bytes) is
  recorded before the guard runs and compared after, and any difference
  refuses the operation naming what changed and how to restore it — in the
  `--file` form that still runs once the repo reads bare.
