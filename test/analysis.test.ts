import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import { mergeGateSection } from "../src/commands/gates.js"
import {
  deriveFailOn,
  derivedCommands,
  planWorkflow,
  riskReachability,
} from "../src/core/generate.js"
import { isDriftEmpty, summarizeBaselineDrift } from "../src/core/facts.js"
import type { ProjectFacts } from "../src/core/types.js"
import {
  fileOrigin,
  generateAgentsMd,
  generateCommitMsgHook,
  generatePreCommitHook,
  generatePrePushHook,
  isSafeGateCommand,
} from "../src/pack/templates.js"

export function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    etymdVersion: "0.0.0",
    packVersion: "1",
    generatedAt: new Date().toISOString(),
    root: "/tmp/demo",
    name: "demo",
    git: { isRepo: true, husky: false },
    packageManager: "pnpm",
    workspace: { kind: "none", packageGlobs: [] },
    packages: [],
    frameworks: ["React"],
    commands: {
      raw: { test: "vitest", lint: "eslint", typecheck: "tsc --noEmit" },
      test: "test",
      lint: "lint",
      typecheck: "typecheck",
    },
    ci: { system: "none", files: [] },
    publishable: false,
    publishRoute: "npm",
    hooks: {
      source: "none",
      preCommit: false,
      prePush: false,
      commitMsg: false,
      lintStaged: false,
    },
    artifacts: [
      { id: "agents", label: "AGENTS.md", path: "AGENTS.md", kind: "contract", exists: false },
      { id: "claude", label: "CLAUDE.md", path: "CLAUDE.md", kind: "adapter", exists: false },
    ],
    tree: { dirs: [{ name: "src", files: 10 }], truncated: false },
    ...overrides,
  }
}

describe("generateAgentsMd (minimal scaffold)", () => {
  it("embeds only truthful facts: Done=, map re-verify, pack version", () => {
    const md = generateAgentsMd(facts())
    expect(md).toContain("# AGENTS.md")
    expect(md).toContain("pnpm typecheck")
    expect(md).toContain("pnpm test")
    expect(md).toContain("Done =")
    expect(md).toContain("Advisory, not authoritative")
    // The stamp carries the pack version the bare comment used to, and adds provenance.
    expect(md).toContain("etymd:generated pack-v")
    // It must be a comment, not rendered text — a stamp visible in the reader's document is a
    // defect in the document.
    expect(md.trimEnd().endsWith("-->")).toBe(true)
    // The scaffold must not claim what the scan cannot know.
    expect(md).not.toContain("PROJECT_CONTEXT.md")
  })

  it("never points at package.json in a docs-only repo that has none", () => {
    // The docs-only class: no manifest, no scripts, no frameworks — the scaffold must not
    // reference a file the scan never saw.
    const md = generateAgentsMd(
      facts({
        packageManager: "unknown",
        frameworks: [],
        commands: { raw: {} },
        tree: { dirs: [], truncated: false },
      }),
    )
    expect(md).not.toContain("package.json")
    expect(md).toContain("none detected")
  })
})

describe("generatePrePushHook", () => {
  it("never wires a writing command into the correctness gate", () => {
    const f = facts({
      commands: {
        raw: {
          format: "nx format:write && eslint --fix .",
          "generate:types": "graphql-codegen",
          lint: "eslint .",
        },
        format: "format",
        lint: "lint",
      },
    })
    const hook = generatePrePushHook(f)
    expect(hook).not.toContain("format:write")
    expect(hook).not.toContain("generate:types")
    expect(hook).toContain("lint")
  })

  it("isSafeGateCommand rejects writers and accepts checks", () => {
    expect(isSafeGateCommand("prettier --check .")).toBe(true)
    expect(isSafeGateCommand("tsc --noEmit")).toBe(true)
    expect(isSafeGateCommand("prettier --write .")).toBe(false)
    expect(isSafeGateCommand("eslint --fix .")).toBe(false)
    expect(isSafeGateCommand(undefined)).toBe(false)
  })
})

