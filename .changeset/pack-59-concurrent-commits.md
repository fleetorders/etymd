---
"etymd": patch
---

Regenerate hooks with `etymd gates` to pick up pack 59. A commit added on the same branch
while a local guard runs now produces a notice and the push continues with its original commits.
Shared config edits name the changed keys without printing their values. A change to `core.bare`,
a branch switch or a move to an older or unrelated commit still stops the operation. The hook
warns that another process may have moved HEAD and avoids suggesting a rollback of new commits.
