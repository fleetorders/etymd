import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readConfig } from "../src/core/config.js"
import { scanProject } from "../src/core/scan.js"
import type { LensContext } from "../src/engine/finding.js"
import { normaliseDecisionOrder, stateFreshnessLens } from "../src/lenses/state-freshness.js"
import { run as runAuditCommand } from "../src/commands/audit.js"

const pExecFile = promisify(execFile)

// Synthetic fixtures only — invented file contents, no real project vocabulary.
const MARKER = "<!-- decisions-format: 1 -->"

let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-freshness-"))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(rel: string, contents: string) {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, contents, "utf8")
}

/** git with a pinned identity + committer date — freshness facts are committer-date facts. */
async function gitAt(date: string | null, args: string[]) {
  await pExecFile("git", args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
  })
}

async function commitAll(message: string, date: string) {
  await gitAt(null, ["add", "-A"])
  await gitAt(date, ["commit", "-q", "--no-verify", "-m", message])
}

async function ctx(): Promise<LensContext> {
  const facts = await scanProject(dir)
  return { root: dir, facts, profile: "solo", baseline: null, config: await readConfig(dir) }
}

describe("state-freshness — relative staleness", () => {
  it("PINNED: a dormant repo produces zero findings — old state is current state", async () => {
    await gitAt(null, ["init", "-q"])
    await write("src/a.ts", "export {}\n")
    await commitAll("code", "2025-11-01T10:00:00Z")
    await write("PROJECT_CONTEXT.md", "# state\n\ncurrent work: none\n")
    await commitAll("state", "2026-01-01T10:00:00Z")

    const report = await stateFreshnessLens.run(await ctx())
    // The state file is months old, but nothing moved past it — staleness is relative.
    expect(report.findings).toEqual([])
    expect(report.status).toBe("ran")
  })

  it("PINNED: state fresher than the threshold, then a year of dormancy — still zero findings", async () => {
    // The strongest dormant case: the state trails the last code commit by LESS than the
    // threshold, and the repo then sleeps for over a year. A wall-clock lens would flag this
    // (the doc is ~13 months old); the relative clock must not.
    await gitAt(null, ["init", "-q"])
    await write("PROJECT_CONTEXT.md", "# state\n\ncurrent work: alpha\n")
    await commitAll("state", "2025-07-01T10:00:00Z")
    await write("src/a.ts", "export {}\n")
    await commitAll("code", "2025-07-15T10:00:00Z") // 14 days later — under the 30-day window

    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
  })

  it("treats a tracked state file with uncommitted edits as fresh-now, disclosed", async () => {
    // The refresh is on disk, not yet committed (e.g. an audit inside a pre-commit gate) —
    // dating it by its last commit would flag the exact moment it was brought current.
    await gitAt(null, ["init", "-q"])
    await write("PROJECT_CONTEXT.md", "# state\n\ncurrent work: alpha\n")
    await commitAll("state", "2026-01-01T10:00:00Z")
    await write("src/a.ts", "export {}\n")
    await commitAll("code much later", "2026-07-01T10:00:00Z") // would be stale-risk
    await write("PROJECT_CONTEXT.md", "# state\n\njust refreshed, not yet committed\n")

    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
    expect(
      report.disclosures.some((d) => d.includes("PROJECT_CONTEXT.md") && d.includes("uncommitted")),
    ).toBe(true)
  })

  it("flags state the repo moved past (gap), with committer dates as evidence", async () => {
    await gitAt(null, ["init", "-q"])
    await write("PROJECT_CONTEXT.md", "# state\n\ncurrent work: alpha\n")
    await commitAll("state", "2026-01-01T10:00:00Z")
    await write("src/a.ts", "export {}\n")
    await commitAll("code moved on", "2026-03-01T10:00:00Z")

    const report = await stateFreshnessLens.run(await ctx())
    const stale = report.findings.find(
      (f) => f.id === "state-freshness/stale-state:PROJECT_CONTEXT.md",
    )
    expect(stale).toBeDefined()
    expect(stale?.tier).toBe("gap")
    expect(stale?.evidence.join(" ")).toContain("repo last commit")
  })

  it("escalates to risk past 3x the threshold with continued traffic", async () => {
    await gitAt(null, ["init", "-q"])
    await write("PROJECT_CONTEXT.md", "# state\n\ncurrent work: alpha\n")
    await commitAll("state", "2026-01-01T10:00:00Z")
    await write("src/a.ts", "export {}\n")
    await commitAll("code much later", "2026-07-01T10:00:00Z")

    const report = await stateFreshnessLens.run(await ctx())
    const stale = report.findings.find(
      (f) => f.id === "state-freshness/stale-state:PROJECT_CONTEXT.md",
    )
    expect(stale?.tier).toBe("risk")
  })

  it("honors a staleAfterDays override from .etymd/config.json", async () => {
    await gitAt(null, ["init", "-q"])
    await write("PROJECT_CONTEXT.md", "# state\n\ncurrent work: alpha\n")
    await commitAll("state", "2026-01-01T10:00:00Z")
    await write("src/a.ts", "export {}\n")
    await commitAll("code moved on", "2026-03-01T10:00:00Z")
    await write(".etymd/config.json", JSON.stringify({ state: { staleAfterDays: 365 } }))

    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
    expect(report.disclosures.some((d) => d.includes("staleAfterDays 365"))).toBe(true)
    expect(report.disclosures.some((d) => d.includes("set in"))).toBe(true)
  })

  it("discloses an untracked state file instead of flagging it", async () => {
    await gitAt(null, ["init", "-q"])
    await write("src/a.ts", "export {}\n")
    await commitAll("code", "2026-03-01T10:00:00Z")
    // Present on disk, never committed — git cannot vouch for any date.
    await write("PROJECT_CONTEXT.md", "# state\n\nnever committed\n")

    const facts = await scanProject(dir)
    expect(facts.freshness?.unverifiable).toEqual([
      { path: "PROJECT_CONTEXT.md", reason: "untracked — never committed" },
    ])

    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
    expect(
      report.disclosures.some((d) => d.includes("PROJECT_CONTEXT.md") && d.includes("untracked")),
    ).toBe(true)
  })
})

