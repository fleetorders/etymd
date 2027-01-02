import pc from "picocolors"

import type { Finding, LensReport } from "../engine/finding.js"
import type { Ledger, LedgerEntry, LedgerStatus } from "../engine/ledger.js"
import type { LedgerDiff } from "../engine/ledger.js"
import type { BaselineDrift } from "../core/facts.js"
import { contextFileLabel } from "../core/context.js"
import type { ContextBudget, ProjectFacts } from "../core/types.js"
import { glyph, theme } from "./theme.js"

/** Strip ANSI so column widths measure printable length, not escape codes. */
function width(s: string): number {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "").length
}

function pad(s: string, len: number): string {
  return s + " ".repeat(Math.max(0, len - width(s)))
}

function maxWidth(items: string[]): number {
  return items.length ? Math.max(...items.map(width)) : 0
}

export function print(line = ""): void {
  process.stdout.write(line + "\n")
}

export function section(title: string): void {
  print()
  print(theme.heading(title))
}

/** Aligned key/value rows. */
export function keyValues(rows: [string, string][]): void {
  const keyWidth = maxWidth(rows.map(([k]) => k))
  for (const [k, v] of rows) {
    print(`  ${theme.dim(pad(k, keyWidth))}  ${v}`)
  }
}

export function renderFacts(facts: ProjectFacts): void {
  section(`Reckoning — ${theme.brand(facts.name)}`)
  keyValues([
    ["package manager", theme.info(facts.packageManager)],
    [
      "workspace",
      facts.workspace.kind === "none"
        ? "single package"
        : `${theme.info(facts.workspace.kind)}${facts.packages.length ? ` (${facts.packages.length} packages)` : ""}`,
    ],
    [
      "frameworks",
      facts.frameworks.length
        ? facts.frameworks.map((f) => theme.info(f)).join(theme.dim(", "))
        : theme.dim("none detected"),
    ],
    ["ci", facts.ci.system === "none" ? theme.dim("none") : theme.info(facts.ci.system)],
    [
      "git hooks",
      facts.hooks.source === "none" ? theme.dim("none") : theme.info(facts.hooks.source),
    ],
    [
      "branch",
      facts.git.branch
        ? `${facts.git.branch}${facts.git.head ? theme.dim(` @ ${facts.git.head}`) : ""}`
        : theme.dim("—"),
    ],
  ])

  const cmds = facts.commands
  const cmdRows: [string, string][] = []
  for (const role of [
    "test",
    "lint",
    "typecheck",
    "format",
    "formatCheck",
    "build",
    "dev",
  ] as const) {
    if (cmds[role]) cmdRows.push([role, theme.code(cmds[role] as string)])
  }
  if (cmdRows.length) {
    section("Discovered commands (Done =)")
    keyValues(cmdRows)
  }

  const present = facts.artifacts.filter((a) => a.exists)
  section("Agent artifacts")
  if (present.length) {
    for (const a of present) print(`  ${glyph.ok} ${a.label} ${theme.dim(a.path)}`)
  } else {
    print(`  ${theme.dim("none — this is a fresh project for agentic setup")}`)
  }

  if (facts.tree.dirs.length) {
    section("Top-level layout")
    const nameWidth = maxWidth(facts.tree.dirs.slice(0, 12).map((d) => d.name + "/"))
    for (const d of facts.tree.dirs.slice(0, 12)) {
      print(`  ${pad(theme.info(d.name + "/"), nameWidth + 2)} ${theme.dim(`${d.files} files`)}`)
    }
    if (facts.tree.truncated) print(`  ${theme.dim("… counts capped (large repo)")}`)
  }
}

export function renderContext(budget: ContextBudget, threshold: number): void {
  section("Context budget (always-loaded footprint)")
  if (!budget.files.length) {
    print(`  ${theme.dim("no always-loaded agent files found — nothing loads every session yet")}`)
    return
  }
  // Aliases share a line because they share the bytes: one file read under two names is one
  // entry in the footprint, and printing it twice was how the double count looked plausible.
  const pathWidth = maxWidth(budget.files.map((f) => contextFileLabel(f)))
  for (const f of budget.files) {
    const heavy = f.words >= threshold
    const words = heavy ? theme.warn(`${f.words} w`) : `${f.words} w`
    print(
      `  ${pad(theme.info(contextFileLabel(f)), pathWidth)}  ${pad(words, 12)} ${theme.dim(f.role)}`,
    )
  }
  print()
  keyValues([
    [
      "total",
      `${theme.count(budget.totalWords)} words ${theme.dim(`(~${budget.totalApproxTokens} tokens)`)} loaded every session`,
    ],
  ])
  if (budget.extractionCandidates.length) {
    section("Extraction candidates")
    print(
      `  ${theme.dim("These load every session but are rarely all needed. Move to an on-demand skill:")}`,
    )
    for (const f of budget.extractionCandidates) {
      print(
        `  ${glyph.arrow} ${theme.info(contextFileLabel(f))} ${theme.dim(`(${f.words} words)`)}`,
      )
    }
  } else {
    print(`  ${glyph.ok} ${theme.dim("lean — no single file is heavy enough to extract yet")}`)
  }
}

