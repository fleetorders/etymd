---
"etymd": patch
---

Gate pack 43: the faithful bound, the source git dir, positive tip typing.

Three holes in the emitted pre-push, closed in the pack template:

- The shellcheck range may be narrowed by tracking refs only where they
  describe the push destination itself: a configured remote whose single push
  URL (`--push --all`) is its fetch URL. A path/URL push and a split-URL
  remote bound by the destination sha alone — whole history where no sha can
  bound (new branch, unseen rsha) — never by every remote's refs, which twice
  zeroed the exact pushed bytes. A faithful unfetched remote still discloses
  its whole-history read.
- The audit resolves the source git dir once with the inherited environment
  intact and passes `--git-dir` on every scrubbed call (`worktree add`,
  `ls-tree`, the per-entry `cat-files`, `show-toplevel`, both removals): the
  gate's env scrub is what erases the `GIT_DIR` a no-`.git` checkout depends
  on.
- The audit types every tip outright (`cat-file -t`), peels tags and types the
  result: only a positively-typed blob or tree is the skip-with-disclosure;
  anything unreadable or untypable refuses the push.
