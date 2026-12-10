---
"etymd": patch
---

Gate pack 41: a directory whose name contains `:` cannot be one PATH entry.

Pack 40 chose the audit's search path from resolved directories, but
absoluteness is not the whole guarantee: a checkout whose own name carries the
delimiter bakes it into the anchored auditor and node directories, and PATH
splits such an entry in two — the relative tail resolves against the
materialised tree, so a tree shipping that tail's `env` or `node` receives the
very lookups the construction exists to keep off pushed bytes (CWE-426). There
is no trusted PATH this hook could build from such a directory, so the push is
refused naming it — an operator renames or moves the directory — rather than
the audit running exposed. Both resolved directories are checked, the
auditor's and node's; ordinary absolute directories are unaffected.
