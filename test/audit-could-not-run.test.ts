import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { run as auditCommand } from "../src/commands/audit.js"
import { lensesThatCouldNotRun } from "../src/engine/finding.js"
import { runAudit } from "../src/engine/run.js"
import { contextEconomyLens } from "../src/lenses/context-economy.js"
import { renderFindings } from "../src/ui/render.js"

afterEach(() => vi.restoreAllMocks())

/** Run a command with its terminal output captured: the printed lines, and the exit status. */
async function capture(fn: () => Promise<void>): Promise<{ lines: string[]; exit: number }> {
  const out: string[] = []
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out.push(String(chunk))
    return true
  })
  const before = process.exitCode
  process.exitCode = 0
  try {
    await fn()
    return {
      lines: out
        .join("")
        .split("\n")
        .filter((l) => l.trim() !== ""),
      exit: process.exitCode,
    }
  } finally {
    spy.mockRestore()
    process.exitCode = before
  }
}

/**
 * The defect this pins: a lens that could not run was visible only as a ring on its own
 * coverage line, while the summary read "no findings" and `--fail-on` exited 0 — a green gate
 * over a tree no lens had looked at. A tree that is not a git repository makes the comment lens
 * the honest "could not run"; nothing else in an empty directory fails the `risk` tier.
 */
describe("a lens that could not run", () => {
  async function plainDirectory(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), "etymd-could-not-run-"))
  }

  it("is a `skipped` report, and nothing else is", async () => {
    const dir = await plainDirectory()
    try {
      const { reports, findings } = await runAudit(dir, { persistLedger: false })
      expect(lensesThatCouldNotRun(reports).map((r) => r.lens)).toEqual(["comment-truth"])
      expect(findings.some((f) => f.tier === "risk")).toBe(false)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("owns the audit's last line, and fails --fail-on", async () => {
    const dir = await plainDirectory()
    try {
      const { lines, exit } = await capture(() =>
        auditCommand({ cwd: dir, noLedger: true, failOn: "risk" }),
      )
      expect(exit).toBe(1)
      const last = lines.at(-1) ?? ""
      expect(last).toMatch(/1 lens could not run — Source comment truth: not a git repository/)
      expect(last).toContain("what it checks is unchecked, not clean")
      expect(last).toContain("--fail-on is set, so the audit exits non-zero")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("owns the last line of a report run too, without gating it", async () => {
    const dir = await plainDirectory()
    try {
      const { lines, exit } = await capture(() => auditCommand({ cwd: dir, noLedger: true }))
      expect(exit).toBe(0)
      const last = lines.at(-1) ?? ""
      expect(last).toContain("1 lens could not run — Source comment truth")
      expect(last).not.toContain("--fail-on")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("counts a lens that threw, and names every one of them above the last line", async () => {
    const dir = await plainDirectory()
    // The engine catches a lens that throws and reports it as skipped with the error for a reason.
    vi.spyOn(contextEconomyLens, "run").mockRejectedValue(new Error("cannot read the budgets"))
    try {
      const { lines, exit } = await capture(() =>
        auditCommand({ cwd: dir, noLedger: true, failOn: "risk" }),
      )
      expect(exit).toBe(1)
      expect(lines.at(-1) ?? "").toMatch(/2 lenses could not run — what they check is unchecked/)
      expect(lines.join("\n")).toContain("could not run — Context economy: cannot read the budgets")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("replaces the all-clear summary when there are no findings", async () => {
    const { lines } = await capture(() => Promise.resolve(renderFindings([], 1)))
    const [line = ""] = lines
    expect(line).toContain("no findings in what was examined — 1 lens could not run")
    expect(line).not.toContain("everything examined holds up")
  })
})
