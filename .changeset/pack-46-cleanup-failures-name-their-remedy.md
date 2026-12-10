---
"etymd": patch
---

Gate pack 46: cleanup failures keep their promise, name their remedy.

- The shellcheck cleanup-failure branch promised the residue could be found
  and removed, then exited into the subshell's own exit trap, which deleted
  the scratch root in the same breath; the traps are now cleared before the
  message, and the message says what actually happens: the tree stays in place
  for removal by hand.
- The audit worktree-remove failure named the tree and git's reason but not
  the remedy: the exit trap takes the scratch directory, while a failed remove
  leaves the registration under `.git/worktrees` — `git worktree list` and
  `git worktree prune` are now said to the user, never run by the hook (a
  prune would drop other worktrees' registrations).
- The node_modules link comment argued only the link's benefit; it now names
  the skew side too (command claims resolve against today's install) and why
  that side is accepted: rare and self-correcting at the next install,
  against command coverage lost on every push.
