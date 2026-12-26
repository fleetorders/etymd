---
"etymd": patch
---

Ten audit-layer defects from an independent review (gate pack 45 among them).

- screener: the dev-build arm fires only when the built CLI is the running
  process (realpath equality) — a tree shipping the arm's marker beside an
  executable CLI is audited, never executed
- `audit --fix`: the decisions-file write is confined to the audit root (a
  symlink resolving outside is left alone, named) and lands atomically
  (sibling temp + rename, mode preserved) after a conditional re-read refuses
  a fix whose input changed under it
- state-freshness: `##` headings inside fenced examples are not decisions (the
  detector and the normaliser share one fence-aware scanner); a moved block
  with no final newline is separated instead of merging into the next heading;
  a format marker between D-entries refuses the reorder (position governs
  field requirements); an unmarked decisions file is no longer filed out of
  scope — its id findings were examined and may resolve
- gate pack 45: the shellcheck blocking pattern's path half is greedy, so an
  error or warning on a colon-bearing tracked path blocks instead of shipping
  as advice (a filename embedding a literal finding header can now only fail
  closed)
- detect: env's own flags and `NAME=value` settings are skipped before the
  interpreter, matching the generated classifier — `env -S bash -e` counts as
  shell, so gates no longer omits the step for such repos
- comment-context: a Markdown link destination is a reference, not a bracketed
  example — a linked record keeps its dangling-reference finding
