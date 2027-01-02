import { promises as fs } from "node:fs"
import path from "node:path"

import type { Finding } from "./finding.js"
import { readJson } from "../core/util.js"

// The ledger is COMMITTED (unlike the scan cache): it is the project's improvement memory.
// Re-runs reconcile against it so resolved work stays resolved, dismissed items never
// resurface, and a regression is named as one instead of appearing "new".

export type LedgerStatus = "open" | "accepted" | "done" | "dismissed" | "regressed"

export interface LedgerEntry {
  id: string
  status: LedgerStatus
  tier: Finding["tier"]
  claim: string
  /** The records the claim was last checked against (e.g. the decisions files searched), so
   *  the committed artefact names its own scope. Refreshed whenever a run re-observes the
   *  finding. */
  checkedAgainst?: string[]
  /** Only for dismissed — the human's reason, so the decision survives. */
  reason?: string
  firstSeen: string
  lastSeen: string
}

/**
 * The self-description the materialiser stamps into every `ledger.json` it writes, so the
 * committed file explains itself: what a row asserts, the id grammar, the tier vocabulary,
 * and what closing a row requires. A repo that commits the ledger then needs no hand-written
 * beside-it README — the README's content is derivable from the file's own bytes.
 */
export interface LedgerFormat {
  /** What this file is, what writes it, and what sits beside it. */
  file: string
  /** The id grammar and the fields every row carries. */
  row: string
  /** The vocabulary a row's `tier` draws from. */
  tier: string
  /** The vocabulary a row's `status` draws from. */
  status: string
  /** How rows close and reopen — the reconciliation rule, not a human action. */
  lifecycle: string
}

export const LEDGER_FORMAT: LedgerFormat = {
  file: "Findings memory of the etymd audit for this repo (schema version 1): statuses, diffs, dismissals. Written and refreshed by every full `etymd audit` run of this repo. The cache/ directory beside this file is disposable.",
  row: "Each entry: id `<lens>/<class>:<file>[:<detail>]` names the finding's lens, class, and the file it came from; tier is the finding's class; claim is the one-sentence assertion; checkedAgainst lists the records the claim was last checked against; firstSeen/lastSeen bracket the observations; reason carries a human's dismissal note when set.",
  tier: "risk = the repo asserts something false; gap = a record or check that should exist does not; polish = an improvement opinion.",
  status: "open | done | regressed | accepted | dismissed.",
  lifecycle:
    "A row moves to done when a re-run no longer observes its claim against the current tree; a done row whose claim reappears becomes regressed; accepted and dismissed are human calls (`etymd accept` / `etymd dismiss`) and are kept as-is.",
}

export interface Ledger {
  version: 1
  /** Stamped by the materialiser on every write; absent only in files older than the stamp. */
  format?: LedgerFormat
  entries: LedgerEntry[]
}

export interface LedgerDiff {
  new: Finding[]
  stillOpen: Finding[]
  regressed: Finding[]
  resolved: LedgerEntry[]
  dismissed: Finding[]
  accepted: Finding[]
  /** Tracked findings in files this run excluded — held open, never counted as resolved. */
  outOfScope: LedgerEntry[]
}

/** Human-set resolutions, applied by `etymd dismiss` / `etymd accept`. */
export type HumanResolution = "dismissed" | "accepted"

export function ledgerPath(root: string): string {
  return path.join(root, ".etymd", "ledger.json")
}

export async function readLedger(root: string): Promise<Ledger> {
  return (await readJson<Ledger>(ledgerPath(root))) ?? { version: 1, entries: [] }
}

export async function writeLedger(root: string, ledger: Ledger): Promise<void> {
  const target = ledgerPath(root)
  await fs.mkdir(path.dirname(target), { recursive: true })
  // The stamp is refreshed, never preserved: the file must describe the grammar THIS run
  // writes, not the one that last touched it. It sits before `entries` so a fresh reader
  // meets the legend before the rows it explains.
  const { version, entries, ...rest } = ledger
  const stamped: Ledger = { version, ...rest, format: LEDGER_FORMAT, entries }
  await fs.writeFile(target, JSON.stringify(stamped, null, 2) + "\n", "utf8")
}

/** A finding id names the file it came from: `<lens>/<class>:<file>[:<detail>]`. An
 * outOfScope entry is a file path matched against the id's FILE field exactly, or
 * `class:file` to hold one finding class within a file the run otherwise examined — the
 * class sits after the lens's `/` in the id grammar, so a class-qualified entry matches
 * that class field together with the file field (the marker-less decisions file holds its
 * field checks only, so its id-sequence findings still resolve). Matching is by FIELD,
 * never by substring: a finding on another file whose detail merely MENTIONS the excluded
 * path — a stale-path finding on README.md citing docs/decisions.md, under a
 * docs/decisions.md exclusion — is that other file's finding, and holding it open as
 * though nobody had looked would bury the examination and the fix the ledger exists to
 * record. */
function belongsToAny(id: string, paths: string[]): boolean {
  // <lens>/<class>:<file>[:<detail>] — the file sits between the first colon and the
  // optional second; the class is the last `/`-segment of the lens/class field (lens ids
  // carry no `/` of their own).
  const first = id.indexOf(":")
  const lensClass = first === -1 ? id : id.slice(0, first)
  const tail = first === -1 ? "" : id.slice(first + 1)
  const second = tail.indexOf(":")
  const file = second === -1 ? tail : tail.slice(0, second)
  const cls = lensClass.slice(lensClass.lastIndexOf("/") + 1)
  return paths.some((p) => (p.includes(":") ? `${cls}:${file}` === p : file === p))
}

