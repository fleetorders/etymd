---
"etymd": patch
---

When the push audit fails and the installed `etymd` is older than the generated hook, the refusal
now names the audit options it does not list and says to upgrade. The push is refused as before.
Run `etymd gates` to pick this up.
