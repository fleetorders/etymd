---
"etymd": patch
---

`etymd audit --fail-on` exits non-zero when a lens could not run, and in every mode the audit's
last line names each lens that could not run and why. The gate read findings alone, and a lens
that examined nothing files none: the audit printed "no findings" and exited 0 while a whole check
was skipped, with a ring on one coverage line for its only trace. "No findings" is what an
unchecked tree looks like too. A run without `--fail-on` still exits 0, as it does with findings,
and a run with no findings says a lens did not run instead of "everything examined holds up".
