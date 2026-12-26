---
"etymd": patch
---

Gate pack 42: the push audit writes nothing into the tree it audits.

`--no-ledger` spares the ledger, not the scan cache: the engine still wrote
`.etymd/cache/facts.json` wherever a `.etymd` entry exists, and in a
materialised tip that entry can be a tracked symlink carrying the write
outside the tree the gate built, onto files the developer owns. The audit
command gains `--read-only-root` (the engine's existing contract for auditing
a tree this run does not own) and the generated pre-push passes it beside
`--no-ledger`: the tree is throwaway, nothing legitimate is ever written into
it. `--fix` refuses the combination aloud rather than silently skipping.
