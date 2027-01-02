---
"etymd": patch
---

`etymd gates` restores the executable bit on the shell-script classifier it keeps beside a kept
`pre-push`. The hook runs that file, and a kept copy never passed through the write that repairs
its mode, so it could stay unusable after a regeneration.
