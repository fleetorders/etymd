import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { applyFiles } from "../src/core/apply.js"
import {
  baselineCarriesMachinePath,
  readBaseline,
  writeBaseline,
  type Baseline,
} from "../src/core/facts.js"
import { scanProject } from "../src/core/scan.js"
import { git } from "../src/core/util.js"
import { run as runInit } from "../src/commands/init.js"
import { runAudit } from "../src/engine/run.js"
import { rankFindings, type Finding } from "../src/engine/finding.js"
import { instructionTruthLens } from "../src/lenses/instruction-truth/lens.js"
import {
  reconcileLedger,
  resolveEntry,
  visibleFindings,
  writeLedger,
  type Ledger,
} from "../src/engine/ledger.js"

function f(id: string, tier: Finding["tier"] = "gap", effort: Finding["effort"] = "M"): Finding {
  return {
    id,
    lens: id.split("/")[0] ?? "test",
    tier,
    claim: id,
    evidence: ["x"],
    why: "because",
    effort,
    confidence: "high",
  }
}

describe("rankFindings", () => {
  it("orders risk before gap before polish, cheapest first within a tier", () => {
    const ranked = rankFindings([
      f("a/1", "polish", "S"),
      f("a/2", "risk", "L"),
      f("a/3", "gap", "S"),
      f("a/4", "gap", "L"),
    ])
    expect(ranked.map((x) => x.id)).toEqual(["a/2", "a/3", "a/4", "a/1"])
  })
})

