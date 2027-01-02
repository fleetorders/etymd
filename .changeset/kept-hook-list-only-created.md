---
"etymd": patch
---

`etymd gates` names a list that a kept `.githooks/pre-push` only creates and never hands to the
shell-script checker. The hook truncates every list before the classifier fills it, and that
creation line was counted as reading the list, so a script filed there was counted and never
checked with no line saying so.
