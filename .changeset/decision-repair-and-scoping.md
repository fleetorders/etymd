---
"etymd": patch
---

Fixes to `audit --fix` and to four checks.

- `audit --fix` leaves a decisions file alone when it is not valid UTF-8, or when moving an
  entry with an unclosed code fence would hide the entries after it. A byte-order mark is kept.
- Headings indented by up to three spaces, separated by a tab, or empty now end a decision
  block, so a section between two decisions is no longer moved with the one above it.
- An example run of decision ids excuses only its own comment, not the whole file.
- A script run through `busybox sh` or `env -S /bin/bash` counts as shell when hooks are set up.
- The ledger holds a finding open only when its own file was not examined, not when another
  file's finding mentions that path.