describe("planWorkflow", () => {
  it("plans only what onboarding scaffolds: contract, its Claude pointer, + gates", async () => {
    const plan = await planWorkflow("/nonexistent-root", facts(), { agents: true, gates: true })
    const paths = plan.map((p) => p.path)
    expect(paths).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      ".githooks/pre-commit",
      ".githooks/commit-msg",
      ".githooks/pre-push",
      ".githooks/README.md",
    ])
    expect(plan.every((p) => p.exists === false)).toBe(true)
  })

  it("offers the publish screen only where something is actually published", async () => {
    const notPublished = await planWorkflow("/nonexistent-root", facts({ publishable: false }), {
      agents: false,
      gates: true,
    })
    expect(notPublished.map((p) => p.path)).not.toContain("scripts/artifact-check.sh")

    const published = await planWorkflow("/nonexistent-root", facts({ publishable: true }), {
      agents: false,
      gates: true,
    })
    expect(published.map((p) => p.path)).toContain("scripts/artifact-check.sh")

    // An explicit option overrides the derivation both ways — a repo can publish by a route
    // npm cannot see, or decline the hook entirely.
    const forcedOff = await planWorkflow("/nonexistent-root", facts({ publishable: true }), {
      agents: false,
      gates: true,
      publishGate: false,
    })
    expect(forcedOff.map((p) => p.path)).not.toContain("scripts/artifact-check.sh")
  })

  it("a recorded gate config wins over the derivation", async () => {
    // The scan's guess is a starting point; the one edit that changes it must survive the next
    // `etymd gates` run, or the tool argues with the user every time.
    const plan = await planWorkflow("/nonexistent-root", facts({ publishable: true }), {
      agents: false,
      gates: true,
      gateConfig: {
        commands: ["typecheck"],
        failOn: "gap",
        publishGate: false,
        allowWriting: [],
      },
    })
    expect(plan.map((p) => p.path)).not.toContain("scripts/artifact-check.sh")
    const prePush = plan.find((p) => p.path === ".githooks/pre-push")?.contents ?? ""
    // Wired steps, not bare words: the hook's own comments name every candidate command.
    expect(prePush).toContain("run_gate pnpm typecheck")
    expect(prePush).not.toContain("run_gate pnpm lint")
    expect(prePush).toContain("--fail-on gap")
  })

  it("PINNED: regeneration keeps a test step the existing hook already ran", async () => {
    // The derived set is format/typecheck/lint, so a repo whose
    // hook ran tests lost that check on regeneration — a silent downgrade, and the reason a
    // generator that drops working checks cannot be trusted to regenerate anything. `test` is
    // still not in the DEFAULT set (a slow suite in a push gate teaches people --no-verify);
    // it is preserved only where the repo already opted in.
    const f = facts({
      commands: { raw: { test: "vitest", typecheck: "tsc" }, test: "test", typecheck: "typecheck" },
    })
    // A repo whose hook already ran tests keeps them.
    expect(derivedCommands(f, "npm test || exit 1")).toContain("test")
    // A repo that never ran them in a hook does not suddenly gain a slow step.
    expect(derivedCommands(f, "npm run typecheck || exit 1")).not.toContain("test")
    expect(derivedCommands(f)).not.toContain("test")
    // Comment lines do not count as the repo running anything: the generated hook's own
    // comments (a wc-padding note reading "an integer test" once) wired `test` into every
    // regeneration, so each run rewrote the hook and added the whole suite to every push.
    expect(
      derivedCommands(
        f,
        [
          "count=$(wc -c < x)",
          "# wc may pad its counts; an integer test on a padded read is unsafe",
          "run_gate npm run typecheck || exit 1",
        ].join("\n"),
      ),
    ).not.toContain("test")
    // The wired step is code and survives the comment strip.
    expect(derivedCommands(f, "run_gate npm run test || exit 1")).toContain("test")
  })

  it("honours an explicit allowWriting override for a command that would otherwise be refused", () => {
    // isSafeGateCommand is an opinion, not a law: picking a writing command IS the override.
    const f = facts({
      commands: { raw: { "lint:fix": "eslint --fix" }, lint: "lint:fix" },
    })
    const withoutOverride = generatePrePushHook(f, {
      commands: ["lint:fix"],
      failOn: "risk",
      allowWriting: [],
    })
    expect(withoutOverride).not.toContain("lint:fix")

    const withOverride = generatePrePushHook(f, {
      commands: ["lint:fix"],
      failOn: "risk",
      allowWriting: ["lint:fix"],
    })
    expect(withOverride).toContain("lint:fix")
  })

  it("PINNED: every generated hook calls a repo-owned companion it never generates", () => {
    // The seam that makes regeneration safe. Without it, a repo with its own guards had to
    // choose between accepting the pack (losing them) and hand-maintaining the file (losing
    // regeneration) — and regenerating over them destroys working checks.
    const hooks: [string, string][] = [
      ["pre-commit", generatePreCommitHook()],
      ["commit-msg", generateCommitMsgHook()],
      ["pre-push", generatePrePushHook(facts())],
    ]
    for (const [name, body] of hooks) {
      expect(body).toContain(`${name}.local`)
      // Guarded on the executable bit, so an absent companion is simply skipped.
      expect(body).toContain('if [ -x "$LOCAL" ]')
      // A failing repo-owned check must stop the operation, not be swallowed.
      expect(body).toContain('"$LOCAL" "$@" || exit 1')
    }
  })

  it("keeps the generated file free of hand-written content, so drift stays byte-exact", async () => {
    // The companion is a separate FILE, deliberately not a marked region inside the generated
    // one: drift detection is exact byte equality, and any hand-written text living in the
    // compared file would make a tampered gate indistinguishable from an edited note.
    const plan = await planWorkflow("/nonexistent-root", facts(), { agents: false, gates: true })
    for (const f of plan.filter((p) => p.executable)) {
      expect(f.contents).not.toContain("etymd:keep")
      expect(f.path).not.toContain(".local")
    }
  })

  it("PINNED: every generated gate is inert without a checker — safe to commit to a public repo", () => {
    // The hooks carry no patterns and no policy: they resolve an external checker and no-op
    // when it is absent. This is what lets the same file be committed anywhere. It holds for
    // the DEFAULT hooks, which is what makes it a property of the pack rather than of a
    // particular repo's configuration.
    const hooks = [generatePreCommitHook(), generateCommitMsgHook(), generatePrePushHook(facts())]
    for (const hook of hooks) {
      expect(hook).toMatch(/if \[ -x "\$GATE" \]/)
      expect(hook).toMatch(/^#!\/usr\/bin\/env sh/)
    }
    // The screen must never be inlined into a tracked file — the patterns ARE the secret.
    for (const hook of hooks) {
      expect(hook).not.toMatch(/grep -[a-zA-Z]*f? ['"]?(guarded|@)/i)
    }
  })

  it("plans nothing when both toggles are off", async () => {
    const plan = await planWorkflow("/nonexistent-root", facts(), { agents: false, gates: false })
    expect(plan).toEqual([])
  })
})

// Asserting on the hook's TEXT would pass for a check that never fires — the failure mode that
// matters here, since a format gate looks identical whether it blocks or not. So the hook is
// executed, and every claim below is a run against a control.
describe("commit-message format gate", () => {
  const dirs: string[] = []

  async function runHook(message: string): Promise<{ code: number; output: string }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-commit-msg-"))
    dirs.push(dir)
    const hook = path.join(dir, "commit-msg")
    const msgFile = path.join(dir, "COMMIT_EDITMSG")
    // The hook a repo gets when it has asked for the check — the only configuration in which
    // there is any format behaviour to test.
    const opted = { commands: [], failOn: "risk", allowWriting: [], commitFormat: true }
    await fs.writeFile(hook, generateCommitMsgHook(opted), { mode: 0o755 })
    await fs.writeFile(msgFile, message)
    // A screen stand-in that passes everything: this test is about the format step, and the
    // screen is machine-local by design. An override naming nothing executable refuses the
    // commit since pack 28, so an absent path is no longer a way to opt out.
    const screen = path.join(dir, "screen-ok")
    await fs.writeFile(screen, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const { execFile } = await import("node:child_process")
    return await new Promise((resolve) => {
      execFile(
        "sh",
        [hook, msgFile],
        { env: { ...process.env, COMMIT_MSG_GATE: screen } },
        (error, stdout, stderr) => {
          const code = error && typeof error.code === "number" ? error.code : 0
          resolve({ code, output: `${stdout}${stderr}` })
        },
      )
    })
  }

  afterAll(async () => {
    await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })))
  })

  it("blocks a subject no machine can classify", async () => {
    const { code, output } = await runHook("Prose passes its own stranger test\n")
    expect(code).toBe(1)
    expect(output).toContain("expected '<type>[(scope)][!]: <summary>'")
  })

  it("admits the conventional forms, including scope and the breaking marker", async () => {
    for (const subject of [
      "feat: add the thing",
      "fix(screen): recognise a repo's own name in any spelling",
      "refactor!: rename the command surface",
      "chore(release): 0.9.1",
    ]) {
      const { code } = await runHook(`${subject}\n\nA body, which is never inspected.\n`)
      expect(code, subject).toBe(0)
    }
  })

  it("exempts the subjects git writes on the author's behalf", async () => {
    for (const subject of [
      "Merge branch 'main'",
      'Revert "feat: a thing"',
      "fixup! feat: a thing",
    ]) {
      const { code } = await runHook(`${subject}\n`)
      expect(code, subject).toBe(0)
    }
  })

  it("reads past the comment block git appends to the message file", async () => {
    const { code } = await runHook(
      "# Please enter the commit message for your changes.\n#\nfeat: a real subject\n",
    )
    expect(code).toBe(0)
  })

  it("advises on an over-long subject without blocking it", async () => {
    const { code, output } = await runHook(`feat: ${"x".repeat(80)}\n`)
    expect(code).toBe(0)
    expect(output).toContain("reads better in git log")
  })

  it("PINNED: off unless the repo asks — the pack holds no opinion about commit wording", () => {
    // The check needs nothing installed, so it is the one generated check that would run for
    // everyone who clones. A default-on convention would make every repo etymd touches inherit
    // an opinion it never chose, which is the opposite of what the pack is for.
    const gates = { commands: [], failOn: "risk", allowWriting: [] }
    for (const config of [undefined, gates, { ...gates, commitFormat: false }]) {
      const hook = generateCommitMsgHook(config)
      expect(hook).not.toContain("expected '<type>")
      // What is absent is the format step — never the screen, which is the leak gate.
      expect(hook).toContain('"$GATE" screen --message "$1"')
    }
    // An explicit true, and only that, installs it.
    expect(generateCommitMsgHook({ ...gates, commitFormat: true })).toContain("expected '<type>")
  })
})