describe("state-freshness — char budget", () => {
  it("flags a state file over the default 9500-char budget", async () => {
    await write("PROJECT_CONTEXT.md", `# state\n\n${"x".repeat(9600)}\n`)

    const report = await stateFreshnessLens.run(await ctx())
    const over = report.findings.find(
      (f) => f.id === "state-freshness/state-over-budget:PROJECT_CONTEXT.md",
    )
    expect(over).toBeDefined()
    expect(over?.tier).toBe("gap")
    expect(over?.why).toContain("10,000")
  })
})

describe("state-freshness — decisions format (marker-gated, forward-only)", () => {
  it("flags a missing Scope: field only when the file carries the format marker", async () => {
    const entry = "## D-001 — 2026-01-05 — pick one queue library\n\nDecision: keep the first.\n"
    await write("DECISIONS.md", `# Decisions\n${MARKER}\n\n${entry}`)
    const flagged = await stateFreshnessLens.run(await ctx())
    expect(flagged.findings.map((f) => f.id)).toEqual([
      "state-freshness/scope-missing:DECISIONS.md:D-001",
    ])

    await write("DECISIONS.md", `# Decisions\n\n${entry}`)
    const skipped = await stateFreshnessLens.run(await ctx())
    expect(skipped.findings).toEqual([])
    expect(skipped.disclosures.some((d) => d.includes("format checks skipped"))).toBe(true)
    // Not out of scope: the id-sequence checks DID examine this file — only the format
    // checks skipped — so its findings may resolve in the ledger (a --fix that reorders it
    // reports them resolved, not held as unexamined).
    expect(skipped.outOfScope ?? []).not.toContain("DECISIONS.md")
  })

  it("flags a duplicate D-NNN id with a rename action", async () => {
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        MARKER,
        "",
        "## D-001 — 2026-01-05 — first\n\nScope: repo.",
        "## D-002 — 2026-01-06 — second\n\nScope: repo.",
        "## D-002 — 2026-01-07 — collided append\n\nScope: repo.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    const dupe = report.findings.find(
      (f) => f.id === "state-freshness/duplicate-id:DECISIONS.md:D-002",
    )
    expect(dupe).toBeDefined()
    expect(dupe?.tier).toBe("gap")
    expect(dupe?.action).toContain("Rename")
    expect(dupe?.action).toContain("D-003")
  })

  it("flags duplicate ids even WITHOUT the marker — an append race is not a format opinion", async () => {
    // Id-sequence checks are deliberately not marker-gated: a duplicated D-NNN in a legacy
    // file breaks the file's own convention, and self-healing must reach it.
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "",
        "## D-001 — 2026-01-05 — first\n\nDecision: keep.",
        "## D-001 — 2026-01-06 — collided append\n\nDecision: keep.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/duplicate-id:DECISIONS.md:D-001",
    ])
    // Scope-missing did NOT fire (format checks stay marker-gated), and the skip is disclosed.
    expect(report.disclosures.some((d) => d.includes("id-sequence checks still ran"))).toBe(true)
    // The file was examined (id checks ran) — not filed as out of scope.
    expect(report.outOfScope ?? []).not.toContain("DECISIONS.md")
  })

  it("PINNED: a marker with no fields= behaves exactly as before — the attribute is an extension", async () => {
    await write(
      "DECISIONS.md",
      `# Decisions\n${MARKER}\n\n## D-001 — 2026-01-05 — pick a queue\n\nScope: repo.\n`,
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
  })

  it("a marker mentioned in inline code is not an opt-in", async () => {
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "",
        "## D-001 — 2026-01-05 — the format",
        "",
        "A file opts in with `<!-- decisions-format: 1 -->` on a line of its own.",
        "",
        "## D-002 — 2026-01-06 — second, with no Scope line",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
  })

  it("checks fields the file declared, on every entry, and passes when they are present", async () => {
    // Invented field names: etymd ships no vocabulary here, it checks what the file asked for.
    const declaring = "<!-- decisions-format: 1 fields=Owner,Rollback -->"
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        declaring,
        "",
        "## D-001 — 2026-01-05 — first\n\nScope: repo. **Owner:** ada. Rollback: revert the commit.",
        "## D-002 — 2026-01-06 — second\n\nScope: repo. Owner: grace.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    // D-001 declares both and is silent; only D-002's missing Rollback is flagged.
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/field-missing:DECISIONS.md:D-002:Rollback",
    ])
    expect(report.findings[0]?.tier).toBe("gap")
    expect(report.findings[0]?.action).toContain("Rollback")
    expect(report.disclosures.some((d) => d.includes("Owner, Rollback"))).toBe(true)
  })

  it("PINNED: a mid-file marker binds only the entries at or after it — position is the gate", async () => {
    // An append-only ledger that declares new required fields mid-life cannot backfill the
    // entries already written above the marker; flagging them would demand the impossible.
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "",
        "## D-001 — 2026-01-05 — before the declaration\n\nDecision: no fields at all here.",
        "## D-002 — 2026-01-06 — also before\n\nDecision: still nothing.",
        "",
        "<!-- decisions-format: 1 fields=Owner,Rollback -->",
        "",
        "## D-003 — 2026-01-07 — first bound entry\n\nScope: repo. Owner: ada. Rollback: revert.",
        "## D-004 — 2026-01-08 — bound and short\n\nScope: repo. Owner: grace.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    // Only D-004's missing Rollback: D-001/D-002 lack Owner, Rollback AND the built-in Scope,
    // and produce nothing — the built-in check shares the loop and shares the position gate.
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/field-missing:DECISIONS.md:D-004:Rollback",
    ])
    // Exempt entries are unchecked, not clean — and the lens says so, naming the range.
    expect(
      report.disclosures.some(
        (d) => d.includes("2 entries precede the format marker") && d.includes("D-001…D-002"),
      ),
    ).toBe(true)
  })

  it("PINNED: a marker at the top of the file still governs every entry", async () => {
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "<!-- decisions-format: 1 fields=Owner -->",
        "",
        "## D-001 — 2026-01-05 — first\n\nDecision: no owner, no scope.",
        "## D-002 — 2026-01-06 — second\n\nScope: repo. Owner: ada.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.map((f) => f.id).sort()).toEqual([
      "state-freshness/field-missing:DECISIONS.md:D-001:Owner",
      "state-freshness/scope-missing:DECISIONS.md:D-001",
    ])
    expect(report.disclosures.some((d) => d.includes("precede the format marker"))).toBe(false)
  })

  it("still flags a past Revisit date above the marker — the entry made that promise itself", async () => {
    // Position exempts entries from fields they never declared; it does not retire a date the
    // entry wrote down. Revisit fires only where the field is already present.
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "",
        "## D-001 — 2026-01-05 — legacy\n\nDecision: keep. Revisit: 2025-02-01",
        "",
        "<!-- decisions-format: 1 fields=Owner -->",
        "",
        "## D-002 — 2026-01-06 — bound\n\nScope: repo. Owner: ada.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/revisit-due:DECISIONS.md:D-001",
    ])
  })

  it("leaves pre-marker records alone — declared fields are forward-only too", async () => {
    await write(
      "DECISIONS.md",
      "# Decisions\n\n## D-001 — 2026-01-05 — legacy\n\nDecision: keep the first.\n",
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
    // No marker: format checks skipped by disclosure — but the file stays in scope, its
    // id-sequence findings examinable and resolvable.
    expect(report.disclosures.some((d) => d.includes("format checks skipped"))).toBe(true)
    expect(report.outOfScope ?? []).not.toContain("DECISIONS.md")
  })

  it("discloses an unusable declared field instead of silently dropping it", async () => {
    // A file that believes it declared a field, audited quietly without it, would read as clean.
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "<!-- decisions-format: 1 fields=Owner,bad(name) -->",
        "",
        "## D-001 — 2026-01-05 — first\n\nScope: repo. Owner: ada.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
    expect(
      report.disclosures.some((d) => d.includes("bad(name)") && d.includes("not checked")),
    ).toBe(true)
  })

  it("does not double-flag a redeclared built-in, and discloses an unknown format version", async () => {
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        "<!-- decisions-format: 9 fields=Scope -->",
        "",
        "## D-001 — 2026-01-05 — first\n\nDecision: no scope line here.",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    // One finding, from the native Scope check — not a second from the redeclaration.
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/scope-missing:DECISIONS.md:D-001",
    ])
    expect(report.disclosures.some((d) => d.includes("version 9"))).toBe(true)
  })

  it("flags a past Revisit date as due review debt; future dates stay quiet", async () => {
    await write(
      "DECISIONS.md",
      [
        "# Decisions",
        MARKER,
        "",
        "## D-001 — 2026-01-05 — retry budget\n\nScope: repo. Revisit: 2025-02-01",
        "## D-002 — 2026-01-06 — cache policy\n\nScope: repo. Revisit: 2999-01-01",
        "",
      ].join("\n"),
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/revisit-due:DECISIONS.md:D-001",
    ])
    expect(report.findings[0]?.why).toContain("Review debt is due")
  })
})