/**
 * Reconcile fresh findings against the ledger. Pure: returns the updated ledger + the diff;
 * the caller decides whether to persist. A finding absent from a run is marked `done`
 * (resolved); a `done` entry that reappears becomes `regressed`; `dismissed` stays dismissed.
 *
 * `outOfScope` names files the run deliberately did not look at (config exclusions). Their
 * tracked findings are NOT absent because they were fixed — they are absent because nobody
 * looked. Recording them as resolved would let scoping rewrite unfixed problems as successes,
 * which is the same silence the exclusion disclosures exist to prevent. They are held untouched.
 */
export function reconcileLedger(
  ledger: Ledger,
  findings: Finding[],
  now = new Date().toISOString(),
  outOfScope: string[] = [],
  skippedLenses: string[] = [],
): {
  ledger: Ledger
  diff: LedgerDiff
} {
  const byId = new Map(ledger.entries.map((e) => [e.id, e]))
  const seen = new Set<string>()
  const diff: LedgerDiff = {
    new: [],
    stillOpen: [],
    regressed: [],
    resolved: [],
    dismissed: [],
    accepted: [],
    outOfScope: [],
  }
  const entries: LedgerEntry[] = []

  for (const f of findings) {
    seen.add(f.id)
    const prev = byId.get(f.id)
    if (!prev) {
      diff.new.push(f)
      entries.push({
        id: f.id,
        status: "open",
        tier: f.tier,
        claim: f.claim,
        checkedAgainst: f.checkedAgainst,
        firstSeen: now,
        lastSeen: now,
      })
      continue
    }
    if (prev.status === "dismissed") {
      diff.dismissed.push(f)
      entries.push({ ...prev, lastSeen: now })
      continue
    }
    if (prev.status === "accepted") {
      // A human accepted this trade-off: keep it recorded and quiet, do not re-nag as "open".
      diff.accepted.push(f)
      entries.push({
        ...prev,
        tier: f.tier,
        claim: f.claim,
        checkedAgainst: f.checkedAgainst ?? prev.checkedAgainst,
        lastSeen: now,
      })
      continue
    }
    if (prev.status === "done") {
      diff.regressed.push(f)
      entries.push({
        ...prev,
        status: "regressed",
        tier: f.tier,
        claim: f.claim,
        checkedAgainst: f.checkedAgainst ?? prev.checkedAgainst,
        lastSeen: now,
      })
      continue
    }
    diff.stillOpen.push(f)
    entries.push({
      ...prev,
      tier: f.tier,
      claim: f.claim,
      checkedAgainst: f.checkedAgainst ?? prev.checkedAgainst,
      lastSeen: now,
    })
  }

  for (const prev of ledger.entries) {
    if (seen.has(prev.id)) continue
    if (skippedLenses.some((lens) => prev.id.startsWith(`${lens}/`))) {
      // The lens that filed it could not run: unexamined, not fixed. Held as it was.
      diff.outOfScope.push(prev)
      entries.push(prev)
      continue
    }
    if (outOfScope.length && belongsToAny(prev.id, outOfScope)) {
      // Unexamined, not fixed: hold the entry exactly as it was (lastSeen untouched, so the
      // record still says when it was last actually looked at).
      diff.outOfScope.push(prev)
      entries.push(prev)
      continue
    }
    if (prev.status === "open" || prev.status === "accepted" || prev.status === "regressed") {
      diff.resolved.push(prev)
      entries.push({ ...prev, status: "done", lastSeen: now })
    } else {
      entries.push(prev)
    }
  }

  return { ledger: { version: 1, entries }, diff }
}

/**
 * Findings the report should surface: everything fresh except the human-quieted ones —
 * dismissed (a false positive) and accepted (a known trade-off) both drop out of the default
 * view. Reconcile still sees the full set, so quieted findings stay tracked and their eventual
 * fix is still counted as resolved.
 */
export function visibleFindings(findings: Finding[], ledger: Ledger): Finding[] {
  const quieted = new Set(
    ledger.entries
      .filter((e) => e.status === "dismissed" || e.status === "accepted")
      .map((e) => e.id),
  )
  return findings.filter((f) => !quieted.has(f.id))
}

/**
 * Apply a human resolution (`dismiss`/`accept`) to one ledger entry. Pure: returns the updated
 * ledger and the resulting entry, or `entry: null` when the id is not in the ledger (the caller
 * tells the human to run `etymd audit` first so the finding is on record).
 */
export function resolveEntry(
  ledger: Ledger,
  id: string,
  status: HumanResolution,
  reason: string | undefined,
  now = new Date().toISOString(),
): { ledger: Ledger; entry: LedgerEntry | null } {
  let updated: LedgerEntry | null = null
  const entries = ledger.entries.map((e) => {
    if (e.id !== id) return e
    updated = {
      ...e,
      status,
      // Keep an existing reason if none is supplied (e.g. re-accepting a once-dismissed item).
      reason: reason ?? e.reason,
      lastSeen: now,
    }
    return updated
  })
  if (!updated) return { ledger, entry: null }
  return { ledger: { version: 1, entries }, entry: updated }
}