// "Differs from what the pack would write" had two causes with opposite correct answers, and
// one flag for both. The refusal that protects a customised hook was also preserving a hook
// whose repo had moved on — a package manager change leaves the gate running the old one — and
// the only escape was deleting the file, which nobody would think to try. Meanwhile the audit
// went on reporting the very gaps the refused rewrite would have closed.
describe("generation stamp: stale vs hand-edited", () => {
  it("recognises its own untouched output", () => {
    expect(fileOrigin(generatePrePushHook(facts()))).toBe("pack")
    expect(fileOrigin(generatePreCommitHook())).toBe("pack")
    expect(fileOrigin(generateCommitMsgHook())).toBe("pack")
  })

  it("PINNED: any edit breaks the match — including one made below the stamp", () => {
    const hook = generatePrePushHook(facts())
    expect(fileOrigin(hook.replace("exit 0", 'echo "mine"\nexit 0'))).toBe("edited")
    expect(fileOrigin(hook + 'echo "appended after the stamp"\n')).toBe("edited")
    // Tampering with the stamp itself must not launder the file into "unedited".
    expect(fileOrigin(hook.replace(/pack-v\S+ [0-9a-f]{16}/, "pack-v6 " + "0".repeat(16)))).toBe(
      "edited",
    )
  })

  it("treats an unstamped file as unknowable, never as ours", () => {
    // Hooks generated before stamping existed land here. Unknowable is kept, not overwritten:
    // the stamp can prove a file is safe to replace, never that it is unsafe.
    expect(fileOrigin("#!/usr/bin/env sh\nnpm run lint\n")).toBe("unstamped")
    expect(fileOrigin("")).toBe("unstamped")
  })

  it("stamps deterministically, so an unchanged repo still reads as `same`", () => {
    expect(generatePrePushHook(facts())).toBe(generatePrePushHook(facts()))
    expect(generateAgentsMd(facts())).toBe(generateAgentsMd(facts()))
  })

  it("stamps the scaffold in the file's own comment syntax, and reads it back", () => {
    // Every artifact the pack generates carries provenance, not just the shell ones — but a
    // stamp that renders as text in the document it describes is a defect in the document.
    const md = generateAgentsMd(facts())
    expect(fileOrigin(md)).toBe("pack")
    expect(md).not.toContain("\n# etymd:generated")
    // The scaffold exists to be filled in; the moment it is, it stops being ours to replace.
    expect(
      fileOrigin(md.replace("## Stack", "## What this project is\n\nA real answer.\n\n## Stack")),
    ).toBe("edited")
  })

  it("marks a hook stale when the repo's inputs moved under it, and edited when a human did", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-stamp-"))
    try {
      const npmFacts = facts({ packageManager: "npm" })
      await fs.mkdir(path.join(root, ".githooks"), { recursive: true })
      const asGenerated = generatePrePushHook(npmFacts)
      await fs.writeFile(path.join(root, ".githooks/pre-push"), asGenerated, "utf8")

      // Same inputs: nothing to do.
      const unchanged = await planWorkflow(root, npmFacts, { agents: false, gates: true })
      expect(unchanged.find((f) => f.path === ".githooks/pre-push")?.differs).toBe(false)

      // The package manager changes — the hook now runs commands this repo no longer uses.
      // Nobody touched the file, so regenerating it can destroy nothing.
      const moved = await planWorkflow(root, facts({ packageManager: "pnpm" }), {
        agents: false,
        gates: true,
      })
      const stale = moved.find((f) => f.path === ".githooks/pre-push")
      expect(stale?.differs).toBe(true)
      expect(stale?.drift).toBe("stale")

      // A human adds a guard — same "differs", opposite answer.
      await fs.writeFile(
        path.join(root, ".githooks/pre-push"),
        asGenerated.replace("exit 0", 'echo "› bespoke guard"\nexit 0'),
        "utf8",
      )
      const edited = await planWorkflow(root, npmFacts, { agents: false, gates: true })
      expect(edited.find((f) => f.path === ".githooks/pre-push")?.drift).toBe("edited")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe("summarizeBaselineDrift", () => {
  it("is empty when nothing on the measured axes changed", () => {
    expect(isDriftEmpty(summarizeBaselineDrift(facts(), facts()))).toBe(true)
  })

  it("captures command, artifact, and layout changes with direction", () => {
    const old = facts()
    const fresh = facts({
      commands: { raw: { test: "vitest", build: "tsup" }, test: "test", build: "build" },
      artifacts: [
        { id: "agents", label: "AGENTS.md", path: "AGENTS.md", kind: "contract", exists: true },
      ],
      tree: {
        dirs: [
          { name: "src", files: 10 },
          { name: "docs", files: 3 },
        ],
        truncated: false,
      },
    })
    const drift = summarizeBaselineDrift(old, fresh)
    const byRole = Object.fromEntries(drift.commands.map((c) => [c.role, c]))
    // lint/typecheck were present in old, gone in fresh; build newly appears.
    expect(byRole.lint).toEqual({ role: "lint", from: "lint", to: undefined })
    expect(byRole.build).toEqual({ role: "build", from: undefined, to: "build" })
    expect(drift.artifactsAdded).toContain("AGENTS.md")
    expect(drift.dirsAdded).toEqual(["docs"])
    expect(drift.dirsRemoved).toEqual([])
    expect(isDriftEmpty(drift)).toBe(false)
  })

  it("carries the always-loaded footprint's move since approval", () => {
    const old = facts({ context: { totalWords: 3000, totalApproxTokens: 4500, files: 3 } })
    const fresh = facts({ context: { totalWords: 4800, totalApproxTokens: 7200, files: 4 } })
    const drift = summarizeBaselineDrift(old, fresh)
    expect(drift.context).toEqual({
      from: { totalWords: 3000, totalApproxTokens: 4500, files: 3 },
      to: { totalWords: 4800, totalApproxTokens: 7200, files: 4 },
    })
    expect(isDriftEmpty(drift)).toBe(false)
  })

  it("a baseline that predates footprint measurement shows no context drift — absent is not zero", () => {
    // Absent must read as "not measured": a first measurement of 900 words is not a growth
    // finding, or every repo would drift the day it upgrades etymd.
    const drift = summarizeBaselineDrift(
      facts(),
      facts({ context: { totalWords: 900, totalApproxTokens: 1200, files: 2 } }),
    )
    expect(drift.context).toBeUndefined()
    expect(isDriftEmpty(drift)).toBe(true)
  })

  it("an unchanged footprint is no change at all", () => {
    const c = { totalWords: 3000, totalApproxTokens: 4000, files: 3 }
    expect(isDriftEmpty(summarizeBaselineDrift(facts({ context: c }), facts({ context: c })))).toBe(
      true,
    )
  })

  it("words staying flat while files split or merge still moves the axis", () => {
    // A pointer file added at the same total still changes what every session loads.
    const drift = summarizeBaselineDrift(
      facts({ context: { totalWords: 3000, totalApproxTokens: 4000, files: 3 } }),
      facts({ context: { totalWords: 3000, totalApproxTokens: 4000, files: 2 } }),
    )
    expect(drift.context).toBeDefined()
    expect(isDriftEmpty(drift)).toBe(false)
  })
})

describe("deriveFailOn — a gate that cannot fail is not a gate", () => {
  const STATE_DOC = {
    id: "state",
    label: "PROJECT_CONTEXT.md",
    path: "PROJECT_CONTEXT.md",
    kind: "state" as const,
    exists: true,
  }
  const derived = { failOn: "risk", explicit: false }

  it("PINNED: lowers the default tier where no risk-tier rule can fire", () => {
    // The documents-repo class: nothing to contradict a script claim, nothing to fall behind.
    // `--fail-on risk` there is a line that always exits 0 while reading as assurance.
    const f = facts({ publishRoute: "none", artifacts: [] })
    const out = deriveFailOn(f, derived)
    expect(riskReachability(f)).toEqual([])
    expect(out.failOn).toBe("gap")
    expect(out.source).toBe("derived")
  })

  it("leaves the default alone where a risk-tier rule is reachable, and names what can fire", () => {
    const withManifest = deriveFailOn(facts({ publishRoute: "npm" }), derived)
    expect(withManifest.failOn).toBe("risk")
    expect(withManifest.source).toBe("default")
    expect(withManifest.reachable.join(" ")).toContain("package script")

    // A state doc alone is enough: staleness past 3x the threshold escalates to risk.
    const withState = deriveFailOn(facts({ publishRoute: "none", artifacts: [STATE_DOC] }), derived)
    expect(withState.failOn).toBe("risk")
    expect(withState.reachable.join(" ")).toContain("state doc")
  })

  it("PINNED: never adjusts a tier the config recorded — a decision outranks a derivation", () => {
    // The regression this exists for: a generated file reinstating a default over a tier the
    // repo had measured and chosen, one quiet regeneration at a time.
    const out = deriveFailOn(facts({ publishRoute: "none", artifacts: [] }), {
      failOn: "risk",
      explicit: true,
    })
    expect(out.failOn).toBe("risk")
    expect(out.source).toBe("config")
    // The reachability finding still travels, so the summary can say the gate cannot fail.
    expect(out.reachable).toEqual([])
  })

  it("does not raise a recorded tier that is already below risk", () => {
    const out = deriveFailOn(facts({ publishRoute: "none", artifacts: [] }), {
      failOn: "polish",
      explicit: false,
    })
    expect(out.failOn).toBe("polish")
  })

  it("PINNED: planWorkflow applies the derivation itself — and never lowers a pinned tier", async () => {
    // The documents-repo shape again, at the level where the bug lived: `etymd gates` derived
    // `gap`, every other planWorkflow caller planned with the raw `risk`, and the fleet's drift
    // comparison read its own plan as proof the repo's hook was stale — unclearable by the
    // action the finding named. The derivation must resolve identically wherever the hook is
    // built, which means inside planWorkflow, not in one command.
    const unreachable = facts({ publishRoute: "none", artifacts: [] })
    const plan = await planWorkflow("/nonexistent-root", unreachable, {
      agents: false,
      gates: true,
      gateConfig: { commands: [], failOn: "risk", allowWriting: [] },
    })
    expect(plan.find((p) => p.path === ".githooks/pre-push")?.contents).toContain("--fail-on gap")

    // A tier the repo pinned is a decision, not a default — the derivation must not lower it,
    // or a regeneration quietly reverts a choice the repo made.
    const pinned = await planWorkflow("/nonexistent-root", unreachable, {
      agents: false,
      gates: true,
      gateConfig: { commands: [], failOn: "risk", allowWriting: [] },
      gateFailOnPinned: true,
    })
    expect(pinned.find((p) => p.path === ".githooks/pre-push")?.contents).toContain(
      "--fail-on risk",
    )
  })
})

describe("gate config _why annotations", () => {
  const gates = {
    commands: ["typecheck"],
    failOn: "risk",
    publishGate: false,
    allowWriting: [],
  }

  it("keeps a _why whose field this run did not change", () => {
    const merged = mergeGateSection(
      { commands: ["typecheck"], failOn: "risk", _why: { commands: "lint is CI-only here" } },
      gates,
    )
    expect((merged._why as Record<string, string>).commands).toBe("lint is CI-only here")
  })

  it("PINNED: drops a _why whose field this run changed — a stale reason misleads", () => {
    // Structured prose reads as more trustworthy than a shell comment, so an explanation left
    // attached to a value it no longer explains is worse than having none.
    const merged = mergeGateSection({ failOn: "gap", _why: { failOn: "no tests here" } }, gates)
    expect(merged.failOn).toBe("risk")
    expect(merged._why).toBeUndefined()
  })

  it("drops only the stale entries, keeping the rest", () => {
    const merged = mergeGateSection(
      {
        failOn: "gap",
        commands: ["typecheck"],
        _why: { failOn: "no tests here", commands: "lint is CI-only" },
      },
      gates,
    )
    expect(merged._why).toEqual({ commands: "lint is CI-only" })
  })

  it("preserves unknown keys etymd does not define", () => {
    const merged = mergeGateSection({ _note: "hand-written", failOn: "risk" }, gates)
    expect(merged._note).toBe("hand-written")
  })
})

describe("preservation is a property of generation, not of the command", () => {
  it("PINNED: planWorkflow itself keeps a test step the existing hook ran", async () => {
    // It used to live in `etymd gates`, so every OTHER caller regenerated without it — the fleet
    // drift check compared a repo against a hook missing checks the repo really runs, reporting
    // permanent false drift and offering a silent downgrade to anyone who applied it.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-preserve-"))
    await fs.mkdir(path.join(dir, ".githooks"), { recursive: true })
    await fs.writeFile(path.join(dir, ".githooks", "pre-push"), "#!/bin/sh\nnpm test || exit 1\n")

    const plan = await planWorkflow(dir, facts(), { agents: false, gates: true })
    const prePush = plan.find((p) => p.path === ".githooks/pre-push")?.contents ?? ""
    expect(prePush).toContain("test")

    // A repo whose hook never ran tests does not silently gain a slow step.
    const fresh = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-preserve-"))
    const freshPlan = await planWorkflow(fresh, facts(), { agents: false, gates: true })
    const freshHook = freshPlan.find((p) => p.path === ".githooks/pre-push")?.contents ?? ""
    expect(freshHook).not.toMatch(/^pnpm test/m)
  })
})

describe("shell correctness gate — the surface package.json cannot see", () => {
  it("writes a shellcheck step for a repo with a shell surface", () => {
    const hook = generatePrePushHook(facts({ shell: { scripts: 12 } }))
    // The invocation takes its dialect flags as "$@" so the ksh-alias list can run with
    // --shell=ksh through the same reader — the flags sit after the parameter.
    expect(hook).toContain('shellcheck "$@" -S style -f gcc')
    // Discovery happens IN the hook, at push time, over the commits being pushed. A baked-in
    // file list is correct the day it is generated and silently wrong the first time someone
    // adds a script; a working-tree read certifies bytes that never ship.
    expect(hook).toContain("git rev-list")
    expect(hook).toContain("git ls-tree")
    expect(hook).not.toContain("bootstrap/")
    expect(hook).not.toContain("git ls-files")
  })

  it("omits the step entirely where there is no shell surface", () => {
    const hook = generatePrePushHook(facts({ shell: { scripts: 0 } }))
    // Step-precise marker: every hook now MENTIONS shellcheck (the scrub helper's disable
    // directive), so the bare word can no longer prove the step's presence or absence.
    expect(hook).not.toContain("command -v shellcheck")
    expect(hook).not.toContain('shellcheck "$@" -S style -f gcc')
  })

  it("treats an absent `shell` fact as not-measured, not as zero", () => {
    // A facts file written by an older etymd predates the field; regenerating from it must not
    // crash, and must not claim a surface it never looked for.
    const hook = generatePrePushHook(facts({ shell: undefined }))
    expect(hook).not.toContain("command -v shellcheck")
    expect(hook).not.toContain('shellcheck "$@" -S style -f gcc')
  })

  it("PINNED: a missing shellcheck binary skips LOUDLY and never blocks", () => {
    // The failure this prevents: a gate that goes quiet when its tool is absent looks installed
    // on every machine and is installed on one.
    const hook = generatePrePushHook(facts({ shell: { scripts: 3 } }))
    expect(hook).toContain("command -v shellcheck")
    expect(hook).toContain("shellcheck skipped (not on PATH)")
  })

  it("PINNED: blocks at warning, so style pedantry never trains the bypass flag", () => {
    // A high false-positive gate does not make a repo careful — it teaches --no-verify, and that
    // flag is shared with the content screen, which must never be bypassed.
    const hook = generatePrePushHook(facts({ shell: { scripts: 3 } }))
    // One run at the widest severity produces verdict and advice together; only its
    // error/warning lines are wired to a failure branch. The pattern is anchored at the
    // line start (a finding-shaped PATH cannot put advice over the bar, 2026-11-24), its
    // path half is greedy so a colon-bearing tracked path still parses with its real
    // severity (2026-12-06 — the anchored [^:]+ half read real warnings as advice), and
    // the grep's own status is captured beside it — a failed read refuses, never passes
    // as a clean verdict...
    expect(hook).toContain("block_pat='^.+:[0-9]+:[0-9]+: (warning|error): '")
    expect(hook).toMatch(/blocking=\$\([\s\S]*?grep -E "\$block_pat"\)[\s\S]*?\|\| st=\$\?/)
    expect(hook).toMatch(/\[ -n "\$blocking" \][\s\S]*?exit 1/)
    // ...while the advice is derived by EXCLUDING those severities and explicitly tolerated
    // with `|| true`, so it has no path to the exit code at all.
    expect(hook).toMatch(/advice=\$\([\s\S]*?grep -Ev[\s\S]*?\|\| true\)/)
  })

  it("stops claiming 'no correctness commands detected' when shell IS the surface", () => {
    // The contradiction: a repo of shell scripts was told it had nothing to
    // check, one line above a step that checks it.
    const hook = generatePrePushHook(facts({ commands: { raw: {} }, shell: { scripts: 9 } }))
    expect(hook).not.toContain("no correctness commands detected")
    expect(hook).toContain("shell is this repo's checkable surface")
  })

  it("keeps package scripts primary — shell is additive, not a replacement", () => {
    const hook = generatePrePushHook(facts({ shell: { scripts: 4 } }), {
      commands: ["typecheck"],
      failOn: "risk",
      allowWriting: [],
    })
    expect(hook).toContain("pnpm typecheck")
    // The step marker, not the bare word — the scrub helper's disable directive mentions
    // shellcheck above every step, which would invert a bare-substring ordering check.
    expect(hook).toContain("command -v shellcheck")
    expect(hook.indexOf("typecheck")).toBeLessThan(hook.indexOf("command -v shellcheck"))
  })
})

describe("shell gate — sub-warning findings are shown, never enforced", () => {
  it("emits the advice, and it cannot change the exit code", () => {
    // The published 0.4.0 documented this and did not do it: style findings were discarded
    // entirely. A doc claiming behaviour the code lacks is the exact defect etymd's own
    // instruction-truth lens exists to catch.
    const hook = generatePrePushHook(facts({ shell: { scripts: 5 } }))
    expect(hook).toContain("-S style")
    expect(hook).toContain("style/info (not blocking)")
    // The advice grep EXCLUDES the blocking severities and is explicitly tolerated with
    // `|| true`, so a style finding has no route to a non-zero exit.
    expect(hook).toMatch(/advice=\$\([\s\S]*?grep -Ev[\s\S]*?\|\| true\)/)
  })

  it("derives the advice after the verdict, so a real defect reports first", () => {
    const hook = generatePrePushHook(facts({ shell: { scripts: 5 } }))
    expect(hook.indexOf("blocking=$(printf")).toBeLessThan(hook.indexOf("advice=$(printf"))
  })
})
