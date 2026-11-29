---
"etymd": patch
---

Gate pack 39: the push audit resolves its tool outside the audited tree.

- The generated pre-push captures `etymd` once at hook scope, anchored to
  an absolute path, before the audit worktree is materialised. The audit
  used to resolve `etymd` through PATH with the audited tree as its
  working directory, so a tree whose content could satisfy that lookup —
  a relative PATH component naming the tree's root — supplied its own
  auditor, and a pushed tree shipping a self-clearing `etymd` audited
  itself. The auditor is now chosen by the checkout, never by the tree
  under audit.
