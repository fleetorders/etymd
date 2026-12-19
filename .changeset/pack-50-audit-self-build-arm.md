---
"etymd": patch
---

Gate pack 50: in etymd's own repo, the push audit runs on the checkout's dev build.

The audit tool resolved to `command -v etymd` alone, so the moment the template's
audit invocation gained a flag no release carried yet (`--read-only-root`, pack 42),
every push from this repository died on its own option string — the pre-push suite
stood red for the whole release window, because the hook enforced the last published
behaviour against a tree that had moved past it. The generated pre-push now carries
the same dogfood exception the content screen has had since 0.14: keyed on the
manifest name at generation time, emitted only into the repository that develops
the auditor, a built CLI at `./dist/cli.js` is preferred as the audit tool and
anchored absolute. Falling back to the installed tool is disclosed with the build
remedy, never silent. Other repositories are untouched — the arm cannot reach them.
