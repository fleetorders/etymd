---
"etymd": patch
---

Gate packs 52 to 55: four fixes to the generated hooks. Regenerate with `etymd gates`.

- A repo-owned guard that switches `HEAD` to another branch at the same commit is refused.
  Only the commit hash was compared, so the commit could land on the wrong branch.
- The advice printed when a guard moved `HEAD` no longer discards uncommitted work. It
  suggested a hard reset; it now gives an `update-ref`, which leaves the index and files alone.
- The push audit resolves each tracked symlink instead of reading its text, so a link that
  leaves the tree through another link, or through `node_modules`, refuses the push.
- In a workspace, the checkout's `node_modules` is used for the push audit only when the
  workspace configuration and every package manifest match the pushed commit too.
