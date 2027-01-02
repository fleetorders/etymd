---
"etymd": patch
---

Regenerate hooks with `etymd gates` to pick up pack 60. A repository guard that moves a detached
HEAD to a newer commit is refused like any other HEAD move: two empty branch names no longer pass
for the same branch. The rewind remedy now prints the commit HEAD must still be at, so Git refuses
it when another commit landed first instead of dropping that commit. A changed config key under
`url`, `http`, `https` or `credential` is named with its URL replaced by `<redacted>`, because a
Git URL rewrite can carry a password in the key itself.
