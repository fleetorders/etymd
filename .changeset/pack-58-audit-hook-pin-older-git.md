---
"etymd": patch
---

Two repairs from review.

The generated pre-push hook keeps the audit's own git calls from firing repository hooks on every
Git version. The pin it used is read only from Git 2.31 on: on an older Git (2.26 checked) a hook
in the pushed tree still ran. Run `etymd gates` to pick this up.

`etymd audit --fix` no longer moves a top-level `# ` heading that sits between two decisions along
with the decision above it. It refuses and names the heading, as it already does for a `## ` section.
