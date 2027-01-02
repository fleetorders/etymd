---
"etymd": patch
---

`etymd gates` no longer regenerates the shell-script classifier under a `pre-push` it keeps
because the hook was edited by hand. The two files work as a pair, and a classifier from a newer
pack files scripts under list names an older hook never reads, so those scripts were counted in
the heading and never checked. When both files come from one pack they now stay together, and
the run says so. When no classifier of the hook's pack is on disk, the installed one is still
written and the run names the lists the kept hook will not read.