describe("state-freshness — ADR conventions are recognized as decisions artifacts", () => {
  it("recognizes a docs/adr directory and dates it as a decisions artifact", async () => {
    await gitAt(null, ["init", "-q"])
    await write("docs/adr/0001-use-one-database.md", "# 1. Use one database\n\nAccepted.\n")
    await commitAll("adr", "2026-01-01T10:00:00Z")

    const facts = await scanProject(dir)
    const adr = facts.artifacts.find((a) => a.id === "adr-dir")
    expect(adr?.exists).toBe(true)
    expect(adr?.kind).toBe("decisions")
    expect(facts.freshness?.artifacts.some((f) => f.path === "docs/adr")).toBe(true)

    // Decisions are exempt from age: an old ADR dir in a moving repo is history, not a defect.
    await write("src/a.ts", "export {}\n")
    await commitAll("code much later", "2027-01-01T10:00:00Z")
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings).toEqual([])
    expect(report.disclosures.some((d) => d.includes("docs/adr"))).toBe(true)
  })

  it("recognizes a docs/decisions.md file and reads its entries", async () => {
    await write("docs/decisions.md", "# Decisions\n\n## D-001 — the first\n\nText.\n")
    const facts = await scanProject(dir)
    const doc = facts.artifacts.find((a) => a.id === "decisions-doc")
    expect(doc?.exists).toBe(true)
    expect(doc?.kind).toBe("decisions")
  })

  it("recognizes NNNN-*.md files directly under docs/", async () => {
    await write("docs/0007-switch-to-queues.md", "# 7. Switch to queues\n\nAccepted.\n")
    const facts = await scanProject(dir)
    const adr = facts.artifacts.find((a) => a.id === "adr-files")
    expect(adr?.exists).toBe(true)
    expect(adr?.kind).toBe("decisions")
  })
})