/**
 * A create/same/stale/differs summary for a set of planned files.
 *
 * `stale` and `differs` are deliberately separate tags. Both mean "not what the pack would
 * write", but only one of them is about to be overwritten, and a plan that shows the same word
 * for a file it will replace and a file it will keep is not a plan the reader can act on.
 *
 * `regeneratesStale` is the caller's promise about what it does next — `gates` rewrites a stale
 * file, onboarding never overwrites anything — so the note describes that caller's behaviour
 * rather than asserting a fate the renderer cannot know.
 */
export function renderPlan(
  files: {
    path: string
    exists: boolean
    differs?: boolean
    drift?: "stale" | "edited" | "unstamped"
    label: string
  }[],
  opts: { regeneratesStale?: boolean } = {},
): void {
  section("Plan")
  for (const f of files) {
    const stale = f.differs && f.drift === "stale"
    const tag = !f.exists
      ? theme.ok("create")
      : stale
        ? theme.warn("stale")
        : f.differs
          ? theme.warn("differs")
          : theme.dim("same")
    const note = !f.differs
      ? ""
      : stale
        ? opts.regeneratesStale
          ? " — unedited since etymd generated it; regenerating"
          : " — unedited since etymd generated it"
        : f.drift === "edited"
          ? " — hand-edited since etymd generated it; keeping"
          : " — no etymd generation stamp; keeping"
    print(
      `  ${pc.dim("[")}${tag}${pc.dim("]")} ${theme.info(f.path)}  ${theme.dim(f.label)}${theme.dim(note)}`,
    )
  }
}

export const TIER_BADGE: Record<Finding["tier"], string> = {
  risk: pc.red(pc.bold("RISK  ")),
  gap: pc.yellow(pc.bold("GAP   ")),
  polish: pc.dim(pc.bold("POLISH")),
}

export function renderFindings(findings: Finding[], couldNotRun = 0): void {
  if (!findings.length) {
    // A green dot over "no findings" reads as a clean audit; when a lens never ran, part of the
    // tree was not looked at, so the line carries the same ring as that lens's coverage line.
    print(
      couldNotRun
        ? `  ${glyph.bad} ${theme.dim(`no findings in what was examined — ${count(couldNotRun, "lens", "lenses")} could not run; the last line says which`)}`
        : `  ${glyph.ok} ${theme.dim("no findings — everything examined holds up")}`,
    )
    return
  }
  for (const f of findings) {
    print()
    print(`  ${TIER_BADGE[f.tier]} ${theme.heading(f.claim)}`)
    print(`         ${theme.dim("evidence")}  ${f.evidence.join(theme.dim(" · "))}`)
    print(`         ${theme.dim("why")}       ${f.why}`)
    if (f.action) print(`         ${theme.dim("action")}    ${f.action}`)
    print(
      `         ${theme.dim(`effort ${f.effort} · confidence ${f.confidence} · ${f.lens} · ${theme.dim(f.id)}`)}`,
    )
  }
}

export function renderLensCoverage(reports: LensReport[]): void {
  section("Lens coverage")
  const titleWidth = maxWidth(reports.map((r) => r.title))
  for (const r of reports) {
    const status =
      r.status === "skipped"
        ? theme.bad(`could not run — ${r.reason ?? "unknown"}`)
        : r.findings.length
          ? theme.warn(`${r.findings.length} finding(s)`)
          : theme.ok("clean")
    print(
      `  ${r.status === "skipped" ? glyph.bad : glyph.ok}  ${pad(r.title, titleWidth)}  ${status}`,
    )
    for (const d of r.disclosures) print(`       ${theme.dim(`◦ ${d}`)}`)
  }
}