describe("reconcileLedger", () => {
  const empty: Ledger = { version: 1, entries: [] }

  it("new findings open; disappeared findings resolve; done reappearing regresses", () => {
    const first = reconcileLedger(empty, [f("l/a"), f("l/b")], "2026-01-01")
    expect(first.diff.new.map((x) => x.id)).toEqual(["l/a", "l/b"])

    // l/a disappears (fixed); l/b persists.
    const second = reconcileLedger(first.ledger, [f("l/b")], "2026-01-02")
    expect(second.diff.resolved.map((e) => e.id)).toEqual(["l/a"])
    expect(second.diff.stillOpen.map((x) => x.id)).toEqual(["l/b"])
    expect(second.ledger.entries.find((e) => e.id === "l/a")?.status).toBe("done")

    // l/a comes back — that is a regression, not a new finding.
    const third = reconcileLedger(second.ledger, [f("l/a"), f("l/b")], "2026-01-03")
    expect(third.diff.regressed.map((x) => x.id)).toEqual(["l/a"])
    expect(third.ledger.entries.find((e) => e.id === "l/a")?.status).toBe("regressed")
  })

  it("a class-qualified outOfScope key holds one class of a file's findings, not the file", () => {
    // The failure being fixed: a marker-less decisions file stopped running its field
    // checks, and the ledger resolved their tracked findings as fixed while the fields
    // were still absent and the audit reported the checks as skipped. The lens holds
    // exactly those classes with `class:file` keys — the id checks, which did run on the
    // same file, still resolve, and a later run whose checks really ran resolves the held
    // one too.
    const first = reconcileLedger(
      empty,
      [
        f("state-freshness/id-order:DECISIONS.md:D-500"),
        f("state-freshness/scope-missing:DECISIONS.md:D-501"),
      ],
      "2026-01-01",
    )
    // The disorder is fixed (finding gone); the field checks did not run this time.
    const second = reconcileLedger(
      first.ledger,
      [f("state-freshness/scope-missing:DECISIONS.md:D-501")],
      "2026-01-02",
      ["id-order:DECISIONS.md"],
    )
    expect(second.diff.resolved).toEqual([])
    expect(second.diff.outOfScope.map((e) => e.id)).toEqual([
      "state-freshness/id-order:DECISIONS.md:D-500",
    ])
    expect(second.diff.stillOpen.map((x) => x.id)).toEqual([
      "state-freshness/scope-missing:DECISIONS.md:D-501",
    ])
    expect(
      second.ledger.entries.find((e) => e.id === "state-freshness/id-order:DECISIONS.md:D-500")
        ?.status,
    ).toBe("open")
    // The held class was genuinely fixed by the next run that examined it — held, then
    // resolved, never silently.
    const third = reconcileLedger(second.ledger, [], "2026-01-03")
    expect(third.diff.resolved.map((e) => e.id)).toEqual([
      "state-freshness/scope-missing:DECISIONS.md:D-501",
      "state-freshness/id-order:DECISIONS.md:D-500",
    ])
  })

  it("a lens that could not run leaves the findings it filed before as they were", () => {
    // The failure being fixed: a lens that could not run reports no findings, and the ledger
    // read that silence as every one of its findings fixed — in a run that says a check did
    // not run.
    const first = reconcileLedger(
      empty,
      [f("comment-truth/stale-cite:src/a.ts"), f("instruction-truth/stale-path:README.md")],
      "2026-01-01",
    )
    const accepted = {
      ...first.ledger,
      entries: first.ledger.entries.map((e) =>
        e.id === "comment-truth/stale-cite:src/a.ts" ? { ...e, status: "accepted" as const } : e,
      ),
    }
    const second = reconcileLedger(accepted, [], "2026-01-02", [], ["comment-truth"])
    expect(second.diff.outOfScope.map((e) => e.id)).toEqual(["comment-truth/stale-cite:src/a.ts"])
    expect(second.diff.resolved.map((e) => e.id)).toEqual([
      "instruction-truth/stale-path:README.md",
    ])
    expect(second.ledger.entries.map((e) => [e.id, e.status, e.lastSeen])).toEqual([
      ["comment-truth/stale-cite:src/a.ts", "accepted", "2026-01-01"],
      ["instruction-truth/stale-path:README.md", "done", "2026-01-02"],
    ])
    // Held, then resolved by a run that examined it — never silently.
    const third = reconcileLedger(second.ledger, [], "2026-01-03")
    expect(third.diff.resolved.map((e) => e.id)).toEqual(["comment-truth/stale-cite:src/a.ts"])
  })

  it("a detail that mentions an excluded path is not that file's finding", () => {
    // The failure being fixed: the outOfScope matcher read the finding id as a plain
    // substring, so an exclusion held open any finding whose DETAIL merely mentioned the
    // excluded path — a run that examined the file and resolved the finding still reported
    // it as unexamined. The id's file field is matched exactly now, so only the excluded
    // file's own findings are held.
    const first = reconcileLedger(empty, [
      f("instruction-truth/stale-path:README.md:docs/decisions.md"),
      f("instruction-truth/stale-path:docs/decisions.md:upstream/gone.ts"),
    ])
    const second = reconcileLedger(first.ledger, [], "2026-01-02", ["docs/decisions.md"])
    expect(second.diff.resolved.map((e) => e.id)).toEqual([
      "instruction-truth/stale-path:README.md:docs/decisions.md",
    ])
    expect(second.diff.outOfScope.map((e) => e.id)).toEqual([
      "instruction-truth/stale-path:docs/decisions.md:upstream/gone.ts",
    ])
  })

  it("dismissed findings never resurface in the visible set", () => {
    const withDismissed: Ledger = {
      version: 1,
      entries: [
        {
          id: "l/x",
          status: "dismissed",
          tier: "gap",
          claim: "x",
          reason: "accepted trade-off",
          firstSeen: "t",
          lastSeen: "t",
        },
      ],
    }
    const fresh = [f("l/x"), f("l/y")]
    expect(visibleFindings(fresh, withDismissed).map((x) => x.id)).toEqual(["l/y"])
    const { ledger, diff } = reconcileLedger(withDismissed, fresh)
    expect(diff.dismissed.map((x) => x.id)).toEqual(["l/x"])
    expect(ledger.entries.find((e) => e.id === "l/x")?.status).toBe("dismissed")
    expect(ledger.entries.find((e) => e.id === "l/x")?.reason).toBe("accepted trade-off")
  })

  it("accepted findings are hidden and bucketed, not re-nagged as open", () => {
    const withAccepted: Ledger = {
      version: 1,
      entries: [
        {
          id: "l/x",
          status: "accepted",
          tier: "gap",
          claim: "x",
          firstSeen: "t",
          lastSeen: "t",
        },
      ],
    }
    const fresh = [f("l/x"), f("l/y")]
    expect(visibleFindings(fresh, withAccepted).map((x) => x.id)).toEqual(["l/y"])
    const { ledger, diff } = reconcileLedger(withAccepted, fresh)
    expect(diff.accepted.map((x) => x.id)).toEqual(["l/x"])
    expect(diff.stillOpen.map((x) => x.id)).toEqual([])
    expect(ledger.entries.find((e) => e.id === "l/x")?.status).toBe("accepted")
  })

  it("an accepted finding that disappears is counted resolved", () => {
    const withAccepted: Ledger = {
      version: 1,
      entries: [
        { id: "l/x", status: "accepted", tier: "gap", claim: "x", firstSeen: "t", lastSeen: "t" },
      ],
    }
    const { diff, ledger } = reconcileLedger(withAccepted, [], "2026-02-02")
    expect(diff.resolved.map((e) => e.id)).toEqual(["l/x"])
    expect(ledger.entries.find((e) => e.id === "l/x")?.status).toBe("done")
  })

  // The qualified-skip shape: a once-local ref becomes qualified, the finding stops firing,
  // and the next run must close its entry — an open claim that no longer holds is a stale
  // one. While the finding fires, the entry's checkedAgainst stays refreshed.
  it("records checkedAgainst on the entry, refreshes it while the finding fires, closes it when the claim stops", () => {
    const dead: Finding = {
      ...f("comment-truth/dead-decision-ref:scripts/a.sh:D-014"),
      checkedAgainst: ["docs/decisions.md"],
    }
    const first = reconcileLedger(empty, [dead], "2026-01-01")
    expect(first.ledger.entries[0]?.checkedAgainst).toEqual(["docs/decisions.md"])

    // Still firing on a re-run: the scope refreshes alongside the claim.
    const moved = { ...dead, checkedAgainst: ["docs/decisions.md", "AGENTS.md"] }
    const second = reconcileLedger(first.ledger, [moved], "2026-01-02")
    expect(second.diff.stillOpen.map((x) => x.id)).toEqual([dead.id])
    expect(second.ledger.entries[0]?.checkedAgainst).toEqual(["docs/decisions.md", "AGENTS.md"])

    // The cite is qualified away: no finding, so the entry resolves — not `open` forever.
    const third = reconcileLedger(second.ledger, [], "2026-01-03")
    expect(third.diff.resolved.map((e) => e.id)).toEqual([dead.id])
    expect(third.ledger.entries.find((e) => e.id === dead.id)?.status).toBe("done")
  })
})

