---
"etymd": patch
---

Gate pack 51: the push audit's node_modules link is matched to the audited tip's
dependency inputs.

The materialised audit tree linked the pushing checkout's `node_modules` for every
tip unconditionally, so a tip whose dependencies differ from the checkout's — a
release branch beside a newer install, an install refreshed ahead of the commit —
had its command claims verified against binaries its commit never declared. The
link is now made only when the tip's dependency inputs (the manifest and the
lockfile, read as raw blobs like every other byte of the tip) are byte-identical
to the pushing checkout's; on the first difference the link is skipped and
disclosed, and the tip audits as an install-less tree whose command claims
degrade to the engine's existing "unverifiable, skipped". Coverage is lost only
where the answer would have been about the wrong install anyway — the accepted
skew the old comment documented is accepted no longer.
