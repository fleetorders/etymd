import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  classifyCommands,
  detectHooks,
  detectShellSurface,
  normalizeHooksPath,
} from "../src/core/detect.js"
import { scanProject } from "../src/core/scan.js"

let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-scan-"))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(rel: string, contents: string) {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, contents, "utf8")
}

async function gitIn(args: string[]) {
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  await promisify(execFile)("git", args, { cwd: dir })
}

async function initRepo() {
  await gitIn(["init"])
  await gitIn(["config", "user.email", "t@example.com"])
  await gitIn(["config", "user.name", "t"])
  // A machine with global commit.gpgsign=true has no signing key in the temp repo.
  await gitIn(["config", "commit.gpgsign", "false"])
  await gitIn(["add", "-A"])
  await gitIn(["commit", "-m", "seed", "--no-verify"])
}

describe("scanProject", () => {
  it("detects package manager, commands, frameworks and artifacts", async () => {
    await write(
      "package.json",
      JSON.stringify({
        name: "demo",
        scripts: {
          test: "vitest run",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          "format:check": "prettier --check .",
          build: "tsup",
          dev: "vite",
        },
        dependencies: { react: "18.0.0", express: "4.0.0" },
      }),
    )
    await write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await write("src/index.ts", "export const x = 1\n")

    const facts = await scanProject(dir)

    expect(facts.name).toBe("demo")
    expect(facts.packVersion).toBeTruthy()
    expect(facts.packageManager).toBe("pnpm")
    expect(facts.commands.test).toBe("test")
    expect(facts.commands.typecheck).toBe("typecheck")
    expect(facts.commands.formatCheck).toBe("format:check")
    expect(facts.frameworks).toContain("React")
    expect(facts.frameworks).toContain("Express")
    expect(facts.artifacts.find((a) => a.id === "agents")?.exists).toBe(true)
    expect(facts.artifacts.find((a) => a.id === "claude")?.exists).toBe(false)
    expect(facts.tree.dirs.some((d) => d.name === "src")).toBe(true)
  })

  it("handles a bare directory without a package.json", async () => {
    const facts = await scanProject(dir)
    expect(facts.packageManager).toBe("unknown")
    expect(facts.workspace.kind).toBe("none")
    expect(facts.commands.raw).toEqual({})
  })

  it("records the always-loaded footprint as a fact the baseline can drift against", async () => {
    await write("AGENTS.md", "word ".repeat(10))
    await write("CLAUDE.md", "word ".repeat(6))
    const facts = await scanProject(dir)
    // Distinct files, distinct inodes: both counted. 16 words → round(16/0.75) ≈ 21 tokens.
    expect(facts.context).toEqual({ totalWords: 16, totalApproxTokens: 21, files: 2 })
  })

  it("detects pnpm workspace packages", async () => {
    await write("package.json", JSON.stringify({ name: "root", private: true }))
    await write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n")
    await write("packages/a/package.json", JSON.stringify({ name: "@demo/a", version: "1.0.0" }))
    await write("packages/b/package.json", JSON.stringify({ name: "@demo/b" }))

    const facts = await scanProject(dir)
    expect(facts.workspace.kind).toBe("pnpm")
    expect(facts.packages.map((p) => p.name).sort()).toEqual(["@demo/a", "@demo/b"])
  })

  it("includes meaningful dot-dirs in the tree", async () => {
    await write("package.json", JSON.stringify({ name: "dots" }))
    await write(".github/workflows/ci.yml", "jobs: {}\n")
    await write(".claude/skills/repo-map/SKILL.md", "# map\n")
    await write("src/a.ts", "export {}\n")

    const facts = await scanProject(dir)
    const names = facts.tree.dirs.map((d) => d.name)
    expect(names).toContain(".github")
    expect(names).toContain(".claude")
    expect(names).toContain("src")
  })

  it("resolves a relative core.hooksPath against the worktree top, not the scan root", async () => {
    // git resolves a relative hooksPath against the worktree top wherever it is invoked from;
    // a scan pointed at a subdirectory must read the directory git actually runs.
    await write("package.json", JSON.stringify({ name: "demo", scripts: { test: "vitest run" } }))
    await write(".githooks/pre-push", "#!/bin/sh\nexit 0\n")
    await write("sub/keep.txt", "x")
    await initRepo()
    await gitIn(["config", "core.hooksPath", ".githooks"])

    const facts = await scanProject(path.join(dir, "sub"))

    expect(facts.git.hooksPath).toBe("../.githooks")
    expect(facts.hooks.source).toBe("githooks")
    expect(facts.hooks.dir).toBe("../.githooks")
    expect(facts.hooks.prePush).toBe(true)
  })

  it("records an absolute core.hooksPath to the tracked .githooks/ repo-relative", async () => {
    // The fact is the directory git runs hooks from; its spelling is configuration. Recorded
    // relative, so a committed baseline never carries a machine path and the gate reads as wired.
    await write("package.json", JSON.stringify({ name: "demo", scripts: { test: "vitest run" } }))
    await write(".githooks/pre-push", "#!/bin/sh\nexit 0\n")
    await initRepo()
    await gitIn(["config", "core.hooksPath", path.join(dir, ".githooks")])

    const facts = await scanProject(dir)

    expect(facts.git.hooksPath).toBe(".githooks")
    expect(facts.hooks.source).toBe("githooks")
    expect(facts.hooks.dir).toBe(".githooks")
    expect(facts.hooks.prePush).toBe(true)
  })

  it("reads core.hooksPath from the config files even when the environment pins it", async () => {
    // The generated pre-push audit pins core.hooksPath=/dev/null through GIT_CONFIG_* so its
    // own children cannot fire hooks; the audit running inside that env must still see the
    // repository's real wiring, or every local gate reads as CI-only exactly when the hook is
    // running it (the false "your repo is lying" class).
    await write("package.json", JSON.stringify({ name: "demo", scripts: { test: "vitest run" } }))
    await write(".githooks/pre-push", "#!/bin/sh\nexit 0\n")
    await initRepo()
    await gitIn(["config", "core.hooksPath", ".githooks"])

    const pin = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
    }
    const saved: Record<string, string | undefined> = {}
    for (const [k, v] of Object.entries(pin)) {
      saved[k] = process.env[k]
      process.env[k] = v
    }
    try {
      const facts = await scanProject(dir)
      expect(facts.git.hooksPath).toBe(".githooks")
      expect(facts.hooks.source).toBe("githooks")
      expect(facts.hooks.dir).toBe(".githooks")
      expect(facts.hooks.prePush).toBe(true)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})

describe("classifyCommands — realistic script sets", () => {
  it("Nx monorepo shape: bare meta `test` must not shadow test:unit:local; test:format is the check", () => {
    const cmds = classifyCommands({
      test: "npm-run-all test:lint:local test:types:local test:unit:local",
      "test:lint:local": "nx affected --target=lint",
      "test:types:local": "nx run-many --target=typecheck",
      "test:unit:local": "nx affected --target=test --runInBand",
      "test:format": "nx format:check",
      format: "nx affected --target=lint --fix && nx format:write",
    })
    expect(cmds.test).toBe("test:unit:local")
    expect(cmds.lint).toBe("test:lint:local")
    expect(cmds.typecheck).toBe("test:types:local")
    expect(cmds.formatCheck).toBe("test:format")
    // The writing formatter must never be picked as the check.
    expect(cmds.formatCheck).not.toBe("format")
  })

  it("SPA with a server shape: test:unit wins over the && meta test; test:no-jest stays visible in raw", () => {
    const cmds = classifyCommands({
      test: "yarn test:unit && yarn test:no-jest",
      "test:unit": "jest",
      "test:no-jest": "yarn test:format && yarn test:types && yarn test:lint",
      "test:types": "tsc --noEmit -p tsconfig.json",
      "test:lint": "eslint src server",
      "test:format": "prettier -l 'src/**/*'",
    })
    expect(cmds.test).toBe("test:unit")
    expect(cmds.typecheck).toBe("test:types")
    expect(cmds.lint).toBe("test:lint")
    expect(cmds.formatCheck).toBe("test:format")
    expect(cmds.raw["test:no-jest"]).toBeDefined()
  })

  it("legacy CRA shape: prettier -l value classifies as formatCheck; format:eslint (--fix) is not lint", () => {
    const cmds = classifyCommands({
      test: "yarn test:lint && yarn test:format && yarn test:types && yarn test:unit",
      "test:lint": "eslint . --ext .ts,.tsx",
      "test:format": "prettier -l '**/*.{ts,tsx}'",
      "test:types": "tsc --noEmit",
      "test:unit": "jest --silent --detectOpenHandles --forceExit",
      "format:eslint": "eslint . --fix --ext .ts,.tsx",
      "format:prettier": "prettier --write '**/*'",
    })
    expect(cmds.test).toBe("test:unit")
    expect(cmds.lint).toBe("test:lint")
    expect(cmds.formatCheck).toBe("test:format")
    expect(cmds.format).toBe("format:prettier")
  })

  it("never lets a codegen script pass as typecheck", () => {
    const cmds = classifyCommands({
      "generate:types": "graphql-codegen",
      "build:types": "tsc --emitDeclarationOnly",
    })
    expect(cmds.typecheck).toBeUndefined()
  })
})

describe("detectHooks", () => {
  it("detects husky v3 config in package.json (no .husky dir)", async () => {
    const pkg = {
      name: "legacy",
      husky: { hooks: { "pre-commit": "lint-staged" } },
      "lint-staged": { "*.ts": ["prettier --write", "git add"] },
    }
    await write("package.json", JSON.stringify(pkg))
    const hooks = await detectHooks(dir, undefined, pkg as never)
    expect(hooks.source).toBe("husky-legacy")
    expect(hooks.preCommit).toBe(true)
    expect(hooks.prePush).toBe(false)
    expect(hooks.lintStaged).toBe(true)
  })

  it("records a custom core.hooksPath as the live hook source", async () => {
    await write("hooks/pre-push", "#!/bin/sh\nexit 0\n")
    const hooks = await detectHooks(dir, "hooks", null)
    expect(hooks.source).toBe("custom")
    expect(hooks.dir).toBe("hooks")
    expect(hooks.prePush).toBe(true)
  })

  it("classifies husky v9's `.husky/_` hooksPath as husky, reading the real hooks", async () => {
    // The husky v9 class: `husky` (v9 prepare) sets core.hooksPath to its shim dir `.husky/_`
    // while the user's hooks live in `.husky/` — that must never read as a custom setup.
    await write(".husky/_/pre-commit", '#!/bin/sh\n. "$(dirname "$0")/h"\n')
    await write(".husky/_/pre-push", '#!/bin/sh\n. "$(dirname "$0")/h"\n')
    await write(".husky/pre-commit", "pnpm run format:fix\n")
    const hooks = await detectHooks(dir, ".husky/_", null)
    expect(hooks.source).toBe("husky")
    expect(hooks.dir).toBe(".husky")
    expect(hooks.preCommit).toBe(true)
    // Only the shim exists for pre-push — no user hook, so it must not count.
    expect(hooks.prePush).toBe(false)
  })

  it("reports tracked .githooks even when core.hooksPath is unset", async () => {
    await write(".githooks/pre-commit", "#!/bin/sh\nexit 0\n")
    const hooks = await detectHooks(dir, undefined, null)
    expect(hooks.source).toBe("githooks")
    expect(hooks.preCommit).toBe(true)
  })

  it("reads an absolute core.hooksPath to the tracked .githooks/ as githooks, not custom", async () => {
    // git accepts a repo-relative OR an absolute hooksPath; the two are identical in effect.
    // Comparing the literal string called a wired, tracked gate a custom setup — and, joined onto
    // the root, looked for its hooks at a path that does not exist.
    await write(".githooks/pre-commit", "#!/bin/sh\nexit 0\n")
    await write(".githooks/pre-push", "#!/bin/sh\nexit 0\n")
    const hooks = await detectHooks(dir, path.join(dir, ".githooks"), null)
    expect(hooks.source).toBe("githooks")
    expect(hooks.dir).toBe(".githooks")
    expect(hooks.preCommit).toBe(true)
    expect(hooks.prePush).toBe(true)
  })

  it("normalises a trailing slash and a ./ prefix on core.hooksPath", async () => {
    await write(".githooks/pre-push", "#!/bin/sh\nexit 0\n")
    for (const spelling of [".githooks/", "./.githooks"]) {
      const hooks = await detectHooks(dir, spelling, null)
      expect(hooks.source).toBe("githooks")
      expect(hooks.dir).toBe(".githooks")
      expect(hooks.prePush).toBe(true)
    }
  })

  it("classifies an absolute husky v9 shim path as husky too", async () => {
    await write(".husky/_/pre-commit", '#!/bin/sh\n. "$(dirname "$0")/h"\n')
    await write(".husky/pre-commit", "pnpm run format:fix\n")
    const hooks = await detectHooks(dir, path.join(dir, ".husky", "_"), null)
    expect(hooks.source).toBe("husky")
    expect(hooks.dir).toBe(".husky")
    expect(hooks.preCommit).toBe(true)
  })

  it("expands ~ in normalizeHooksPath and keeps an unresolvable outside directory absolute", () => {
    // `--type=path` expands `~` in the typed read; the plain-read fallback for older gits does
    // not, so the expansion lives in the function both reads feed.
    expect(normalizeHooksPath(dir, "~/.etymd-tilde-check-no-such")).toBe(
      path.resolve(os.homedir(), ".etymd-tilde-check-no-such"),
    )
    expect(normalizeHooksPath(dir, path.join(dir, ".githooks"))).toBe(".githooks")
  })

  it("keeps a hooks directory outside the repo absolute, and reads the hooks from there", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-hooks-"))
    try {
      await fs.writeFile(path.join(outside, "pre-push"), "#!/bin/sh\nexit 0\n", "utf8")
      const hooks = await detectHooks(dir, outside, null)
      expect(hooks.source).toBe("custom")
      expect(hooks.dir).toBe(outside)
      expect(hooks.prePush).toBe(true)
      expect(hooks.preCommit).toBe(false)
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })
})

describe("detectShellSurface — the executable surface package.json cannot see", () => {
  it("counts .sh files and extensionless shebang scripts, ignoring non-shell interpreters", async () => {
    await write("bootstrap/install.sh", "#!/usr/bin/env bash\necho hi\n")
    await write("bootstrap/legacy.sh", "#!/bin/sh\necho hi\n")
    // Extensionless is the norm for hooks and bin entry points — the scripts most worth checking.
    await write(".githooks/pre-push", "#!/usr/bin/env sh\nexit 0\n")
    await write("bin/tool", "#!/bin/bash\nexit 0\n")
    // Must NOT count: a different interpreter, and a file that merely mentions sh.
    await write("bin/pytool", "#!/usr/bin/env python3\nprint(1)\n")
    await write("bin/nodetool", "#!/usr/bin/env node\n")
    await write("docs/notes.md", "#!/bin/sh is how you write a shebang\n")
    await initRepo()

    expect(await detectShellSurface(dir, true)).toEqual({ scripts: 4 })
  })

  it("counts the ksh family — a ksh-only repo still gets its gate", async () => {
    // The gate's classifier checks ksh and its aliases; the detector's patterns once
    // matched neither the .ksh extension nor any ksh shebang, so a repo whose scripts are
    // all ksh counted zero and the installer silently omitted the step that checks them.
    await write("tool/run.ksh", "#!/bin/ksh\necho hi\n")
    await write("tool/mk", "#!/usr/bin/env mksh\necho hi\n")
    await write("tool/pd", "#!/usr/bin/pdksh\necho hi\n")
    await write("bin/ninetythree", "#!/bin/ksh93\necho hi\n")
    await initRepo()

    expect(await detectShellSurface(dir, true)).toEqual({ scripts: 4 })
  })

  it("counts versioned and suffixed family names — the installer and the gate agree on what a shell is", async () => {
    // The failure being fixed: the detector matched family names only exactly, so an
    // extensionless #!/usr/local/bin/bash5 script counted zero and `etymd gates` installed
    // no ShellCheck step at all — the very step the push hook's classifier would have run
    // on that script. The name may carry the classifier's versioned/suffixed tails, and it
    // must run to the interpreter word's end: a multi-segment path merely CONTAINING a
    // shell name has a different interpreter.
    await write("bin/five", "#!/usr/local/bin/bash5\necho hi\n")
    await write("bin/zshn", "#!/bin/zsh-5.9\necho hi\n")
    await write("bin/fifty", "#!/bin/sh50\necho hi\n")
    await write("bin/notshell", "#!/opt/bash5/wrapper\necho hi\n")
    await initRepo()

    expect(await detectShellSurface(dir, true)).toEqual({ scripts: 3 })
  })

  it("counts the interpreter the gate's classifier reads through env's options and applet runners", async () => {
    // The failure being fixed: the detector read the shebang with its own regex, whose env
    // arm consumed an option's argument as the interpreter and never modeled an applet
    // runner — #!/bin/busybox sh and #!/usr/bin/env -S /bin/bash -e classify into the
    // gate's checked set but counted zero here, so a repo whose only scripts are these
    // installed no ShellCheck step at all, the very step the gate's classifier would have
    // run on them. The detector now runs the classifier's own token walk: env's flags and
    // NAME=value settings are skipped (-u and its kin each take one argument), the word
    // env hands past its options is read however it is spelled, and a busybox applet is
    // the interpreter — a busybox running something else still does not count.
    await write("bin/bb", "#!/bin/busybox sh\necho hi\n")
    await write("bin/bbenv", "#!/usr/bin/env busybox sh\necho hi\n")
    await write("bin/split", "#!/usr/bin/env -S /bin/bash -e\necho hi\n")
    await write("bin/argflag", "#!/usr/bin/env -S -u HOME bash -e\necho hi\n")
    await write("bin/notapplet", "#!/bin/busybox grep\nfoo\n")
    await write("bin/plainenv", "#!/usr/bin/env node\n")
    await initRepo()

    expect(await detectShellSurface(dir, true)).toEqual({ scripts: 4 })
  })

  it("counts only TRACKED files — an untracked or ignored script is not the repo's surface", async () => {
    await write("tracked.sh", "#!/bin/sh\nexit 0\n")
    await initRepo()
    // Written after the commit, so git does not track it.
    await write("untracked.sh", "#!/bin/sh\nexit 0\n")

    expect(await detectShellSurface(dir, true)).toEqual({ scripts: 1 })
  })

  it("reports zero outside a git repository rather than walking the filesystem", async () => {
    await write("orphan.sh", "#!/bin/sh\nexit 0\n")
    expect(await detectShellSurface(dir, false)).toEqual({ scripts: 0 })
  })
})