describe("resolveEntry", () => {
  const base: Ledger = {
    version: 1,
    entries: [
      { id: "l/x", status: "open", tier: "gap", claim: "x", firstSeen: "t", lastSeen: "t" },
    ],
  }

  it("dismiss sets status + reason; accept sets status and keeps a prior reason", () => {
    const dismissed = resolveEntry(base, "l/x", "dismissed", "false alarm", "2026-03-03")
    expect(dismissed.entry?.status).toBe("dismissed")
    expect(dismissed.entry?.reason).toBe("false alarm")

    const accepted = resolveEntry(dismissed.ledger, "l/x", "accepted", undefined, "2026-03-04")
    expect(accepted.entry?.status).toBe("accepted")
    // No new reason supplied → the prior one survives rather than being wiped.
    expect(accepted.entry?.reason).toBe("false alarm")
  })

  it("returns entry:null for an id that is not in the ledger", () => {
    const { entry, ledger } = resolveEntry(base, "l/nope", "accepted", undefined)
    expect(entry).toBeNull()
    expect(ledger).toBe(base)
  })
})

describe("applyFiles", () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-apply-"))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("skips existing files unless named in overwrite; chmods executables; mkdirs deep paths", async () => {
    await fs.writeFile(path.join(dir, "KEEP.md"), "mine\n", "utf8")
    const files = [
      { path: "KEEP.md", contents: "generated\n", exists: true, label: "keep" },
      { path: "deep/dir/NEW.md", contents: "new\n", exists: false, label: "new" },
      {
        path: "hooks/pre-push",
        contents: "#!/bin/sh\n",
        exists: false,
        executable: true,
        label: "hook",
      },
    ]
    const result = await applyFiles(dir, files)
    expect(result.skipped).toEqual(["KEEP.md"])
    expect(result.written.sort()).toEqual(["deep/dir/NEW.md", "hooks/pre-push"])
    expect(await fs.readFile(path.join(dir, "KEEP.md"), "utf8")).toBe("mine\n")
    const mode = (await fs.stat(path.join(dir, "hooks/pre-push"))).mode & 0o111
    expect(mode).not.toBe(0)

    const again = await applyFiles(dir, files, new Set(["KEEP.md"]))
    expect(again.written).toContain("KEEP.md")
    expect(await fs.readFile(path.join(dir, "KEEP.md"), "utf8")).toBe("generated\n")
  })
})

