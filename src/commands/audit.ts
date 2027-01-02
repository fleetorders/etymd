import { promises as fs } from "node:fs"
import path from "node:path"

import { lensesThatCouldNotRun, meetsFailOn, parseFailOnTier } from "../engine/finding.js"
import { runAudit } from "../engine/run.js"
import { normaliseDecisionOrder } from "../lenses/state-freshness.js"
import {
  print,
  renderCouldNotRun,
  renderFindings,
  renderLedgerDiff,
  renderLensCoverage,
  section,
} from "../ui/render.js"
import { theme } from "../ui/theme.js"

export interface AuditOptions {
  cwd: string
  json?: boolean
  /** Truth lenses only — the doctor subset ("is this still true?"). */
  truth?: boolean
  /** Restrict to one lens id. */
  lens?: string
  /** Do not persist the reconciled ledger (read-only report). */
  noLedger?: boolean
  /** Write nothing into the audited tree — not the ledger, not the scan cache even where
   * `.etymd` exists there. The engine's contract for auditing a tree this run does not own
   * (the pre-push gate's materialised tip, the fleet's guarded worktrees). */
  readOnlyRoot?: boolean
  /** Exit non-zero when a finding at (or above) this tier exists — the CI gate. */
  failOn?: string
  /** This fork's upstream remote name — see `AuditOptions.upstreamRemote` in the engine. */
  upstream?: string
  /** Apply the mechanical fixes the tool owns (decision blocks into id order) before the
   * report — the audit re-runs on the fixed files, so what it prints is what remains. */
  fix?: boolean
}

/** The one finding class `--fix` owns: whole-block id ordering of a decisions file. The file
 * path rides inside the finding id (`state-freshness/id-order:<file>:<entry>`); repo-relative
 * paths ending in `:D-NNN` split unambiguously off the anchored ends. */
const ID_ORDER_ID = /^state-freshness\/id-order:(.+):D-\d+$/

async function applyMechanicalFixes(
  cwd: string,
  narrow: { kind?: "truth"; lensIds?: string[]; upstreamRemote?: string },
): Promise<string[]> {
  // Read-only pre-pass, narrowed exactly like the report below it: the fix must not feed the
  // ledger findings that the very fix removes — the report is produced by a fresh scan of
  // the fixed files, not by muting findings.
  const pre = await runAudit(cwd, { ...narrow, persistLedger: false })
  const files = new Set(
    pre.findings
      .map((f) => ID_ORDER_ID.exec(f.id)?.[1])
      .filter((f): f is string => f !== undefined),
  )
  const notes: string[] = []
  for (const file of files) {
    const abs = path.join(cwd, file)
    // A decisions file may be a symlink to a record shared with another tree; sorting THIS
    // repo's file must not reorder that other project's history. Both ends are resolved and
    // the write is kept inside the audit root — a link whose target lives elsewhere is left
    // alone, named, whatever the finding says.
    const rootReal = await fs.realpath(cwd)
    const absReal = await fs.realpath(abs).catch(() => null)
    if (absReal === null) {
      notes.push(`  ? ${file} could not be read — left alone`)
      continue
    }
    if (absReal !== rootReal && !absReal.startsWith(rootReal + path.sep)) {
      notes.push(
        `  ? ${file} resolves to ${absReal} — outside the audit root (${rootReal}); left alone`,
      )
      continue
    }
    let bytes: Buffer
    try {
      bytes = await fs.readFile(absReal)
    } catch {
      notes.push(`  ? ${file} could not be read — left alone`)
      continue
    }
    let text: string
    try {
      // Strict decode: Node's "utf8" read is LOSSY — invalid bytes become U+FFFD, the sort
      // writes those replacement characters back over them, and the changed-while-fixing
      // check below compares two equally-lossy decodes and blesses the corruption. A record
      // that is not UTF-8 needs a human, not a reorder that mangles it.
      // ignoreBOM KEEPS a leading byte-order mark in the text (the default drops it), so what
      // is written back is what was read.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      notes.push(`  ? ${file} is not valid UTF-8 — left alone`)
      continue
    }
    const res = normaliseDecisionOrder(text)
    if (res.kind === "fixed") {
      // Atomic: a sibling temp file renamed over the target, so an interrupted write can
      // never leave a half-written record behind. Created EXCLUSIVELY (wx) with restrictive
      // permissions: anything already sitting at the temp path — a symlink planted there
      // redirects this write past the audit-root check above — refuses the fix instead, and
      // the record's copy is never briefly world-readable before the chmod that follows.
      const st = await fs.stat(absReal).catch(() => null)
      const tmp = `${absReal}.etymd-fix-${process.pid}`
      try {
        await fs.writeFile(tmp, res.text, { encoding: "utf8", mode: 0o600, flag: "wx" })
      } catch {
        notes.push(`  ? ${file} could not create its fix temp file — left alone; re-run`)
        continue
      }
      // Conditional on the version read, and compared AFTER the whole replacement is
      // written: the sort worked on a snapshot, and an append that landed between that read
      // and this point would be erased by the rename — the comparison catches it, the fix
      // is refused (re-run takes the new text), and the temp copy is removed. The residual
      // window is the width of the rename itself, never the sort or the write.
      // Bytes, not decoded text: two different files can decode to one string.
      const nowBytes = await fs.readFile(absReal).catch(() => null)
      if (nowBytes === null || !nowBytes.equals(bytes)) {
        await fs.rm(tmp, { force: true })
        notes.push(`  ? ${file} changed while the fix was computed — left alone; re-run`)
        continue
      }
      // The original's mode travels to the temp file before the rename — a rename would
      // otherwise reset it to the process default.
      if (st) await fs.chmod(tmp, st.mode)
      await fs.rename(tmp, absReal)
      const moves = res.moves.map((m) => `${m.id} (position ${m.from} → ${m.to})`).join(", ")
      notes.push(`  ● fixed ${file}: moved ${moves}`)
    } else if (res.kind === "refused") {
      notes.push(`  ? ${file} not reordered — ${res.reason}`)
    }
    // clean cannot happen: the finding says the order is wrong; if the normaliser
    // disagrees anyway, silence is the honest report — the finding stands for a human.
  }
  return notes
}

