---
"etymd": patch
---

Gate pack 40: the push audit runs on a PATH the hook chooses.

The caller's PATH may carry an empty segment, `.` or a relative entry — each
of which means the audited tree once the audit's `cd` lands — so `run_gate`'s
`env` and the node runtime behind etymd's `/usr/bin/env` shebang could resolve
executables from the very tree being certified. The generated pre-push now
builds the audit's search path from trusted locations only: the resolved
tool's directory, node's own directory when it lives elsewhere, then the
system directories. Every entry is absolute by construction, and no pushed
executable is ever on the audit's search path at all.