describe("init approves the repo it leaves behind, not the one it found", () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-init-"))
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "onboarded", scripts: { test: "vitest run" } }),
      "utf8",
    )
    await git(dir, ["init"])
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("baselines the scaffold it just wrote, so a later deletion still reads as drift", async () => {
    // The scaffold is opt-in — the flag is what makes init write a contract here, and the
    // baseline must still reflect the repo init LEAVES BEHIND.
    await runInit({ cwd: dir, yes: true, withAgents: true })

    const baseline = await readBaseline(dir)
    const contract = baseline?.facts.artifacts.find((a) => a.id === "agents")
    // Baselining the pre-scaffold scan would record AGENTS.md as absent — and its later removal
    // would then be invisible to the drift check, which is the baseline's whole job.
    expect(contract?.exists).toBe(true)
    expect(await fs.readFile(path.join(dir, "AGENTS.md"), "utf8")).toContain("AGENTS.md")
  })
})

describe("the committed baseline carries no machine path", () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-baseline-"))
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "pub" }), "utf8")
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  async function freshBaseline(): Promise<Baseline> {
    const facts = await scanProject(dir)
    // The scan legitimately holds the absolute root; it is the WRITE that must elide it.
    expect(path.isAbsolute(facts.root)).toBe(true)
    return {
      packVersion: "2",
      etymdVersion: "0.0.1",
      approvedAt: new Date().toISOString(),
      profile: "solo",
      facts,
    }
  }

  it("elides the absolute scan root on write", async () => {
    await writeBaseline(dir, await freshBaseline())
    const written = await readBaseline(dir)
    // A committed file must never publish the approver's username or directory layout.
    expect(written?.facts.root).toBe(".")
    expect(JSON.stringify(written)).not.toContain(os.tmpdir())
    expect(baselineCarriesMachinePath(written as Baseline)).toBe(false)
  })

  it("tells the holder of an older baseline that their committed file leaks a path", async () => {
    const stale = await freshBaseline()
    await fs.mkdir(path.join(dir, ".etymd"), { recursive: true })
    // Written the way pre-fix etymd wrote it: root left absolute.
    await fs.writeFile(
      path.join(dir, ".etymd", "baseline.json"),
      JSON.stringify(stale, null, 2),
      "utf8",
    )
    const baseline = await readBaseline(dir)
    expect(baselineCarriesMachinePath(baseline as Baseline)).toBe(true)

    const facts = await scanProject(dir)
    const report = await instructionTruthLens.run({ root: dir, facts, profile: "solo", baseline })
    expect(report.disclosures.some((d) => d.includes("absolute machine path"))).toBe(true)
    expect(report.disclosures.some((d) => d.includes("etymd approve"))).toBe(true)
  })

  it("says nothing when the baseline is already clean", async () => {
    await writeBaseline(dir, await freshBaseline())
    const baseline = await readBaseline(dir)
    const facts = await scanProject(dir)
    const report = await instructionTruthLens.run({ root: dir, facts, profile: "solo", baseline })
    expect(report.disclosures.some((d) => d.includes("absolute machine path"))).toBe(false)
  })
})