export async function run(opts: AuditOptions): Promise<void> {
  // Validate the gate tier BEFORE the audit runs — a typo must never report success.
  const failOn = opts.failOn === undefined ? undefined : parseFailOnTier(opts.failOn)
  if (opts.fix && opts.readOnlyRoot) {
    // --fix writes into the audited tree by design; the two flags contradict, and a silent
    // skip would report a fix that never landed. Refuse loudly instead.
    throw new Error("--fix writes into the audited tree and cannot run with --read-only-root")
  }
  if (opts.fix) {
    const notes = await applyMechanicalFixes(opts.cwd, {
      kind: opts.truth ? "truth" : undefined,
      lensIds: opts.lens ? [opts.lens] : undefined,
      upstreamRemote: opts.upstream,
    })
    if (notes.length && !opts.json) {
      section("Fixes applied")
      for (const n of notes) print(n)
    }
    // JSON mode's stdout is a stable schema: the moves go to stderr, where a pipeline
    // reading stdout never sees them, and the JSON itself reports the post-fix state.
    if (opts.json) for (const n of notes) process.stderr.write(`${n.trimStart()}\n`)
  }
  const result = await runAudit(opts.cwd, {
    kind: opts.truth ? "truth" : undefined,
    lensIds: opts.lens ? [opts.lens] : undefined,
    persistLedger: !opts.noLedger,
    readOnlyRoot: opts.readOnlyRoot,
    upstreamRemote: opts.upstream,
  })

  // A gate over findings alone passes a lens that examined nothing: no findings is what an
  // unchecked tree looks like too. A lens that could not run fails the gate like a finding does.
  const couldNotRun = lensesThatCouldNotRun(result.reports)
  if (failOn && (meetsFailOn(result.findings, failOn) || couldNotRun.length)) {
    process.exitCode = 1
  }

  if (opts.json) {
    print(
      JSON.stringify(
        {
          profile: result.profile,
          baseline: result.baseline
            ? { packVersion: result.baseline.packVersion, approvedAt: result.baseline.approvedAt }
            : null,
          reports: result.reports.map(({ findings: _findings, ...r }) => r),
          findings: result.findings,
          diff: {
            new: result.diff.new.map((f) => f.id),
            stillOpen: result.diff.stillOpen.map((f) => f.id),
            regressed: result.diff.regressed.map((f) => f.id),
            resolved: result.diff.resolved.map((e) => e.id),
            dismissed: result.diff.dismissed.map((f) => f.id),
            accepted: result.diff.accepted.map((f) => f.id),
          },
        },
        null,
        2,
      ),
    )
    return
  }

  section(
    `${opts.truth ? "Doctor — is this still true?" : "Audit"} ${theme.dim(`· ${result.facts.name} · ${result.profile} profile`)}`,
  )
  if (!result.baseline && !opts.truth) {
    print(
      `  ${theme.dim("no committed baseline — run `etymd init` to approve one; drift checks are limited")}`,
    )
  }

  renderLensCoverage(result.reports)

  section(`Findings ${theme.dim("(ranked: risk → gap → polish, cheapest first)")}`)
  renderFindings(result.findings, couldNotRun.length)
  renderLedgerDiff(result.diff)

  const top = result.findings[0]
  if (top) {
    print()
    print(
      `  ${theme.dim("next:")} ${theme.heading(top.claim)}${top.action ? theme.dim(` — ${top.action}`) : ""}`,
    )
  }
  // Last, never above the findings: this line is what a reader of a long gate output lands on.
  renderCouldNotRun(couldNotRun, failOn !== undefined)
}
