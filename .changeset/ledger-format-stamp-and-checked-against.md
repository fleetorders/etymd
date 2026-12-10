---
"etymd": minor
---

The written ledger describes its own format and names its evidence.

- A repo that commits `.etymd/ledger.json` had no in-file pointer to its
  format: a fresh reader could not tell what a row asserts, what the id
  grammar or the gap tier means, or what closing a row requires. `writeLedger`
  now stamps a format object (schema version, row and id grammar, tier and
  status vocabularies, the closing rule) ahead of the entries on every write,
  refreshed rather than preserved, so the file always describes the grammar
  the current run writes.
- A dead decision-ref finding records `checkedAgainst` — the decisions files
  actually searched — and the ledger carries the field on every entry a run
  re-observes, so the committed artefact states its own scope and refreshes it
  on re-runs. A closed entry keeps its recorded scope untouched: nothing was
  re-checked for it.