describe("a read-only root is never written, even through a symlinked .etymd", () => {
  let dir: string
  let outside: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-ror-"))
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-ror-out-"))
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "scratched", private: true }),
      "utf8",
    )
    // The entry that turns a cache write into an escape: .etymd exists (so the engine's
    // cache condition fires under --no-ledger) but points outside the audited root.
    await fs.symlink(outside, path.join(dir, ".etymd"))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
  })

  it("PINNED: --no-ledger alone still writes the scan cache through the symlink — the hazard this contract exists for", async () => {
    // Documents the uncovered behavior, not a promise: --no-ledger spares the LEDGER, and the
    // cache write follows the entry wherever it points. This arm is the falsifier for the
    // next: the same run with readOnlyRoot must leave the target empty.
    await runAudit(dir, { persistLedger: false })
    await fs.access(path.join(outside, "cache", "facts.json"))
  })

  it("PINNED: readOnlyRoot writes nothing — the target of the link gains no file", async () => {
    await runAudit(dir, { persistLedger: false, readOnlyRoot: true })
    expect(await fs.readdir(outside)).toEqual([])
  })
})

describe("the written ledger describes its own format", () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-fmt-"))
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "stamped", private: true }),
      "utf8",
    )
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("a fresh audit run writes a ledger.json whose own bytes name the grammar and the closing rule", async () => {
    await runAudit(dir) // full run: every lens, no filters — the only run that persists
    const raw = await fs.readFile(path.join(dir, ".etymd", "ledger.json"), "utf8")
    // The legend precedes the rows it explains, so a fresh reader cannot miss it.
    expect(raw.indexOf('"format"')).toBeLessThan(raw.indexOf('"entries"'))
    const stamp = JSON.parse(raw).format
    // What a hand-written beside-it README had to carry: what the file is, the row shape,
    // the vocabularies, and what closing a row requires — derivable from the file alone.
    expect(stamp.file).toMatch(/etymd audit/)
    expect(stamp.file).toMatch(/schema version 1/)
    expect(stamp.file).toMatch(/cache\//)
    expect(stamp.row).toMatch(/<lens>\/<class>:<file>/)
    expect(stamp.row).toMatch(/checkedAgainst/)
    expect(stamp.tier).toContain("risk")
    expect(stamp.tier).toContain("gap")
    expect(stamp.tier).toContain("polish")
    expect(stamp.status).toContain("open")
    expect(stamp.status).toContain("regressed")
    expect(stamp.lifecycle).toMatch(/done/)
    expect(stamp.lifecycle).toMatch(/regressed/)
  })

  it("a stale or foreign format stamp is refreshed, not preserved", async () => {
    await fs.mkdir(path.join(dir, ".etymd"), { recursive: true })
    // Written the way a pre-stamp or hand-edited file looks: a format field that no
    // longer describes the grammar this run writes.
    await fs.writeFile(
      path.join(dir, ".etymd", "ledger.json"),
      JSON.stringify({ version: 1, format: { file: "hand-written note" }, entries: [] }),
      "utf8",
    )
    await runAudit(dir)
    const stamp = JSON.parse(
      await fs.readFile(path.join(dir, ".etymd", "ledger.json"), "utf8"),
    ).format
    expect(stamp.file).not.toBe("hand-written note")
    expect(stamp.row).toMatch(/<lens>\/<class>:<file>/)
  })

  it("writeLedger alone stamps, so every write path carries it", async () => {
    const { ledger } = reconcileLedger({ version: 1, entries: [] }, [f("l/a")], "2026-01-01")
    await writeLedger(dir, ledger)
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, ".etymd", "ledger.json"), "utf8"))
    expect(onDisk.format.lifecycle).toMatch(/done/)
    expect(onDisk.entries.map((e: { id: string }) => e.id)).toEqual(["l/a"])
  })
})
