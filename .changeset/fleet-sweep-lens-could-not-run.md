---
"etymd": patch
---

`etymd fleet --fail-on` exits non-zero when any member repository has a lens that could not run,
and the sweep's last lines name the member, the lens and the reason; the member's row says it
where a green "clean" stood. The sweep read each member's findings alone, and a lens that examined
nothing files none: a member repository went unchecked with no line and no exit status. The fleet
`--json` output gains a `couldNotRun` field per project (`lens`, `title`, `reason`); its schema
(`fleet-experimental-0.2`) may still change before 1.0. A sweep without `--fail-on` keeps exiting 0.