function count(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`
}

/** The last line when a lens could not run — the audit's own, and the fleet sweep's.
 *
 * Printed after everything else on purpose: a gate's output runs to hundreds of lines and its
 * tail is what gets read, while the lens's own coverage line — the one place the reason sat —
 * scrolls away. The exit status is judged beside this line, so it says that too. */
export function renderCouldNotRun(
  reports: Pick<LensReport, "title" | "reason">[],
  gated: boolean,
  subject: "audit" | "fleet sweep" = "audit",
): void {
  if (!reports.length) return
  const tail = gated ? theme.dim(` — --fail-on is set, so the ${subject} exits non-zero`) : ""
  const unchecked = "what it checks is unchecked, not clean"
  print()
  // One lens: a single line, so the audit's last line names the lens and its reason itself.
  if (reports.length === 1) {
    for (const r of reports) {
      print(
        `  ${glyph.bad} ${theme.bad(`1 lens could not run — ${r.title}: ${r.reason ?? "unknown"}; ${unchecked}`)}${tail}`,
      )
    }
    return
  }
  for (const r of reports) {
    print(`       ${theme.bad(`could not run — ${r.title}: ${r.reason ?? "unknown"}`)}`)
  }
  print(
    `  ${glyph.bad} ${theme.bad(`${reports.length} lenses could not run — what they check is unchecked, not clean`)}${tail}`,
  )
}

/** The fleet sweep's last lines: every member repository's lens that could not run, and why.
 *
 * The audit's own line with the member's name beside the lens — a sweep covers many
 * repositories, and "a lens could not run" is no answer until it says whose. */
export function renderFleetCouldNotRun(
  members: { name: string; couldNotRun: Pick<LensReport, "title" | "reason">[] }[],
  gated: boolean,
): void {
  renderCouldNotRun(
    members.flatMap((m) =>
      m.couldNotRun.map((l) => ({ title: `${m.name} · ${l.title}`, reason: l.reason })),
    ),
    gated,
    "fleet sweep",
  )
}

export function renderLedgerDiff(diff: LedgerDiff): void {
  const parts: string[] = []
  if (diff.new.length) parts.push(theme.warn(`${diff.new.length} new`))
  if (diff.stillOpen.length) parts.push(`${diff.stillOpen.length} still open`)
  if (diff.regressed.length) parts.push(theme.bad(`${diff.regressed.length} regressed`))
  if (diff.resolved.length) parts.push(theme.ok(`${diff.resolved.length} resolved`))
  if (diff.dismissed.length) parts.push(theme.dim(`${diff.dismissed.length} dismissed (hidden)`))
  if (diff.accepted.length) parts.push(theme.dim(`${diff.accepted.length} accepted (hidden)`))
  // Never let "N resolved" absorb findings nobody looked at — say plainly that they are held.
  if (diff.outOfScope.length)
    parts.push(theme.dim(`${diff.outOfScope.length} held (excluded from this audit, not fixed)`))
  if (parts.length) {
    print()
    print(`  ${theme.dim("since last audit:")} ${parts.join(theme.dim(" · "))}`)
  }
}

/** One fleet-sweep table row: `name · state-age/staleAfterDays · counts by tier · Δ`. */
export interface FleetRowView {
  name: string
  /** e.g. `12/30d`, or `—` when nothing is datable. */
  age: string
  counts: { risk: number; gap: number; polish: number }
  /** e.g. `Δ +1 −2`, `Δ ±0`, `first sweep`. */
  delta: string
  /** When set, the entry was not audited — the note replaces counts, never a silent skip. */
  note?: string
  /** Lenses of this member that could not run: said in place of, or beside, its open counts. */
  unchecked?: number
}

export function renderFleetRows(rows: FleetRowView[]): void {
  if (!rows.length) {
    print(`  ${theme.dim("no entries matched — nothing swept")}`)
    return
  }
  const nameWidth = maxWidth(rows.map((r) => r.name))
  const ageWidth = maxWidth(rows.map((r) => r.age))
  // A green "clean" over a member whose lens never ran reads as examined. The audit's rule
  // (D-017), kept here per member: the counts say a lens could not run instead.
  const countStr = (r: FleetRowView) => {
    const couldNotRun = r.unchecked
      ? theme.bad(`${count(r.unchecked, "lens", "lenses")} could not run`)
      : ""
    const c = r.counts
    if (c.risk + c.gap + c.polish === 0) return couldNotRun || theme.ok("clean")
    return [
      c.risk ? theme.bad(`${c.risk} risk`) : "",
      c.gap ? theme.warn(`${c.gap} gap`) : "",
      c.polish ? theme.dim(`${c.polish} polish`) : "",
      couldNotRun,
    ]
      .filter(Boolean)
      .join(theme.dim(" · "))
  }
  const countsWidth = maxWidth(rows.filter((r) => !r.note).map(countStr))
  for (const r of rows) {
    if (r.note) {
      print(`  ${pad(theme.info(r.name), nameWidth)}  ${glyph.bad} ${theme.dim(r.note)}`)
      continue
    }
    print(
      `  ${pad(theme.info(r.name), nameWidth)}  ${pad(theme.dim(r.age), ageWidth)}  ${pad(countStr(r), countsWidth)}  ${theme.dim(r.delta)}`,
    )
  }
}

/** Honesty lines (problems bold-red, disclosures dim) shared by the fleet renderers. */
export function renderFleetNotes(problems: string[], disclosures: string[]): void {
  for (const p of problems) print(`  ${glyph.bad} ${theme.bad(p)}`)
  for (const d of disclosures) print(`  ${theme.dim(`◦ ${d}`)}`)
}

const STATUS_ORDER: LedgerStatus[] = ["regressed", "open", "accepted", "dismissed", "done"]

const STATUS_LABEL: Record<LedgerStatus, (s: string) => string> = {
  regressed: theme.bad,
  open: theme.warn,
  accepted: theme.info,
  dismissed: theme.dim,
  done: theme.ok,
}

/** What `etymd approve` is about to bless: the structural change vs the old baseline. */
export function renderBaselineDrift(drift: BaselineDrift): void {
  section("Changes since the approved baseline")
  const line = (glyphStr: string, label: string, detail: string) =>
    print(`  ${glyphStr} ${theme.dim(label)} ${detail}`)
  for (const c of drift.commands) {
    if (c.from && c.to)
      line(glyph.arrow, `${c.role} command`, `${theme.code(c.from)} → ${theme.code(c.to)}`)
    else if (c.to) line(theme.ok("+"), `${c.role} command`, theme.code(c.to))
    else if (c.from)
      line(theme.bad("−"), `${c.role} command`, `${theme.code(c.from)} ${theme.dim("(gone)")}`)
  }
  for (const a of drift.artifactsAdded) line(theme.ok("+"), "artifact", a)
  for (const a of drift.artifactsRemoved)
    line(theme.bad("−"), "artifact", `${a} ${theme.dim("(gone)")}`)
  for (const d of drift.dirsAdded) line(theme.ok("+"), "top-level", theme.info(d + "/"))
  for (const d of drift.dirsRemoved)
    line(theme.bad("−"), "top-level", `${theme.info(d + "/")} ${theme.dim("(gone)")}`)
  if (drift.context) {
    const { from, to } = drift.context
    const dw = to.totalWords - from.totalWords
    const pct = from.totalWords > 0 ? Math.round((dw / from.totalWords) * 100) : null
    const signed = (n: number) => (n >= 0 ? `+${n}` : `${n}`)
    line(
      glyph.arrow,
      "always-loaded",
      `${theme.code(`${from.totalWords}w`)} → ${theme.code(`${to.totalWords}w`)} ${theme.dim(
        `(${signed(dw)}w${pct === null ? "" : `, ${signed(pct)}%`}; ${to.files} file(s))`,
      )}`,
    )
  }
}

/** The `etymd ledger` list: every tracked finding grouped by status, newest decisions first. */
export function renderLedger(ledger: Ledger): void {
  section(`Ledger ${theme.dim(`· ${ledger.entries.length} tracked finding(s)`)}`)
  if (!ledger.entries.length) {
    print(`  ${theme.dim("empty — run `etymd audit` to record the current findings")}`)
    return
  }
  const byStatus = new Map<LedgerStatus, LedgerEntry[]>()
  for (const e of ledger.entries) {
    const list = byStatus.get(e.status) ?? []
    list.push(e)
    byStatus.set(e.status, list)
  }
  for (const status of STATUS_ORDER) {
    const entries = byStatus.get(status)
    if (!entries?.length) continue
    print()
    print(`  ${STATUS_LABEL[status](status)} ${theme.dim(`(${entries.length})`)}`)
    for (const e of entries) {
      print(`    ${theme.dim(e.tier)}  ${e.claim}`)
      print(`         ${theme.dim(e.id)}${e.reason ? theme.dim(` — “${e.reason}”`) : ""}`)
    }
  }
}
