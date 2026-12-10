---
"etymd": patch
---

Gate pack 44: pin the audit's screener probe, refuse tracked symlinks under `.etymd`.

- The audit exports `CONTENT_GATE` (the screener probe's first-priority arm)
  ahead of the audit loop, defaulting to the same trusted, absolutised binary
  the audit itself runs; the pusher's own override stays theirs. Without the
  pin, the probe's dev-build arm could execute a CLI shipped inside the pushed
  tree during a certified push.
- The materialiser refuses any tracked symlink at `.etymd` or under it: that
  is the audit engine's state root, the one path family the engine may write
  under, and a link there could carry engine writes outside the throwaway
  worktree. The invocation already runs read-only (pack 42); the refusal holds
  regardless of the running engine's vintage.