describe("state-freshness — id order and audit --fix", () => {
  const block = (n: number, title: string) =>
    `## D-${String(n).padStart(3, "0")} ${title}\n\nbody of ${n} — keeps its words\n\nScope: repo.\n`

  it("flags ids out of append order", async () => {
    await write(
      "DECISIONS.md",
      `# Decisions\n\n${block(499, "one")}${block(501, "three")}${block(500, "two")}`,
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.map((f) => f.id)).toEqual([
      "state-freshness/id-order:DECISIONS.md:D-500",
    ])
  })

  it("moves whole blocks into id order byte-exactly and reports the moves", async () => {
    const text = `# Decisions\n\n${block(499, "one")}${block(501, "three")}${block(500, "two")}${block(502, "four")}`
    const res = normaliseDecisionOrder(text)
    expect(res.kind).toBe("fixed")
    if (res.kind !== "fixed") return
    expect(res.text).toBe(
      `# Decisions\n\n${block(499, "one")}${block(500, "two")}${block(501, "three")}${block(502, "four")}`,
    )
    // Position-based report, listed in file order: 499, 501, 500, 502 — the middle pair swaps.
    expect(res.moves).toEqual([
      { id: "D-501", from: 2, to: 3 },
      { id: "D-500", from: 3, to: 2 },
    ])
    // And re-running the normaliser on its own output is a clean no-op.
    expect(normaliseDecisionOrder(res.text)).toEqual({ kind: "clean" })
  })

  it("keeps duplicate ids adjacent in file order — ordering never renames", async () => {
    const text = `# Decisions\n\n${block(5, "first five")}${block(4, "four")}${block(5, "second five")}`
    const res = normaliseDecisionOrder(text)
    expect(res.kind).toBe("fixed")
    if (res.kind !== "fixed") return
    expect(res.text).toBe(
      `# Decisions\n\n${block(4, "four")}${block(5, "first five")}${block(5, "second five")}`,
    )
  })

  it("refuses a file whose D-entries have a non-decision ## section between them", async () => {
    const text = `# Decisions\n\n${block(4, "four")}\n## Appendix\n\nnotes\n\n${block(5, "five")}`
    expect(normaliseDecisionOrder(text)).toEqual({
      kind: "refused",
      reason: expect.stringContaining("## Appendix"),
    })
  })

  it("leaves trailing non-decision sections last and still orders the entries", async () => {
    const tail = "## Appendix\n\nnotes after the last entry\n"
    const text = `# Decisions\n\n${block(3, "three")}${block(2, "two")}${tail}`
    const res = normaliseDecisionOrder(text)
    expect(res.kind).toBe("fixed")
    if (res.kind !== "fixed") return
    expect(res.text).toBe(`# Decisions\n\n${block(2, "two")}${block(3, "three")}${tail}`)
  })

  it("PINNED: audit --fix rewrites the file and the re-audit shows no id-order finding; a plain audit does not touch it", async () => {
    await gitAt(null, ["init", "-q"])
    const text = `# Decisions\n\n${block(499, "one")}${block(501, "three")}${block(500, "two")}${block(502, "four")}`
    await write("DECISIONS.md", text)
    await commitAll("decisions", "2026-11-01T10:00:00Z")

    // A plain audit reports the disorder and writes nothing.
    await runAuditCommand({ cwd: dir })
    expect(await fs.readFile(path.join(dir, "DECISIONS.md"), "utf8")).toBe(text)

    await runAuditCommand({ cwd: dir, fix: true })
    expect(await fs.readFile(path.join(dir, "DECISIONS.md"), "utf8")).toBe(
      `# Decisions\n\n${block(499, "one")}${block(500, "two")}${block(501, "three")}${block(502, "four")}`,
    )
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.filter((f) => f.id.includes("/id-order:"))).toEqual([])
  })

  it("PINNED: audit --fix refuses a read-only root instead of silently skipping the fixes", async () => {
    // The two flags contradict: --fix writes into the audited tree, --read-only-root promises
    // nothing is written into it. A silent skip would report a fix that never landed.
    await gitAt(null, ["init", "-q"])
    await write("DECISIONS.md", `# Decisions\n\n${block(501, "x")}${block(500, "y")}`)
    await expect(runAuditCommand({ cwd: dir, fix: true, readOnlyRoot: true })).rejects.toThrow(
      /--fix writes into the audited tree/,
    )
    expect(await fs.readFile(path.join(dir, "DECISIONS.md"), "utf8")).toBe(
      `# Decisions\n\n${block(501, "x")}${block(500, "y")}`,
    )
  })

  it("PINNED: a ## D-… heading inside a fenced example is not a decision — detection and repair share the fence rule", async () => {
    // The failure being fixed: headings were matched on raw `^## ` lines, so a fenced
    // sample decision counted as an entry and the repair cut the file on the fence's
    // example heading — splitting the fence and promoting the example to a real decision.
    const example = "```\n## D-099 sample\n\nan example entry, not a real one\n\n```\n"
    const text = `# Decisions\n\n${block(501, "one")}${block(500, "two")}${example}`
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.filter((f) => f.id.includes(":D-099"))).toEqual([])
    const res = normaliseDecisionOrder(text)
    expect(res.kind).toBe("fixed")
    if (res.kind !== "fixed") return
    // The example has no `## ` heading of its own, so it rides inside the block it sits in
    // (D-500's) and travels with it — whole, fence unsplit; re-parsing the result agrees.
    expect(res.text).toBe(`# Decisions\n\n${block(500, "two")}${example}${block(501, "one")}`)
    expect(normaliseDecisionOrder(res.text)).toEqual({ kind: "clean" })
  })

  it("PINNED: a last block with no final newline does not merge into the next heading when it moves", async () => {
    // The failure being fixed: the file's final block carried no trailing newline, so once
    // it moved earlier the reassembly glued its last word directly onto the next `## `
    // heading — one entry fewer on the next parse, and the disorder read as fixed.
    const noNewline = block(500, "first").replace(/\n$/, "")
    const swapped = `# Decisions\n\n${block(501, "last")}${noNewline}`
    const fixed = normaliseDecisionOrder(swapped)
    expect(fixed.kind).toBe("fixed")
    if (fixed.kind !== "fixed") return
    // D-500 moved first and is separated from D-501's heading; D-501, now final, keeps its
    // bytes exactly as the input ended.
    expect(fixed.text).toBe(`# Decisions\n\n${noNewline}\n${block(501, "last")}`)
  })

  it("PINNED: a format marker between D-entries refuses the reorder — position governs field requirements", async () => {
    // The failure being fixed: the marker rode inside a movable block, so reordering moved
    // it across entries it governed and silently exempted them from the file's declared
    // required fields — a missing-field finding cleared without the field being added.
    const text = `# Decisions\n\n${block(500, "first")}\n${MARKER}\n\n${block(499, "earlier")}`
    expect(normaliseDecisionOrder(text)).toEqual({
      kind: "refused",
      reason: expect.stringContaining("marker sits between D-entries"),
    })
    // A marker in the prelude governs every entry regardless of order — safe to reorder.
    const safe = `# Decisions\n\n${MARKER}\n\n${block(501, "one")}${block(500, "two")}`
    expect(normaliseDecisionOrder(safe).kind).toBe("fixed")
  })

  it("PINNED: an unmarked decisions file is not out of scope — its id findings may resolve", async () => {
    // The failure being fixed: the no-marker path filed the whole file as out of scope, so
    // the ledger held its id-order findings as "unexamined" forever — after --fix reordered
    // the file, the resolved set was empty while the fix demonstrably landed.
    await write("DECISIONS.md", `# Decisions\n\n${block(501, "one")}${block(500, "two")}`)
    const report = await stateFreshnessLens.run(await ctx())
    expect(report.findings.map((f) => f.id)).toContain(
      "state-freshness/id-order:DECISIONS.md:D-500",
    )
    expect(report.outOfScope ?? []).not.toContain("DECISIONS.md")
  })

  it("PINNED: audit --fix leaves a decisions symlink that resolves outside the audit root alone", async () => {
    // The failure being fixed: the fixer's read and write both followed symlinks, so a
    // checkout linking its decisions file at a shared record in another tree reordered
    // THAT tree's history. The write is confined to the audit root now.
    await gitAt(null, ["init", "-q"])
    const shared = path.join(dir, "..", "shared-decisions.md")
    await fs.writeFile(shared, `# Decisions\n\n${block(501, "one")}${block(500, "two")}`, "utf8")
    await fs.symlink(shared, path.join(dir, "DECISIONS.md"))
    await commitAll("decisions link", "2026-11-01T10:00:00Z")
    await runAuditCommand({ cwd: dir, fix: true })
    // The shared record keeps its bytes; nothing outside the audit root moved.
    expect(await fs.readFile(shared, "utf8")).toBe(
      `# Decisions\n\n${block(501, "one")}${block(500, "two")}`,
    )
  })
})
