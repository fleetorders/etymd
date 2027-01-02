import { execFile, execSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { deflateSync } from "node:zlib"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

const pExecFile = promisify(execFile)

// The built CLI (skipped when dist/ is absent; `npm ci` builds it via `prepare`, so CI has it).
const CLI = path.resolve(import.meta.dirname, "..", "dist", "cli.js")

// The real grep, for stubs that must delegate every invocation but one: a PATH-prepended
// stub cannot `exec grep` without recursing into itself, so the binary is resolved once
// here and baked into the stub. First existing wins; the tests needing it skip without it.
const realGrep = ["/usr/bin/grep", "/bin/grep"].find((p) => existsSync(p)) ?? ""

// The real git, for the same shape of delegating stub. Resolved through the shell because
// git lives elsewhere than the fixed system paths on some setups.
const realGit = (() => {
  try {
    return execSync("command -v git", { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
})()

/** Write a loose object straight into the fixture's object store, bypassing every git writer
 * (mktree and hash-object refuse or fsck the shapes these tests need): the only way to hand
 * the gate a tree entry whose name escapes the tree. */
async function forgeObject(type: string, body: Buffer): Promise<string> {
  const payload = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])
  const sha = createHash("sha1").update(payload).digest("hex")
  const obj = path.join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2))
  await fs.mkdir(path.dirname(obj), { recursive: true })
  await fs.writeFile(obj, deflateSync(payload))
  return sha
}

let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-gates-"))
  await pExecFile("git", ["init", "-q"], { cwd: dir })
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(rel: string, contents: string) {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, contents, "utf8")
}

async function gates(): Promise<string> {
  const { stdout } = await pExecFile("node", [CLI, "gates", "-y"], { cwd: dir })
  return stdout
}

async function prePush(): Promise<string> {
  return fs.readFile(path.join(dir, ".githooks", "pre-push"), "utf8")
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
}

/** Commit the fixture's files, so the gate has real commits to be pointed at. */
async function commitAll(message: string) {
  await pExecFile("git", ["add", "."], { cwd: dir })
  await pExecFile("git", ["commit", "-q", "-m", message], { cwd: dir, env: GIT_ENV })
}

async function revParse(rev: string): Promise<string> {
  const { stdout } = await pExecFile("git", ["rev-parse", rev], { cwd: dir })
  return stdout.trim()
}

/** A refs line for updating `branch` from `base` to `head` — one pushed ref, as git reports it. */
const update = (branch: string, head: string, base: string) =>
  `refs/heads/${branch} ${head} refs/heads/${branch} ${base}`

const ZERO = "0".repeat(40)

/**
 * Run the generated pre-push the way git does: one "<local ref> <local sha> <remote ref>
 * <remote sha>" line per pushed ref, on stdin.
 */
async function runPrePush(env: NodeJS.ProcessEnv, ...refLines: string[]) {
  const refsFile = path.join(dir, ".pushed-refs")
  await fs.writeFile(refsFile, refLines.join("\n") + (refLines.length ? "\n" : ""), "utf8")
  return pExecFile("sh", ["-c", '".githooks/pre-push" < "$1"', "sh", refsFile], { cwd: dir, env })
}

/** The same run, with the remote git would pass as $1 — a name for a configured remote, a
 * URL for an anonymous push. The range bound is chosen from this argument. */
async function runPrePushRemote(env: NodeJS.ProcessEnv, remote: string, ...refLines: string[]) {
  const refsFile = path.join(dir, ".pushed-refs")
  await fs.writeFile(refsFile, refLines.join("\n") + (refLines.length ? "\n" : ""), "utf8")
  return pExecFile("sh", ["-c", '".githooks/pre-push" "$1" < "$2"', "sh", remote, refsFile], {
    cwd: dir,
    env,
  })
}

/** The base every fixture builds on: a manifest, an instruction file, one commit for HEAD. */
async function baseRepo() {
  await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
  await write("AGENTS.md", "# AGENTS.md\n")
  await commitAll("chore: base")
}

async function stub(command: string, body: string) {
  const rel = `.stub-bin/${command}`
  await write(rel, body)
  await fs.chmod(path.join(dir, rel), 0o755)
}

/** Only the unrelated audit/content checks are stubbed; discovery runs in the generated hook. */
async function stubEnv(extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  await stub("etymd", "#!/bin/sh\nexit 0\n")
  return {
    ...process.env,
    ...extra,
    PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
  }
}

/** A recording checker stand-in. The hook runs it inside the materialised tree, so the log
 * path travels by environment, never by relative filename. `--version` answers like the real
 * checker (optionally a chosen one) and is never recorded: the hook probes it once per push
 * for the re-baseline stamp, not as a check. */
async function recordShellcheck(version = "") {
  await stub(
    "shellcheck",
    `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  process.stdout.write("version: ${version}\\n")
  process.exit(0)
}
require("node:fs").appendFileSync(process.env.ETYMD_RECORD, JSON.stringify(process.argv.slice(2)) + "\\n")
`,
  )
}

describe.skipIf(!existsSync(CLI))("etymd gates — the written tier is derived and disclosed", () => {
  it("PINNED: a repo where no risk-tier rule can fire never gets a gate that cannot fail", async () => {
    // Documents only: no manifest to contradict a script claim, no state doc to fall behind.
    // `--fail-on risk` here would exit 0 on every push while reading as assurance.
    await write("AGENTS.md", "# AGENTS.md\n\nRead the design notes in `design/`.\n")

    const out = await gates()
    expect(await prePush()).toContain("--fail-on gap")
    expect(await prePush()).not.toContain("--fail-on risk")
    // Silent is the one option off the table: the output says the tier moved, and why.
    expect(out).toContain("no risk-tier finding can fire in this repo")
    // …and names the durable home for the tier, which is where the fix belongs.
    expect(out).toContain("gates.failOn")
  })

  it("leaves the tier at risk where a risk-tier rule is reachable", async () => {
    await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")

    const out = await gates()
    expect(await prePush()).toContain("--fail-on risk")
    expect(out).not.toContain("no risk-tier finding can fire")
  })

  it("PINNED: a recorded gates.failOn survives regeneration, and the output says where it came from", async () => {
    // The failure being fixed: a hand-chosen tier reverted by a generated-file change nobody
    // reads as policy. Config is a decision; the derivation may only choose between defaults.
    await write("AGENTS.md", "# AGENTS.md\n")
    await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
    await write(
      ".etymd/config.json",
      JSON.stringify({ gates: { failOn: "polish" } }, null, 2) + "\n",
    )

    const out = await gates()
    expect(await prePush()).toContain("--fail-on polish")
    expect(out).toContain(path.join(".etymd", "config.json"))
  })

  it("PINNED: a configured test command runs inside the GIT_* scrub, never the raw hook environment", async () => {
    // The class: git exports GIT_DIR/GIT_WORK_TREE/… to every hook, a child git inherits them
    // and ignores its cwd, and a hook-run suite that builds fixture repositories would operate
    // on the REAL repo. The step must be routed through the scrub, not merely accompanied by it.
    await write("AGENTS.md", "# AGENTS.md\n")
    await write(
      "package.json",
      JSON.stringify({ name: "demo", private: true, scripts: { test: "vitest run" } }, null, 2) +
        "\n",
    )
    await write(
      ".etymd/config.json",
      JSON.stringify({ gates: { commands: ["test"] } }, null, 2) + "\n",
    )

    await gates()
    const hook = await prePush()
    expect(hook).toContain("run_gate npm run test || exit 1")
    // Every exported GIT_* name is stripped, never a fixed list — git adds names over time.
    expect(hook).toContain("grep -o '^GIT_[A-Za-z0-9_]*'")
    // The companion note names the hazard, so a hand-written `.local` guard can do the same.
    expect(hook).toContain("GIT_* names")
  })

  it("the emitted scrub actually blinds a child git to the exported GIT_DIR", async () => {
    // A text-level assertion passes a broken scrub line; only running it proves the wrap works.
    const outer = path.join(dir, "outer")
    const inner = path.join(dir, "inner")
    for (const repo of [outer, inner]) {
      await fs.mkdir(repo, { recursive: true })
      await pExecFile("git", ["init", "-q"], { cwd: repo })
    }
    // Control: with GIT_DIR exported (the hook environment), the child git ignores its cwd —
    // this is the defect class the scrub exists to break.
    const dirty = await pExecFile("sh", ["-c", "cd inner && git rev-parse --git-dir"], {
      cwd: dir,
      env: { ...process.env, GIT_DIR: path.join(outer, ".git") },
    })
    expect(path.resolve(dir, dirty.stdout.trim())).toBe(path.join(outer, ".git"))
    // Scrubbed: the same environment, wrapped the way the generated hook wraps it — the child
    // resolves the repository from its working directory again.
    const clean = await pExecFile(
      "sh",
      [
        "-c",
        "cd inner && env $(env | grep -o '^GIT_[A-Za-z0-9_]*' | sed 's/^/-u /') git rev-parse --git-dir",
      ],
      { cwd: dir, env: { ...process.env, GIT_DIR: path.join(outer, ".git") } },
    )
    expect(path.resolve(inner, clean.stdout.trim())).toBe(path.join(inner, ".git"))
  })
})

describe.skipIf(!existsSync(CLI))(
  "etymd gates — the repo-owned seam cannot damage the repository",
  () => {
    it("PINNED: a pre-push seam building a fixture repo cannot re-initialise the real one", async () => {
      // The incident class this guard exists for: git exports GIT_DIR to every hook (a linked
      // worktree's gitdir, with no GIT_WORK_TREE beside it), the seam's test builds a scratch
      // repo with `git -C <tmp> init`, and the child git IGNORES its -C — it re-initialises the
      // REAL repository and, because that gitdir does not end in /.git, guesses the clone bare:
      // core.bare=true lands in the shared config and every checkout of the clone then refuses
      // every command. The seam call runs scrubbed (run_gate), so the child git resolves the
      // repository from its own working directory again; the tripwire would catch it besides.
      await baseRepo()
      await gates()
      const wt = path.join(dir, "wt")
      await pExecFile("git", ["worktree", "add", "-q", wt, "-b", "side"], {
        cwd: dir,
        env: GIT_ENV,
      })
      const seam = path.join(dir, ".githooks", "pre-push.local")
      await fs.writeFile(
        seam,
        '#!/bin/sh\ns=$(mktemp -d)\ngit -C "$s" init -q || true\nrm -rf "$s"\n',
      )
      await fs.chmod(seam, 0o755)
      const cfg = path.join(dir, ".git", "config")
      const head = await revParse("HEAD")
      // The push runs from the linked worktree: GIT_DIR names the worktree's gitdir, exactly as
      // git exports it — the environment that carried the defect.
      const worktreeEnv = {
        ...(await stubEnv()),
        GIT_DIR: path.join(dir, ".git", "worktrees", "wt"),
      }
      // Control — the same seam OUTSIDE the hook (the pre-scrub shape) does the damage, proving
      // the hazard is live in this setup so the hook run below cannot pass vacuously.
      await pExecFile(seam, [], { cwd: wt, env: worktreeEnv })
      expect((await pExecFile("git", ["config", "--file", cfg, "core.bare"])).stdout.trim()).toBe(
        "true",
      )
      await pExecFile("git", ["config", "--file", cfg, "core.bare", "false"])
      // The push itself: same environment, now through the generated hook.
      const refsFile = path.join(dir, ".pushed-refs")
      await fs.writeFile(refsFile, update("side", head, ZERO) + "\n")
      await pExecFile(
        "sh",
        ["-c", '"$1" origin url < "$2"', "sh", path.join(dir, ".githooks", "pre-push"), refsFile],
        { cwd: wt, env: worktreeEnv },
      )
      expect((await pExecFile("git", ["config", "--file", cfg, "core.bare"])).stdout.trim()).toBe(
        "false",
      )
      expect(await revParse("HEAD")).toBe(head)
    })

    it("PINNED: the commit-time seam still reads the --only index — no blanket scrub", async () => {
      // The counter-design, refused on purpose: scrubbing the pre-commit seam the way pre-push
      // is scrubbed would blind a staged-file guard to git's temporary index. `git commit --only
      // <path>` hands the hook GIT_INDEX_FILE pointing at an index of HEAD plus that one path;
      // a seam reading `git diff --cached` must see THAT index, not the real one holding
      // everything staged.
      await baseRepo()
      await write("a.txt", "base\n")
      await commitAll("chore: base")
      await gates()
      await write("b.txt", "b\n")
      await write("c.txt", "c\n")
      // The two files only — `git add .` would stage the generated .githooks too.
      await pExecFile("git", ["add", "b.txt", "c.txt"], { cwd: dir })
      // Control: outside the hook, the same staged read sees both files.
      const staged = await pExecFile("git", ["diff", "--cached", "--name-only"], { cwd: dir })
      expect(staged.stdout.trim().split("\n").sort()).toEqual(["b.txt", "c.txt"])
      await fs.writeFile(
        path.join(dir, ".githooks", "pre-commit.local"),
        '#!/bin/sh\ngit diff --cached --name-only > "$(dirname "$0")/../SEAM_INDEX"\n',
      )
      await fs.chmod(path.join(dir, ".githooks", "pre-commit.local"), 0o755)
      await pExecFile("git", ["commit", "-q", "--only", "c.txt", "-m", "test: only c"], {
        cwd: dir,
        env: GIT_ENV,
      })
      const seen = (await fs.readFile(path.join(dir, "SEAM_INDEX"), "utf8")).trim()
      expect(seen).toBe("c.txt")
      // The commit took only c, and b is still staged — the --only flow completed untouched.
      const names = await pExecFile("git", ["show", "--name-only", "--format=", "HEAD"], {
        cwd: dir,
      })
      expect(names.stdout.trim()).toBe("c.txt")
      expect(
        (await pExecFile("git", ["diff", "--cached", "--name-only"], { cwd: dir })).stdout,
      ).toBe("b.txt\n")
    })

    // Both sides wait for a signal so the second git runs strictly inside the guard's lifetime.
    async function duringPush(
      change: () => Promise<void>,
      guard = ":",
      prepare?: () => Promise<void>,
    ) {
      await baseRepo()
      await write("tracked.txt", "tip\n")
      await commitAll("chore: tip")
      await gates()
      const tip = await revParse("HEAD")
      await prepare?.()
      await write(
        ".githooks/pre-push.local",
        `#!/bin/sh
: > ready
tries=0
while [ ! -f resume ]; do
  tries=$((tries+1))
  [ "$tries" -lt 600 ] || exit 1
  sleep 0.1
done
${guard}
`,
      )
      await fs.chmod(path.join(dir, ".githooks", "pre-push.local"), 0o755)
      const push = runPrePush(await stubEnv(), update("main", tip, ZERO)).then(
        ({ stderr }) => ({ code: 0, stderr }),
        (e: { code: number; stderr: string }) => ({ code: e.code, stderr: e.stderr }),
      )
      try {
        await pExecFile("sh", ["-c", "until [ -f ready ]; do sleep 0.1; done"], {
          cwd: dir,
          timeout: 30_000,
        })
        await change()
      } finally {
        await write("resume", "")
        await push
      }
      return { tip, ...(await push) }
    }

    it("allows another commit during pre-push with a single notice and no rollback", async () => {
      const { code, stderr, tip } = await duringPush(async () => {
        await pExecFile("git", ["commit", "--allow-empty", "-m", "test: concurrent"], {
          cwd: dir,
          env: GIT_ENV,
        })
      })
      expect(code).toBe(0)
      expect(await revParse("HEAD^")).toBe(tip)
      expect(stderr.split("\n").filter((line) => line.includes("HEAD"))).toEqual([
        expect.stringContaining("commits added"),
      ])
      expect(stderr).not.toContain("update-ref")
    })

    it("names changed config keys during pre-push without printing values", async () => {
      const { code, stderr } = await duringPush(async () => {
        await pExecFile("git", ["config", "branch.side.remote", "origin\nprivate=value"], {
          cwd: dir,
        })
        await pExecFile("git", ["config", "branch.side.merge", "refs/heads/topic"], { cwd: dir })
      })
      expect(code).toBe(0)
      expect(stderr).toMatch(/config.*branch\.side\.merge.*branch\.side\.remote/)
      expect(stderr).not.toMatch(/private|refs\/heads\/topic|core\.bare/)
    })

    it("redacts a changed config key whose subsection is a URL, during pre-push", async () => {
      // A Git URL rewrite keeps its credentials in the key itself, so naming the key is
      // printing the password. The section and the setting stay; the URL does not.
      const { code, stderr } = await duringPush(async () => {
        await pExecFile(
          "git",
          [
            "config",
            "url.https://reader:dusk-harbor-7f3a@example.invalid/.insteadOf",
            "git@example.invalid:",
          ],
          { cwd: dir },
        )
      })
      expect(code).toBe(0)
      expect(stderr).toMatch(/config keys changed.*url\.<redacted>\.insteadof/)
      expect(stderr).not.toContain("dusk-harbor-7f3a")
    })

    it("refuses a concurrent core.bare change during pre-push and names its remedy", async () => {
      const { code, stderr } = await duringPush(async () => {
        await pExecFile("git", ["config", "core.bare", "true"], { cwd: dir })
      })
      expect(code).toBe(1)
      expect(stderr).toContain("changed while the guard ran")
      expect(stderr).toMatch(/restore: git config --file .* core.bare false/)
    })

    it("refuses a detached HEAD moved to one of its descendants during pre-push", async () => {
      // A detached HEAD names no branch. Two empty names compare equal, so without the
      // branch the ancestor test says nothing about where the checkout went.
      const { code, stderr } = await duringPush(
        async () => {
          await pExecFile("git", ["checkout", "-q", "--detach", "ahead"], { cwd: dir })
        },
        ":",
        async () => {
          await pExecFile("git", ["checkout", "-q", "-b", "ahead"], { cwd: dir, env: GIT_ENV })
          await pExecFile("git", ["commit", "--allow-empty", "-m", "test: ahead"], {
            cwd: dir,
            env: GIT_ENV,
          })
          await pExecFile("git", ["checkout", "-q", "--detach", "main"], {
            cwd: dir,
            env: GIT_ENV,
          })
        },
      )
      expect(code).toBe(1)
      expect(stderr).toContain("changed while the guard ran")
      expect(stderr).toContain("HEAD moved")
      expect(stderr).not.toContain("HEAD advanced")
      expect(stderr).not.toContain("update-ref")
    })

    it("refuses a rewritten tip during pre-push without suggesting its removal", async () => {
      const { code, stderr } = await duringPush(async () => {
        await pExecFile("git", ["commit", "--amend", "-m", "test: replacement"], {
          cwd: dir,
          env: GIT_ENV,
        })
      })
      expect(code).toBe(1)
      expect(stderr).toContain("HEAD moved")
      expect(stderr).toContain("another process")
      expect(stderr).not.toContain("update-ref")
    })

    it("refuses a rewind during pre-push without assigning blame", async () => {
      const { code, stderr } = await duringPush(async () => {
        await pExecFile("git", ["config", "branch.side.remote", "origin"], { cwd: dir })
      }, "git reset --soft HEAD^")
      expect(code).toBe(1)
      expect(stderr).toContain("changed while the guard ran")
      expect(stderr).toContain("another process")
      expect(stderr).toContain("restoring drops no commits")
      expect(stderr).not.toContain(".local changed")
    })

    it("PINNED: a seam that rewrites the repository is refused, naming the change and the remedy", async () => {
      // The scrub covers the known vector; the tripwire covers every other one, whatever the
      // cause. A seam that flips core.bare on purpose exits 0 — its own checks "passed" — and
      // the hook still refuses, because a repository rewritten by its own gate is damage no
      // green check excuses.
      await baseRepo()
      await gates()
      await fs.writeFile(
        path.join(dir, ".githooks", "pre-push.local"),
        "#!/bin/sh\ngit config core.bare true\n",
      )
      await fs.chmod(path.join(dir, ".githooks", "pre-push.local"), 0o755)
      const head = await revParse("HEAD")
      let refusal: { code: number; stderr: string } | undefined
      try {
        await runPrePush(await stubEnv(), update("main", head, ZERO))
      } catch (e) {
        const err = e as { code: number; stderr: string }
        refusal = { code: err.code, stderr: err.stderr ?? "" }
      }
      expect(refusal?.code).toBe(1)
      expect(refusal?.stderr).toContain("changed while the guard ran")
      expect(refusal?.stderr).toContain("core.bare: 'false' → 'true'")
      // The refusal names the remedy in the form that still runs once the repo reads bare.
      // git resolves the physical path (/var → /private/var on macOS), so the assertion reads
      // the config through the same resolution.
      expect(refusal?.stderr).toContain(
        `git config --file "${await fs.realpath(path.join(dir, ".git", "config"))}" core.bare false`,
      )
    })

    /** Commit through the generated pre-commit with the given guard; resolves to the refusal. */
    async function commitThroughSeam(guard: string): Promise<{ code: number; stderr: string }> {
      const seam = path.join(dir, ".githooks", "pre-commit.local")
      await fs.writeFile(seam, guard)
      await fs.chmod(seam, 0o755)
      return pExecFile("git", ["commit", "-q", "-m", "test: through the seam"], {
        cwd: dir,
        env: GIT_ENV,
      }).then(
        () => ({ code: 0, stderr: "" }),
        (e: { code: number; stderr: string }) => ({ code: e.code, stderr: e.stderr }),
      )
    }

    const headRef = async () =>
      (await pExecFile("git", ["symbolic-ref", "-q", "HEAD"], { cwd: dir })).stdout.trim()

    it("PINNED: a seam that switches branch at the same commit is refused, and the remedy switches back", async () => {
      // The hash alone cannot see it: another branch at the same commit reads identical, and
      // the commit then lands on a branch its author never chose.
      await baseRepo()
      await gates()
      await write("work.txt", "staged\n")
      await pExecFile("git", ["add", "work.txt"], { cwd: dir })
      const before = await headRef()
      const tip = await revParse("HEAD")
      const refusal = await commitThroughSeam(
        "#!/bin/sh\ngit branch other && git symbolic-ref HEAD refs/heads/other\n",
      )
      expect(refusal.code).toBe(1)
      expect(refusal.stderr).toContain("changed while the guard ran")
      expect(refusal.stderr).toContain(`${before} → refs/heads/other`)
      expect(await revParse("refs/heads/other")).toBe(tip)
      const remedy = refusal.stderr.match(/restore: (git symbolic-ref .+)/)?.[1] ?? ""
      expect(remedy).toBe(`git symbolic-ref HEAD '${before}'`)
      await pExecFile("sh", ["-c", remedy], { cwd: dir })
      expect(await headRef()).toBe(before)
      const staged = await pExecFile("git", ["diff", "--cached", "--name-only"], { cwd: dir })
      expect(staged.stdout.trim()).toBe("work.txt")
    })

    it("a seam that attaches a detached HEAD at the same commit is refused, and the remedy detaches it", async () => {
      await baseRepo()
      await gates()
      const tip = await revParse("HEAD")
      await pExecFile("git", ["checkout", "-q", "--detach"], { cwd: dir })
      await write("work.txt", "staged\n")
      await pExecFile("git", ["add", "work.txt"], { cwd: dir })
      const refusal = await commitThroughSeam(
        "#!/bin/sh\ngit branch other && git symbolic-ref HEAD refs/heads/other\n",
      )
      expect(refusal.code).toBe(1)
      expect(refusal.stderr).toContain("<detached> → refs/heads/other")
      const remedy = refusal.stderr.match(/restore: (git update-ref .+)/)?.[1] ?? ""
      expect(remedy).toBe(`git update-ref --no-deref HEAD ${tip}`)
      await pExecFile("sh", ["-c", remedy], { cwd: dir })
      await expect(headRef()).rejects.toMatchObject({ code: 1 })
      expect(await revParse("HEAD")).toBe(tip)
    })

    it("PINNED: the remedy for a moved HEAD keeps the staged and unstaged work it was refused over", async () => {
      // The refusal arrives in the middle of a commit, so the tree holds exactly the work no
      // reflog knows about. A remedy that resets the files destroys what the hook protected.
      await baseRepo()
      await write("tracked.txt", "one\n")
      await commitAll("chore: tracked")
      await gates()
      await write("staged.txt", "staged\n")
      await pExecFile("git", ["add", "staged.txt"], { cwd: dir })
      await write("tracked.txt", "one\nunstaged edit\n")
      const tip = await revParse("HEAD")
      const rewound = await revParse("HEAD~1")
      const refusal = await commitThroughSeam(
        '#!/bin/sh\ngit update-ref HEAD "$(git rev-parse HEAD~1)"\n',
      )
      expect(refusal.code).toBe(1)
      expect(refusal.stderr).toContain("HEAD moved")
      expect(refusal.stderr).not.toContain("--hard")
      const remedy = refusal.stderr.match(/restore: (git update-ref .+)/)?.[1] ?? ""
      expect(remedy).toBe(`git update-ref HEAD ${tip} ${rewound}`)
      await pExecFile("sh", ["-c", remedy], { cwd: dir })
      expect(await revParse("HEAD")).toBe(tip)
      expect(await fs.readFile(path.join(dir, "tracked.txt"), "utf8")).toBe("one\nunstaged edit\n")
      const staged = await pExecFile("git", ["diff", "--cached", "--name-only"], { cwd: dir })
      expect(staged.stdout.trim()).toBe("staged.txt")
    })

    it("the rewind remedy stops when a commit landed before anyone ran it", async () => {
      // The remedy arrives in scrollback and runs minutes later. Without the commit it
      // expects HEAD to be at, it would quietly drop whatever was committed in between.
      await baseRepo()
      await write("tracked.txt", "one\n")
      await commitAll("chore: tracked")
      await gates()
      await write("staged.txt", "staged\n")
      await pExecFile("git", ["add", "staged.txt"], { cwd: dir })
      const tip = await revParse("HEAD")
      const rewound = await revParse("HEAD~1")
      const refusal = await commitThroughSeam(
        '#!/bin/sh\ngit update-ref HEAD "$(git rev-parse HEAD~1)"\n',
      )
      expect(refusal.code).toBe(1)
      const remedy = refusal.stderr.match(/restore: (git update-ref .+)/)?.[1] ?? ""
      expect(remedy).toBe(`git update-ref HEAD ${tip} ${rewound}`)
      await fs.rm(path.join(dir, ".githooks", "pre-commit.local"))
      await write("later.txt", "later\n")
      await commitAll("chore: later")
      const later = await revParse("HEAD")
      await expect(pExecFile("sh", ["-c", remedy], { cwd: dir })).rejects.toMatchObject({
        code: 128,
        stderr: expect.stringContaining("but expected"),
      })
      expect(await revParse("HEAD")).toBe(later)
    })
  },
)

// Behavioral runs below prove blocking/clean against the REAL checker — only where it exists.
let hasShellcheck = false
try {
  execSync("command -v shellcheck", { stdio: "ignore" })
  hasShellcheck = true
} catch {
  /* not on PATH — the hook's own absent-checker branch covers that case */
}

/** The discovery fixture: files the test wrote, plus a manifest, an instruction file, one
 * script, and fresh gates. Nothing is committed yet — `commitFixture` does that, once. */
async function fixture(): Promise<NodeJS.ProcessEnv> {
  await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
  await write("AGENTS.md", "# AGENTS.md\n")
  await write("scripts/run", "#!/bin/sh\necho ok\n")
  await pExecFile("git", ["add", "."], { cwd: dir })
  await gates()
  return stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })
}

/** Commit everything as ONE commit and return the refs line that pushes it as a new branch.
 * The hook reads commits, not the working tree, so a fixture counts only once committed.
 * --no-verify: the generated pre-commit is not what these tests exercise. `stage: false` commits
 * the index as the test left it — `git add .` would drop an entry with no worktree file behind
 * it, such as a hand-staged submodule. */
async function commitFixture({ stage = true } = {}): Promise<string> {
  if (stage) await pExecFile("git", ["add", "."], { cwd: dir })
  await pExecFile("git", ["commit", "-q", "--no-verify", "-m", "chore: fixture"], {
    cwd: dir,
    env: GIT_ENV,
  })
  return update("main", await revParse("HEAD"), ZERO)
}

/** Every argument list the recording checker received, one per invocation. */
async function recorded(): Promise<string[][]> {
  return (await fs.readFile(path.join(dir, "shellcheck.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
}

describe.skipIf(!existsSync(CLI))("etymd gates — shell discovery fails closed", () => {
  it.skipIf(!hasShellcheck)(
    "checks an extensionless script after a long tracked non-shell path",
    async () => {
      // BSD xargs -I caps each replaced argument at 255 bytes. Repeating this filename inside
      // sh -c exceeds that cap; the old trailing sort hid the failure and the later warning.
      await baseRepo()
      await write(`docs/${"a".repeat(100)}.txt`, "ordinary text\n")
      await write("z-later", "#!/bin/sh\nnever_used=1\necho ok\n")
      await commitAll("chore: scripts")
      await gates()
      const env = await stubEnv()
      const base = await revParse("HEAD~1")
      const head = await revParse("HEAD")

      await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
        code: 1,
        stdout: expect.stringContaining("SC2034"),
      })
    },
  )

  it.skipIf(!hasShellcheck)(
    "a shell script whose own path crosses the BSD xargs -I cap stays in the set and blocks",
    async () => {
      // 125 bytes across two components, each under the filesystem's name-length limit. The
      // old -I{} discovery could not assemble a command line carrying a path this long, so the
      // script silently left the checked set — no error, no coverage line.
      const long = `docs/${"d".repeat(90)}/tool-${"t".repeat(24)}`
      await write(long, "#!/bin/sh\nnever_used=1\necho ok\n")
      const env = await fixture()
      const pushed = await commitFixture()

      const failure = await runPrePush(env, pushed).then(
        () => {
          throw new Error("expected the long-path script to block the push")
        },
        (error) => error,
      )
      expect(failure.code).toBe(1)
      // The checker's report names the file it read — set membership and the block in one fact.
      expect(failure.stdout).toContain("SC2034")
      expect(failure.stdout).toContain(long)
    },
  )

  it("passes whitespace, quotes and leading hyphens unchanged to the checker", async () => {
    const names = [
      "-leading",
      "tools/a 'single' \"double\" $(false) `false`",
      "tools/tab\tand\nline",
    ]
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    for (const name of names) await write(name, "#!/bin/sh\necho ok\n")
    await commitAll("chore: scripts")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")

    await runPrePush(env, update("main", head, base))
    const calls = (await fs.readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    // One invocation carries every name (was two: a blocking pass, then the same files again
    // for advice) — the verdict and the advice come from the same run now.
    expect(calls).toHaveLength(1)
    const only = calls[0] as string[]
    expect(only).toContain("style")
    expect(only).toContain("gcc")
    // ./ also prevents a filename from being interpreted as an option by the checker.
    expect(only.filter((arg) => arg.startsWith("./")).sort()).toEqual(
      [...names, "scripts/run"].map((name) => `./${name}`).sort(),
    )
  })

  it("PINNED: a tracked name carrying $(…) reaches the scan as data, never as code", async () => {
    // The defect this pins: the -I{} discovery interpolated each filename into a double-quoted
    // shell string, so one commit of a name like the one below executed on every push. The
    // marker makes execution observable — if the old shape ran, the payload fires with the
    // hook's cwd at the repo root and `pwned` lands beside these fixtures. The payload carries
    // no slash: a path separator cannot occur inside a filename, only inside what it executes.
    const hostile = "tool/sub$(touch pwned).sh"
    await write(hostile, "#!/bin/sh\necho ok\n")
    await write("tool/plain.sh", "#!/bin/sh\necho ok\n")
    await write("tool/not-a-script.txt", "no shebang here\n")
    const env = await fixture()
    // The shape itself, pinned on the generated bytes: every xargs INVOCATION is -I-free
    // (names move as arguments, never as replacements inside a quoted script). Prose that
    // names the retired shape is exempt — only command position counts.
    const hook = await prePush()
    const xargsLines = hook
      .split("\n")
      .filter((line) => /^\s*(\( cd "\$tree" && )?xargs\b/.test(line))
    expect(xargsLines.length).toBeGreaterThan(0)
    for (const line of xargsLines) expect(line).not.toMatch(/-I/)
    await recordShellcheck()
    const pushed = await commitFixture()

    await runPrePush(env, pushed)
    expect(existsSync(path.join(dir, "pwned"))).toBe(false)
    for (const args of await recorded()) {
      // Byte-for-byte arrival: the substitution survives into the checked set instead of being
      // mangled by re-quoting, the plain script is beside it, and the non-script is not.
      expect(args).toContain(`./${hostile}`)
      expect(args).toContain("./tool/plain.sh")
      expect(args.some((arg) => arg.includes("not-a-script"))).toBe(false)
    }
  })

  // Each stub also asserts the message of the step it means to break: a failing `git` (or
  // `grep`) on PATH disturbs other hook steps too, so "the hook blocked" alone would not prove
  // the discovery step caused it. The stubs go on PATH only after the fixture is committed, so
  // they break the push, never the setup. ETYMD_RECORD stays set: a regression that reached
  // the checker after partial discovery would write the log, not throw before it.
  it.each([
    ["git", "etymd: could not enumerate the commits being pushed for shellcheck"],
    ["head", "etymd: cannot read tracked file for shellcheck:"],
    // awk is the classifier's matcher: it reads each candidate's interpreter, and a failed
    // read must block like the failed grep it replaced, never pass as "not a shell script".
    ["awk", "etymd: shell script discovery failed"],
    ["xargs", "etymd: shell script discovery failed"],
  ])("blocks when %s fails during discovery, even after partial output", async (command, step) => {
    const env = await fixture()
    await recordShellcheck()
    const pushed = await commitFixture()
    await stub(
      command,
      `#!/bin/sh
${command === "git" ? "printf 'scripts/run\\0'" : command === "head" ? "printf '#!/bin/sh\\n'" : ":"}
echo "forced discovery failure" >&2
exit 23
`,
    )

    const run = runPrePush(env, pushed)
    await expect(run).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("forced discovery failure"),
    })
    await expect(run).rejects.toMatchObject({
      stderr: expect.stringContaining(step),
    })
    expect(existsSync(path.join(dir, "shellcheck.jsonl"))).toBe(false)
  })

  it("PINNED: a staged ls-tree record whose path escapes the tree refuses — every consuming arm", async () => {
    // --config, --context and --commit each write tracked bytes into the scratch tree at
    // the record's path; a hand-forged or corrupted tree entry whose name carries .. (git's
    // own writers refuse it, so it can only arrive as a forged object) would write outside
    // the tree the gate built. The guard sits before any byte moves, in every arm that
    // consumes a record path.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const discover = path.join(dir, ".githooks", "discover-shell-scripts.sh")
    const tree = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-staging-tree-"))
    const work = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-staging-work-"))
    const sha = await revParse("HEAD")
    const blob = await revParse("HEAD:scripts/run")
    // --context reads this before its record loop; an invocation without it would exit 1
    // for a reason this test is not about.
    await fs.writeFile(path.join(work, "source-names"), "")

    // The control: a plain relative path still stages, as it always has.
    await pExecFile("sh", [discover, "--commit", work, tree, sha, `${sha}:scripts/run`], {
      cwd: dir,
    })
    expect(existsSync(path.join(tree, "scripts", "run"))).toBe(true)

    const escaping = ["../evil.sh", "a/../../evil.sh", "/abs.sh", "./dot.sh"]
    for (const bad of escaping) {
      const res = spawnSync("sh", [discover, "--commit", work, tree, sha, `${sha}:${bad}`], {
        cwd: dir,
        encoding: "utf8",
      })
      expect(res.status, `--commit must refuse ${bad}`).toBe(1)
      expect(res.stderr).toContain("does not stay inside")
    }
    for (const arm of ["--config", "--context"]) {
      const res = spawnSync("sh", [discover, arm, work, tree, `100644 ${blob}\t../evil.sh`], {
        cwd: dir,
        encoding: "utf8",
      })
      expect(res.status, `${arm} must refuse an escaping record path`).toBe(1)
      expect(res.stderr).toContain("does not stay inside")
    }
  })

  it("PINNED: the pushed commit is the read — a deleted working-tree copy neither dodges the gate nor blocks it", async () => {
    // The earlier shape inverted this: the working tree was never the right read. Deleting the
    // only working-tree copy of a script must not skip the commit's copy — and must not break
    // an unrelated push the way a tree-reading gate did.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: scripts")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")
    await fs.unlink(path.join(dir, "scripts/run"))

    await runPrePush(env, update("main", head, base))
    const calls = await recorded()
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) expect(args).toContain("./scripts/run")
  })

  it("discovers and checks its own classifier once the gates are tracked", async () => {
    // The classifier is the gate's most intricate code; kept inside a single-quoted sh -c
    // string, no linter ever saw it. As a shebanged tracked file it must land in the very
    // set it computes — the gate checks itself.
    const env = await fixture()
    await recordShellcheck()
    const pushed = await commitFixture()

    await runPrePush(env, pushed)
    const calls = await recorded()
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) {
      expect(args).toContain("./.githooks/discover-shell-scripts.sh")
      expect(args).toContain("./.githooks/pre-push")
    }
  })

  it("skips symlink and submodule entries, and says so", async () => {
    // A submodule entry and a symlink, both committed: neither carries script bytes of its own
    // (a link's target is a tracked path, checked under its own name), so neither blocks — but
    // both are disclosed, never silent.
    await write("scripts/keep", "#!/bin/sh\necho ok\n")
    const env = await fixture()
    await recordShellcheck()
    await fs.symlink("nowhere-at-all", path.join(dir, "dangling"))
    await pExecFile("git", ["add", "."], { cwd: dir })
    await pExecFile(
      "git",
      ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendored`],
      { cwd: dir },
    )
    const pushed = await commitFixture({ stage: false })

    const { stdout } = await runPrePush(env, pushed)
    expect(stdout).toContain("2 tracked path(s) that are symlinks or submodule entries")
    for (const args of await recorded()) {
      expect(args).toContain("./scripts/keep")
      expect(args).not.toContain("./dangling")
      expect(args).not.toContain("./vendored")
    }
  })

  it("refuses loudly when a pre-push older than the classifier calls it in the old form", async () => {
    // A hand-edited pre-push is kept across a regeneration while its classifier is replaced.
    // The old call shape must stop the push with a way out — never classify nothing and pass.
    const env = await fixture()
    const discoverOld = path.join(dir, ".githooks", "discover-shell-scripts.sh")
    await expect(
      pExecFile(discoverOld, [path.join(dir, "scratch"), "scripts/run"], { cwd: dir, env }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("run 'etymd gates'") })
  })

  it("treats only the first line as a shebang, so docs embedding one are not scripts", async () => {
    // The shebang read is byte-bounded; a naive bound would let `#!/bin/sh` on a LATER line
    // of a document match the pattern and feed the whole document to the checker.
    await write("docs/example.md", "# Notes\n\n```sh\n#!/bin/sh\necho hi\n```\n")
    const env = await fixture()
    await recordShellcheck()
    const pushed = await commitFixture()

    await runPrePush(env, pushed)
    for (const args of await recorded()) {
      expect(args).not.toContain("./docs/example.md")
    }
  })

  it("the classifier header states the interface the hook actually invokes", async () => {
    // The header is the spec the next pack maintainer reads: the 2026-09-28 review caught it
    // numbering a mode as "the second" twice. This pins header and invocation to the same
    // claim — every mode the hook dispatches appears in the header's call list, and every
    // mode the header names is one the hook actually invokes — so neither can drift.
    await baseRepo()
    await write("tool/run.sh", "#!/bin/sh\necho ok\n")
    await pExecFile("git", ["add", "."], { cwd: dir })
    await gates()
    const hook = await prePush()
    const classifier = await fs.readFile(
      path.join(dir, ".githooks", "discover-shell-scripts.sh"),
      "utf8",
    )
    expect(classifier).toContain("Four calls per commit")
    for (const mode of ["--config", "--skips", "--commit", "--context"]) {
      expect(hook).toContain(`"$discover" ${mode}`)
      expect(classifier).toContain(mode)
    }
  })

  /** A kept pre-push of an older pack, beside the classifier of that same pack.
   *
   * The pair `gates` just wrote is re-stamped as pack 28: the hook loses every line a later
   * pack added for its own lists and gains a hand-written step (so its digest no longer
   * proves it), while the classifier keeps a proof-valid stamp of that pack. Nothing here runs
   * the hook; `gates` reads both as text. */
  async function olderPair(): Promise<{ hook: string; classifier: string; out: string }> {
    await baseRepo()
    await write("tool/run.sh", "#!/bin/sh\necho ok\n")
    await pExecFile("git", ["add", "."], { cwd: dir })
    await gates()
    const hookPath = path.join(dir, ".githooks", "pre-push")
    const classifierPath = path.join(dir, ".githooks", "discover-shell-scripts.sh")
    const [hook, classifier] = await Promise.all([
      fs.readFile(hookPath, "utf8"),
      fs.readFile(classifierPath, "utf8"),
    ])
    const olderHook = hook
      .split("\n")
      .filter(
        (line) =>
          !/^# etymd:generated /.test(line) &&
          !/scripts-env-|scripts-ksh|ksh-alias-count/.test(line),
      )
      .join("\n")
    const body = classifier.slice(0, classifier.lastIndexOf("# etymd:generated"))
    const olderClassifier = `${body}# etymd:generated pack-v28 ${createHash("sha256").update(body).digest("hex").slice(0, 16)}\n`
    await fs.writeFile(
      hookPath,
      `${olderHook}# a step this repository added by hand\n# etymd:generated pack-v28 0000000000000000\n`,
    )
    await fs.writeFile(classifierPath, olderClassifier)
    return { hook: hookPath, classifier: classifierPath, out: olderClassifier }
  }

  it("keeps the classifier with a kept pre-push when both come from one pack", async () => {
    // The hook hands the checker the lists the classifier files, and only two files from one
    // pack agree on their names. A regeneration that replaced the classifier under a kept hook
    // filed scripts under names that hook never reads: counted in its heading, never checked,
    // never named. The pair stays together instead.
    const { classifier, out: older } = await olderPair()

    const stdout = await gates()

    expect(await fs.readFile(classifier, "utf8")).toBe(older)
    expect(stdout).toContain(
      "kept .githooks/discover-shell-scripts.sh with the kept .githooks/pre-push",
    )
  })

  it("restores the executable bit on a classifier it keeps", async () => {
    // A kept file never passes through the write that sets its mode. The hook executes the
    // classifier, so a kept copy without the bit is a gate that cannot start its checker.
    const { classifier } = await olderPair()
    await fs.chmod(classifier, 0o644)

    const stdout = await gates()

    expect((await fs.stat(classifier)).mode & 0o100).toBe(0o100)
    expect(stdout).toContain("executable bit")
  })

  it("names the lists a kept pre-push never reads when the pair cannot be kept whole", async () => {
    // No classifier of the kept hook's pack on disk: the installed one has to be written, so
    // the run says what the kept hook will not read, rather than leaving a gate that counts.
    const { classifier } = await olderPair()
    await fs.unlink(classifier)

    const stdout = await gates()

    expect(stdout).toContain("never reads scripts-ksh, scripts-env-")
    expect(stdout).toContain("not checked")
    expect(await fs.readFile(classifier, "utf8")).toContain("pack-v")
  })

  it("names a list the kept pre-push only creates and never hands to the checker", async () => {
    // The failure being fixed: any mention of a list path counted as reading it. A hook that
    // truncates every list and then never passes one to the checker was called whole, so a
    // script the classifier filed there was counted and never checked, with no line said.
    await baseRepo()
    await write("tool/run.sh", "#!/bin/sh\necho ok\n")
    await pExecFile("git", ["add", "."], { cwd: dir })
    await gates()
    const hookPath = path.join(dir, ".githooks", "pre-push")
    const whole = await fs.readFile(hookPath, "utf8")
    expect(whole).toContain(': > "$shellcheck_tmp/scripts-ksh"')
    const edited = whole
      .split("\n")
      .filter(
        (line) =>
          !line.includes('sc_run "$shellcheck_tmp/scripts-ksh"') &&
          !/^# etymd:generated /.test(line),
      )
      .join("\n")
    await fs.writeFile(
      hookPath,
      `${edited}# a step this repository added by hand\n# etymd:generated pack-v28 0000000000000000\n`,
    )
    await fs.unlink(path.join(dir, ".githooks", "discover-shell-scripts.sh"))

    const stdout = await gates()

    expect(stdout).toContain("never reads scripts-ksh — ")
  })

  // Merge 2026-10-02: the branch's "repointing a symlink classifies the bytes the link now
  // ships" pin was dropped — the merged gate keeps the shipped design where a symlink is a
  // disclosed skip and its target is checked under its own path ("skips symlink and submodule
  // entries, and says so" below). The narrower coverage gap (a repointed link whose target
  // otherwise changes nothing) is named in the merge commit for a deliberate follow-up.
  // Merge 2026-10-02: the branch's "sourced helpers resolve through the checker, not a
  // hook-side parser" pin was dropped — the merged gate keeps the shipped staging pipeline
  // (source lines read from staged files, helpers staged as raw blobs until nothing new is
  // sourced), pinned by the external-sources series in "the range being pushed" below. The
  // checker-resolves alternative stays recorded in the merge commit as a direction to weigh.

  // The one-run verdict tests below were rewritten for this branch's per-commit ranges —
  // the originals drove the gate over the working tree. The quiet-set case was not ported:
  // "a delete-only push has nothing to check and says so" below pins the same behaviour
  // where the range design actually decides it.
  it.skipIf(!hasShellcheck)(
    "one run is both verdict and advice: a warning blocks, a style note does not",
    async () => {
      await write("scripts/warn", "#!/bin/sh\nnever_used=1\necho ok\n")
      await write("scripts/style", '#!/bin/sh\nx=`date`\necho "$x"\n')
      const env = await fixture()
      const pushed = await commitFixture()

      const failure = await runPrePush(env, pushed).then(
        () => {
          throw new Error("expected the warning to block the push")
        },
        (error) => error,
      )
      expect(failure.code).toBe(1)
      // The blocking verdict names its finding; the advice block is never reached, so the
      // verdict is not reprinted below the bar it already enforced.
      expect(failure.stdout).toContain("SC2034")
      expect(failure.stdout).not.toContain("style/info (not blocking)")
    },
  )

  it.skipIf(!hasShellcheck)(
    "a SHELLCHECK_OPTS format override cannot soften the verdict",
    async () => {
      // The environment's -f replaces the gate's own format flag, and the one-run parser reads
      // gcc lines: under '-f json' a warning-level finding reached the advice block and the
      // push passed. The override is stripped from the gate's run, and the strip is said.
      await write("scripts/warn", "#!/bin/sh\nnever_used=1\necho ok\n")
      const env = await fixture()
      const pushed = await commitFixture()

      const failure = await runPrePush({ ...env, SHELLCHECK_OPTS: "-f json" }, pushed).then(
        () => {
          throw new Error("expected the warning to block the push under a format override")
        },
        (error) => error,
      )
      expect(failure.code).toBe(1)
      expect(failure.stdout).toContain("SC2034")
      expect(failure.stdout).toContain("SHELLCHECK_OPTS")
    },
  )

  it("PINNED: a SHELLCHECK_OPTS token carrying a glob reaches the checker verbatim — the strip loop does not expand it", async () => {
    // The unquoted expansion word-splits AND path-expands: a token like pack* was
    // rewritten to whatever the glob matched in the repo root (package.json sits there)
    // before the strip loop ever saw it — the caller's option silently replaced by a
    // filename. Globbing is off for exactly that loop; the word-splitting (one token per
    // word, as the checker reads them itself) stays. The checker stand-in records the
    // SHELLCHECK_OPTS it received, token by token.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    await stub(
      "shellcheck",
      [
        "#!/usr/bin/env node",
        'if (process.argv.includes("--version")) {',
        '  process.stdout.write("version: 1.0.0\\n")',
        "  process.exit(0)",
        "}",
        'require("node:fs").appendFileSync(process.env.ETYMD_RECORD, JSON.stringify((process.env.SHELLCHECK_OPTS ?? "").split(/ +/)) + "\\n")',
        "process.exit(0)",
        "",
      ].join("\n"),
    )
    const log = path.join(dir, "sc-opts.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log, SHELLCHECK_OPTS: "pack* --format=gcc extra=1" })

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    const tokens = (await fs.readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[])
      .flat()
    // The token survived as itself — not expanded against the repo root.
    expect(tokens).toContain("pack*")
    expect(tokens).not.toContain("package.json")
    // Multi-word still splits, one token per word.
    expect(tokens).toContain("extra=1")
    // The format/severity strip still drops the override and says so out loud.
    expect(tokens).not.toContain("--format=gcc")
    expect(stdout).toContain("SHELLCHECK_OPTS")
  })

  it.skipIf(!hasShellcheck)(
    "a style-only script passes the push and keeps its advice",
    async () => {
      await write("scripts/style", '#!/bin/sh\nx=`date`\necho "$x"\n')
      const env = await fixture()
      const pushed = await commitFixture()

      const { stdout } = await runPrePush(env, pushed)
      expect(stdout).toContain("style/info (not blocking)")
      expect(stdout).toMatch(/SC\d{4}/)
    },
  )

  it("a shebang-only file with no trailing newline is still a script", async () => {
    // The first-line read must yield the partial line even without its newline — a
    // final-line-only shebang is a script like any other, not a silent coverage hole.
    await write("scripts/eol-less", "#!/bin/sh")
    const env = await fixture()
    await recordShellcheck()
    const pushed = await commitFixture()

    await runPrePush(env, pushed)
    const calls = await recorded()
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) expect(args).toContain("./scripts/eol-less")
  })

  it("PINNED: a failed tree cleanup after passed checks leaves the named residue on disk", async () => {
    // The branch promises the tree can be found and removed — and then exited into the
    // subshell's own exit trap, which removed the scratch root in the same breath: the
    // hook broke the promise its message had just made. The traps are now cleared BEFORE
    // the message, so the scratch really survives. Only a stubbed rm failing exactly the
    // per-commit tree (delegating the rest, the trap's root removal included) tells the
    // two behaviours apart — a genuinely unremovable tree would fail inside the trap too.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    await stub("shellcheck", "#!/bin/sh\nexit 0\n")
    await stub(
      "rm",
      [
        "#!/bin/sh",
        'case "$*" in',
        '  (*"/commit."*) exit 1 ;;',
        "esac",
        'exec /bin/rm "$@"',
        "",
      ].join("\n"),
    )
    // The hook's scratch root lives in a directory this test owns, under the fixture, so the
    // fixture's own teardown is the only cleanup. Through a stub, because macOS mktemp answers
    // a bare -d from the per-user temp directory whatever TMPDIR says. The space in the name is
    // on purpose: a path read back out of the message must survive one.
    const scratch = path.join(dir, "hook scratch")
    await fs.mkdir(scratch)
    await stub(
      "mktemp",
      [
        "#!/bin/sh",
        '[ "$*" = "-d" ] && exec /usr/bin/mktemp -d "$HOOK_SCRATCH/root.XXXXXX"',
        'exec /usr/bin/mktemp "$@"',
        "",
      ].join("\n"),
    )
    const env = await stubEnv({ HOOK_SCRATCH: scratch })

    const failure = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    ).then(
      () => {
        throw new Error("expected the failed cleanup to refuse the push")
      },
      (error) => error,
    )
    expect(failure.code).toBe(1)
    expect(failure.stderr).toContain("could not remove the checked tree")
    expect(failure.stderr).toContain("the tree is left in place for removal by hand")
    const residue =
      failure.stderr.match(/could not remove the checked tree (.+) — cleanup/)?.[1] ?? ""
    expect(residue).not.toBe("")
    expect(existsSync(residue)).toBe(true)
    // The scratch root survived with the tree (the trap was cleared, not re-aimed). Nothing is
    // deleted by a name read out of the message: a misread name would delete someone else's
    // directory. Both sit under the fixture, whose teardown takes them.
    expect(residue.startsWith(scratch + path.sep)).toBe(true)
  })
})

describe.skipIf(!existsSync(CLI))(
  "etymd gates — the range being pushed, not the tree or the tip",
  () => {
    // Merge 2026-10-02: the branch's "a refusal over an unresolved source names the source"
    // pin was dropped with the checker-resolves design it tested; the merged gate stages what
    // resolves and refuses on the finding that remains, per the external-sources series below.
    it.skipIf(!hasShellcheck)(
      "PINNED: a bad middle commit under a clean tip refuses the push",
      async () => {
        // The failure being fixed: a tip-only read passed exactly this push — bad script
        // committed, then fixed — and the bad commit landed on the remote. Every commit in
        // the range is materialised and checked, so the middle commit refuses the push even
        // though HEAD is clean.
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: bad script")
        await write("tool/do.sh", "#!/bin/sh\necho ok\n")
        await commitAll("chore: fix it")
        await gates()
        const env = await stubEnv()
        const base = await revParse("HEAD~2")
        const head = await revParse("HEAD")

        await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("SC2034"),
        })
      },
    )

    it.skipIf(!hasShellcheck)(
      "an all-zero remote sha (a new branch) checks every commit no remote already has",
      async () => {
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: bad script")
        await gates()
        const env = await stubEnv()
        const head = await revParse("HEAD")

        // No remote exists in the fixture, so --not --remotes negates nothing: the whole
        // young history is the push, bad commit included.
        await expect(
          runPrePush(env, `refs/heads/topic ${head} refs/heads/topic ${ZERO}`),
        ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("SC2034") })
      },
    )

    it("PINNED: a configured-but-unfetched remote checks the whole history — and says so, never silently skipping", async () => {
      // A remote this clone configured but never fetched passes the name test while
      // --remotes=<name> matches nothing under refs/remotes/<name>/: the bound negates
      // nothing and the range is the whole history. That is the DELIBERATE cost — the
      // wide bound (every remote's refs negated) would let a commit merely fetched from a
      // second remote ship unchecked, the exact hole the "fetched is not gated" pin above
      // guards — so the defect was the SILENCE: a long push with no line saying why. The
      // whole-history read is now named, and a fetched remote still narrows.
      await baseRepo()
      await write("tool/c2.sh", "#!/bin/sh\necho ok\n")
      await commitAll("chore: c2")
      await write("tool/c3.sh", "#!/bin/sh\necho ok\n")
      await commitAll("chore: c3")
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })
      const c2 = await revParse("HEAD~1")
      const c3 = await revParse("HEAD")
      // origin: configured AND holding tracking refs; other: another remote holding the
      // tip; backup: configured, never fetched — the shape whose silence was the defect.
      await pExecFile("git", ["remote", "add", "origin", path.join(dir, "bare-origin.git")], {
        cwd: dir,
      })
      await pExecFile("git", ["remote", "add", "backup", path.join(dir, "bare-backup.git")], {
        cwd: dir,
      })
      await pExecFile("git", ["update-ref", "refs/remotes/origin/main", c2], { cwd: dir })
      await pExecFile("git", ["update-ref", "refs/remotes/other/x", c3], { cwd: dir })

      // Pushing a new branch to the unfetched remote: nothing is skipped (other's fetched
      // tip included — fetched is not gated), and the whole-history read is NAMED.
      const { stdout } = await runPrePushRemote(
        env,
        "backup",
        `refs/heads/topic ${c3} refs/heads/topic ${ZERO}`,
      )
      expect(stdout).toContain("3 commit(s) in the pushed range")
      expect(stdout).toContain("configured but not fetched here")

      // The same push naming origin, which HAS tracking refs: the narrow bound negates
      // only origin's refs, so the tip (held by another remote, not origin) IS in the
      // range — and no whole-history line prints.
      const { stdout: narrow } = await runPrePushRemote(
        env,
        "origin",
        `refs/heads/topic ${c3} refs/heads/topic ${ZERO}`,
      )
      expect(narrow).toContain("1 commit(s) in the pushed range")
      expect(narrow).not.toContain("configured but not fetched here")
    })

    it("PINNED: a branch that merged commits a remote already has does not re-check them", async () => {
      // The defect this pins: the existing-branch range was "$rsha..$lsha" with no remote
      // subtraction, so a branch that merged the upstream re-checked every upstream commit
      // since its base — each at its own tree, where later fixes do not exist, so a push of
      // a clean branch was refused on warnings a later commit had already fixed. A remote
      // already gated those commits when they landed there; the same subtraction the
      // new-branch case uses bounds this range too — for a push NAMING that remote, the
      // only shape where the gate may trust a remote's tracking refs. A push naming no
      // configured remote (a URL) bounds by the destination sha alone instead and may
      // re-check those commits: the cost is paid in checking, never in skipping.
      await baseRepo()
      await write("tool/main-side.sh", "#!/bin/sh\necho main\n")
      await commitAll("chore: main-side script")
      const mainSide = await revParse("HEAD")
      // origin is the configured remote the push names; its tracking ref says origin
      // already has this commit.
      await pExecFile("git", ["remote", "add", "origin", path.join(dir, "origin.git")], {
        cwd: dir,
      })
      await pExecFile("git", ["update-ref", "refs/remotes/origin/main", mainSide], { cwd: dir })
      await pExecFile("git", ["checkout", "-q", "-b", "topic", "HEAD~1"], {
        cwd: dir,
        env: GIT_ENV,
      })
      await write("tool/topic-side.sh", "#!/bin/sh\necho topic\n")
      await commitAll("chore: topic-side script")
      const topicTip = await revParse("HEAD")
      await pExecFile("git", ["merge", "-q", "--no-ff", mainSide, "-m", "merge the main side"], {
        cwd: dir,
        env: GIT_ENV,
      })
      const merged = await revParse("HEAD")
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePushRemote(env, "origin", update("topic", merged, topicTip))
      // The old range said "2 commit(s)" — the merge AND the already-remote main commit,
      // each re-checked at its own tree. One commit is left: the merge itself.
      expect(stdout).toContain("1 commit(s) in the pushed range")
      const calls = await recorded()
      expect(calls.length).toBeGreaterThan(0)
      for (const args of calls) {
        // The merge's own first-parent diff still reads the merged side's script; the
        // already-remote commit's separate re-read is gone, and the remote tip's script
        // (checked when it landed there) never reaches the checker.
        expect(args).toContain("./tool/main-side.sh")
        expect(args).not.toContain("./tool/topic-side.sh")
      }
    })

    it.skipIf(!hasShellcheck)(
      "PINNED: a commit another remote already has is gated when pushed elsewhere — fetched is not gated",
      async () => {
        // The failure being fixed: the new-branch rule negated EVERY remote's tracking refs,
        // so a commit merely fetched from a second remote (git fetch coworker, then push here)
        // counted as already gated although no gate ever read it — it shipped unchecked. The
        // bound is the remote being pushed TO, so the fetched commit stays in the range.
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: bad script")
        const bad = await revParse("HEAD")
        await write("docs/notes.md", "# Notes\n")
        await commitAll("docs: clean tip")
        await gates()
        const env = await stubEnv()
        // origin is configured but holds nothing; a second remote's tracking ref already
        // carries the bad commit, exactly as a fetch would have left it.
        await pExecFile("git", ["remote", "add", "origin", path.join(dir, "origin.git")], {
          cwd: dir,
        })
        await pExecFile("git", ["update-ref", "refs/remotes/other/main", bad], { cwd: dir })
        const head = await revParse("HEAD")

        // origin negates nothing of this history, so the whole of it is the push: 3 commits,
        // bad one included, and its script refuses the push.
        await expect(
          runPrePushRemote(env, "origin", update("main", head, ZERO)),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("3 commit(s) in the pushed range"),
        })
      },
    )

    it.skipIf(!hasShellcheck)(
      "PINNED: a path-pushed new branch with an unrelated remote holding the tip checks the whole history",
      async () => {
        // The failure being fixed: a push by
        // PATH or URL has no tracking refs of its own — no configured remote describes
        // the destination — so the old zero-rsha fallback, subtracting EVERY remote's
        // refs, let an unrelated remote's copy of the tip subtract the pushed bytes
        // themselves: the push sailed through as "no commit in the pushed refs". Without
        // a faithful bound the whole reachable history is checked — the cost a first
        // push from a fresh clone already reads like — and a fetched copy gates nobody.
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: bad script")
        const bad = await revParse("HEAD")
        await write("docs/notes.md", "# Notes\n")
        await commitAll("docs: clean tip")
        await gates()
        const env = await stubEnv()
        await pExecFile("git", ["remote", "add", "origin", path.join(dir, "origin.git")], {
          cwd: dir,
        })
        await pExecFile("git", ["update-ref", "refs/remotes/other/main", bad], { cwd: dir })
        const head = await revParse("HEAD")

        // The path push names no remote, and other's tracking ref holds the bad commit
        // (the fetch shape) — none of it may stand in for the destination: 3 commits,
        // bad one included, and its script refuses the push.
        await expect(
          runPrePushRemote(env, path.join(dir, "origin.git"), update("main", head, ZERO)),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("3 commit(s) in the pushed range"),
        })
      },
    )

    it.skipIf(!hasShellcheck)(
      "PINNED: a remote whose push URL differs from its fetch URL bounds nothing — the destination sha alone",
      async () => {
        // The second zeroed shape of the same finding: a NAMED remote pushed over a
        // second URL. Its refs/remotes/<name> were fetched from a DIFFERENT host than
        // the one being pushed to, so they may not narrow the range — the old bound
        // subtracted them anyway, and a fetch-side ref that already carried the pushed
        // tip zeroed the range: exactly the pushed bytes, unchecked. Only a remote whose
        // single push URL is its fetch URL may speak for the destination.
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\necho base\n")
        await commitAll("chore: base script")
        const base = await revParse("HEAD")
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho bad\n")
        await commitAll("chore: bad script")
        const bad = await revParse("HEAD")
        await gates()
        const env = await stubEnv()
        // origin fetches from origin.git but pushes to mirror.git: its tracking refs
        // describe the fetch host, never this push's destination.
        await pExecFile("git", ["remote", "add", "origin", path.join(dir, "origin.git")], {
          cwd: dir,
        })
        await pExecFile(
          "git",
          ["remote", "set-url", "--push", "origin", path.join(dir, "mirror.git")],
          { cwd: dir },
        )
        // The fetch-side tracking ref already carries the pushed tip.
        await pExecFile("git", ["update-ref", "refs/remotes/origin/main", bad], { cwd: dir })

        await expect(
          runPrePushRemote(env, "origin", update("main", bad, base)),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("1 commit(s) in the pushed range"),
        })
      },
    )

    it.skipIf(!hasShellcheck)(
      "PINNED: a URL push to an existing branch bounds its range by the destination sha alone",
      async () => {
        // The failure being fixed: where $1 named no configured remote (a URL or path
        // push), the existing-branch range subtracted EVERY remote's tracking refs — so a
        // tip an unrelated remote happened to hold subtracted itself out of its own push,
        // and the exact bytes being pushed skipped the checker with "no commit in the
        // pushed refs". The destination sha alone bounds what that destination will
        // receive; nobody else's refs speak for it.
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\necho base\n")
        await commitAll("chore: base script")
        const base = await revParse("HEAD")
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho bad\n")
        await commitAll("chore: bad script")
        const bad = await revParse("HEAD")
        await gates()
        const env = await stubEnv()
        // The destination's current tip (base) is one behind the push, and an unrelated
        // remote's tracking ref already holds the pushed tip — the fetch shape that zeroed
        // the wide-subtraction range.
        await pExecFile("git", ["remote", "add", "origin", path.join(dir, "origin.git")], {
          cwd: dir,
        })
        await pExecFile("git", ["update-ref", "refs/remotes/other/main", bad], { cwd: dir })

        await expect(
          runPrePushRemote(env, path.join(dir, "origin.git"), update("main", bad, base)),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("1 commit(s) in the pushed range"),
        })
      },
    )

    it("PINNED: each pushed commit is checked for the scripts it changes, not its whole tree", async () => {
      // The cost being fixed: every script in every pushed commit, so the step grew with the range
      // length times the script count. An untouched script carries its parent's bytes,
      // and the parent was gated when it landed.
      await baseRepo()
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await commitAll("chore: an existing script")
      await write("tool/new.sh", "#!/bin/sh\necho new\n")
      await commitAll("chore: one new script")
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("1 commit(s) in the pushed range")
      const calls = await recorded()
      expect(calls.length).toBeGreaterThan(0)
      for (const args of calls) {
        expect(args).toContain("./tool/new.sh")
        expect(args).not.toContain("./tool/old.sh")
      }
    })

    it("PINNED: a newline inside a touched path neither forces nor dodges the whole-tree read", async () => {
      // The trigger read the NUL-delimited touched list as lines: a path holding a newline split
      // into two records, and "tool/pre-push<newline>notes.txt" passed for the gate, so every
      // commit touching it was checked whole. Asked of git by pathspec, no record is parsed.
      await baseRepo()
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await commitAll("chore: an existing script")
      await gates()
      await write("tool/pre-push\nnotes.txt", "not a hook\n")
      await write("tool/new.sh", "#!/bin/sh\necho new\n")
      // Only tool/: `git add .` would commit the generated .githooks too, and a commit that
      // touches the gate is checked whole by rule — the very read this test says must not happen.
      await pExecFile("git", ["add", "--", "tool"], { cwd: dir })
      await pExecFile(
        "git",
        ["commit", "-q", "-m", "chore: a newline path beside one new script"],
        {
          cwd: dir,
          env: GIT_ENV,
        },
      )
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("1 commit(s) in the pushed range")
      expect(stdout).not.toContain("whole tree")
      const calls = await recorded()
      expect(calls.length).toBeGreaterThan(0)
      for (const args of calls) {
        expect(args).toContain("./tool/new.sh")
        expect(args).not.toContain("./tool/old.sh")
      }
    })

    it("PINNED: a .shellcheckrc deleted two directories down checks the commit whole", async () => {
      // Deletion included: a removed config re-enables every check it disabled, two levels
      // down as at the root. And an exported GIT_LITERAL_PATHSPECS would read the trigger's
      // glob as a plain path and find nothing — the narrow path, in silence — so the hook
      // clears it for that call; this run exports it to prove the clearing.
      await baseRepo()
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await write("tool/deep/.shellcheckrc", "disable=SC2034\n")
      await commitAll("chore: a script and a nested config")
      await gates()
      await pExecFile("git", ["rm", "-q", "tool/deep/.shellcheckrc"], { cwd: dir })
      await pExecFile("git", ["commit", "-q", "-m", "chore: drop the nested config"], {
        cwd: dir,
        env: GIT_ENV,
      })
      await recordShellcheck()
      const env = await stubEnv({
        ETYMD_RECORD: path.join(dir, "shellcheck.jsonl"),
        GIT_LITERAL_PATHSPECS: "1",
      })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("whole tree")
      const calls = await recorded()
      expect(calls.length).toBeGreaterThan(0)
      for (const args of calls) expect(args).toContain("./tool/old.sh")
    })

    // Merge 2026-10-02: the branch's "the narrow path probes the tree root" pin was dropped —
    // it guarded the empty-extraction probe of the deleted materialise-and-read design. The
    // invariant it served (the narrow path checks the changed scripts, never the whole tree as
    // the checked set) stays pinned by "each pushed commit is checked for the scripts it
    // changes" above; the whole-tree listing the merged hook does run feeds .shellcheckrc and
    // source staging, never the checked set.
    it("a commit that changes no shell script says so, never a silent pass", async () => {
      await baseRepo()
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await commitAll("chore: an existing script")
      await write("docs/notes.md", "# Notes\n")
      await commitAll("docs: notes only")
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })
      const head = await revParse("HEAD")

      const { stdout } = await runPrePush(env, update("main", head, await revParse("HEAD~1")))
      expect(stdout).toContain(`no shell script changed in ${head.slice(0, 7)}`)
      expect(existsSync(path.join(dir, "shellcheck.jsonl"))).toBe(false)
    })

    it("POSIX-padded wc counts still gate — the tallies are read whitespace-safe", async () => {
      // POSIX permits wc to pad its counts with leading blanks, and an integer test on a padded
      // read is implementation-defined. The shim pads every count the hook takes — bytes and
      // lines alike — so both reads prove their tolerance: the tallies fold through arithmetic,
      // the upfront commit count already strips. A rejecting [ would turn the gate branches
      // false and silently skip the checker; here it must still run and report one script.
      await baseRepo()
      await write("tool/one.sh", "#!/bin/sh\necho one\n")
      await commitAll("chore: one script")
      await gates()
      await recordShellcheck()
      await stub(
        "wc",
        `#!/usr/bin/env node
// A POSIX-legal hostile wc: every count padded with leading blanks.
const s = require("node:fs").readFileSync(0, "utf8")
const n = process.argv.includes("-c") ? Buffer.byteLength(s) : (s.match(/\\n/g) || []).length
process.stdout.write("      " + n + "\\n")
`,
      )
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("1 commit(s) in the pushed range")
      expect(stdout).toContain("shellcheck (1 scripts")
      expect((await recorded()).length).toBeGreaterThan(0)
    })

    it("a commit changing a .shellcheckrc is checked whole — the verdict moved for every script", async () => {
      await baseRepo()
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await commitAll("chore: an existing script")
      await write(".shellcheckrc", "disable=SC2034\n")
      await commitAll("chore: checker config")
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("whole tree")
      for (const args of await recorded()) expect(args).toContain("./tool/old.sh")
    })

    it("a commit deleting a .shellcheckrc is checked whole — the checks it disabled are back", async () => {
      await baseRepo()
      await write(".shellcheckrc", "disable=SC2034\n")
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await commitAll("chore: script and checker config")
      await fs.unlink(path.join(dir, ".shellcheckrc"))
      await pExecFile("git", ["rm", "-q", "--cached", ".shellcheckrc"], { cwd: dir })
      await commitAll("chore: drop the checker config")
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("whole tree")
      for (const args of await recorded()) expect(args).toContain("./tool/old.sh")
    })

    it.skipIf(!hasShellcheck)(
      "a .shellcheckrc-only change is honoured without touching scripts",
      async () => {
        // The commit's whole tree is materialised (checkout-index writes every tracked blob,
        // config included), so the whole-tree check after a config-only change runs under the
        // repo's own checker config: the disabled finding stays disabled. Without the config
        // being read, shellcheck blocks this push on SC2034 — that it passes is the pin.
        await baseRepo()
        await write("tool/legacy.sh", "#!/bin/sh\nunused=1\n")
        await commitAll("chore: a script the checker would flag")
        await write(".shellcheckrc", "disable=SC2034\n")
        await commitAll("chore: silence it in the checker config")
        await gates()
        const env = await stubEnv()

        const { stdout } = await runPrePush(
          env,
          update("main", await revParse("HEAD"), await revParse("HEAD~1")),
        )
        expect(stdout).toContain("whole tree")
        expect(stdout).toContain("1 scripts")
      },
    )

    it("a shellcheck upgrade re-checks the whole shell surface once", async () => {
      // A checker release can flag bytes nobody touched; the per-commit read would leave the
      // finding waiting for each script's next edit. The hook stamps the checker's version
      // in the git dir and re-checks whole on the first push after it moves — and only that
      // push: the new stamp is written after the checks pass, so a refused or interrupted
      // push re-runs the re-baseline instead of trusting one that never completed.
      await baseRepo()
      await write("tool/old.sh", "#!/bin/sh\necho old\n")
      await commitAll("chore: an existing script")
      await write("tool/new.sh", "#!/bin/sh\necho new\n")
      await commitAll("chore: one new script")
      await gates()
      await recordShellcheck("1.0.0")
      let env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })
      await runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1")))
      for (const args of await recorded()) {
        expect(args).toContain("./tool/new.sh")
        expect(args).not.toContain("./tool/old.sh")
      }

      await write("docs/notes.md", "# Notes\n")
      await commitAll("docs: no script touched")
      await recordShellcheck("2.0.0")
      env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })
      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("the checker changed (1.0.0 → 2.0.0)")
      expect(stdout).toContain("whole tree")
      expect((await recorded()).some((args) => args.includes("./tool/old.sh"))).toBe(true)
    })

    it("PINNED: the checker stamp is shared by every worktree of the clone — keyed to the common git dir", async () => {
      // --git-dir is per-worktree: a linked worktree had no stamp of its own, read that
      // absence as a first adoption, and a checker upgrade never fired its whole-tree
      // re-read — each worktree baselined its checker independently. The stamp lives in
      // the COMMON git dir: one stamp, one re-baseline, for every worktree of the clone.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      // The gates must exist in the pushed tree: a linked worktree sees only committed
      // files, so the pack is committed before the worktree is created.
      await pExecFile("git", ["add", ".githooks"], { cwd: dir })
      await pExecFile("git", ["commit", "-q", "-m", "chore: commit the gates"], {
        cwd: dir,
        env: GIT_ENV,
      })
      // The common dir carries an OUTDATED stamp — exactly what a checker upgrade leaves
      // behind — while the linked worktree's private dir has none.
      await fs.writeFile(path.join(dir, ".git", "etymd-shellcheck-version"), "0.0.1-old\n")
      const wtPath = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-wt-stamp-"))
      await pExecFile("git", ["worktree", "add", "--detach", wtPath, "HEAD"], { cwd: dir })
      await recordShellcheck("1.2.3")
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })
      const head = await revParse("HEAD")
      const refsFile = path.join(dir, ".pushed-refs")
      await fs.writeFile(refsFile, `refs/heads/main ${head} refs/heads/main ${ZERO}\n`)

      const { stdout } = await pExecFile(
        "sh",
        ["-c", 'cd "$1" && exec ".githooks/pre-push" < "$2"', "sh", wtPath, refsFile],
        { cwd: dir, env },
      )
      // The linked worktree's push saw the COMMON stamp and fired the re-baseline line —
      // under a per-worktree stamp it read its own absence and stayed silent.
      expect(stdout).toContain("the checker changed (0.0.1-old → 1.2.3)")
    })

    it("PINNED: a push with nothing in range does not consume the checker-change re-baseline", async () => {
      // The stamp was written after the per-commit loop whether or not the loop ran. A
      // deletes-only push (or a terminal run, or a rollback) read nothing, yet baselined the
      // new checker version — the next real push then skipped the whole-surface re-read.
      await baseRepo()
      await write("tool/do.sh", "#!/bin/sh\necho ok\n")
      await commitAll("chore: a script")
      await gates()
      await recordShellcheck("1.0.0")
      const log = path.join(dir, "shellcheck.jsonl")
      await runPrePush(
        await stubEnv({ ETYMD_RECORD: log }),
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )

      await recordShellcheck("2.0.0")
      const env = await stubEnv({ ETYMD_RECORD: log })
      const deletes = await runPrePush(
        env,
        `refs/heads/gone ${ZERO} refs/heads/gone ${await revParse("HEAD")}`,
      )
      expect(deletes.stdout).toContain("nothing to check")

      await write("docs/notes.md", "# Notes\n")
      await commitAll("docs: no script touched")
      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("the checker changed (1.0.0 → 2.0.0)")
      expect(stdout).toContain("whole tree")
    })

    it("PINNED: a refused push does not consume the checker-change re-baseline", async () => {
      // The stamp used to be written before the checks ran, so a push the checker's new
      // version refused still recorded the new version — the retry then read only touched
      // paths and the whole-surface re-baseline never completed. The stamp moves only after
      // the checks pass; a failed push leaves the prior stamp, and the retry re-runs it.
      const cleanAt = (version: string) =>
        stub(
          "shellcheck",
          `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  process.stdout.write("version: ${version}\\n")
  process.exit(0)
}
`,
        )
      const flaggingAt = (version: string) =>
        stub(
          "shellcheck",
          `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  process.stdout.write("version: ${version}\\n")
  process.exit(0)
}
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("./")) process.stdout.write(arg + ":1:1: warning: a fabricated finding [SC2034]\\n")
}
process.exit(1)
`,
        )
      await baseRepo()
      await write("tool/do.sh", "#!/bin/sh\necho ok\n")
      await commitAll("chore: a script")
      await gates()
      await cleanAt("1.0.0")
      await runPrePush(
        await stubEnv(),
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )

      await write("docs/notes.md", "# Notes\n")
      await commitAll("docs: no script touched")
      await flaggingAt("2.0.0")
      const env = await stubEnv()
      await expect(
        runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))),
      ).rejects.toMatchObject({ code: 1 })

      // Same push, retried: the refused attempt left 1.0.0 in the stamp, so the checker
      // change is still news — the whole-surface re-baseline runs again, not the narrow read.
      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      ).then(
        () => {
          throw new Error("the flagging checker must keep refusing this push")
        },
        (error) => error,
      )
      expect(stdout).toContain("the checker changed (1.0.0 → 2.0.0)")
      expect(stdout).toContain("whole tree")
    })
    it("PINNED: a merge is diffed against its first parent, so the merged side's scripts are read", async () => {
      await baseRepo()
      await pExecFile("git", ["checkout", "-q", "-b", "side"], { cwd: dir })
      await write("tool/side.sh", "#!/bin/sh\necho side\n")
      await commitAll("chore: a script on the side branch")
      await pExecFile("git", ["checkout", "-q", "-"], { cwd: dir })
      await write("docs/notes.md", "# Notes\n")
      await commitAll("docs: main moves on")
      const mainTip = await revParse("HEAD")
      await pExecFile("git", ["merge", "-q", "--no-ff", "-m", "merge side", "side"], {
        cwd: dir,
        env: GIT_ENV,
      })
      await gates()
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      await runPrePush(env, update("main", await revParse("HEAD"), mainTip))
      // One checker run per pushed commit: the side commit's and the merge's. Diffed against
      // the wrong parent, the merge would show only main's docs change.
      const withSide = (await recorded()).filter((args) => args.includes("./tool/side.sh"))
      expect(withSide).toHaveLength(2)
    })

    it("the commit that installs the gate is checked whole — scripts no gate ever read", async () => {
      await baseRepo()
      await write("tool/legacy.sh", "#!/bin/sh\necho legacy\n")
      await commitAll("chore: a script from before the gate")
      await gates()
      await commitAll("chore: install the gates")
      await recordShellcheck()
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "shellcheck.jsonl") })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("whole tree")
      for (const args of await recorded()) expect(args).toContain("./tool/legacy.sh")
    })

    it.skipIf(!hasShellcheck)("a delete-only push has nothing to check and says so", async () => {
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: scripts")
      await gates()
      const env = await stubEnv()
      const head = await revParse("HEAD")

      const { stdout } = await runPrePush(env, `refs/heads/gone ${ZERO} refs/heads/gone ${head}`)
      expect(stdout).toContain("no commit in the pushed refs")
    })

    it.skipIf(!hasShellcheck)(
      "an empty range (nothing new to push) is clean and says so",
      async () => {
        await baseRepo()
        await write("scripts/run", "#!/bin/sh\necho ok\n")
        await commitAll("chore: scripts")
        await gates()
        const env = await stubEnv()
        const head = await revParse("HEAD")

        const { stdout } = await runPrePush(env, update("main", head, head))
        expect(stdout).toContain("nothing to check")
      },
    )

    it.skipIf(!hasShellcheck)(
      "PINNED: a script marked export-ignore is still checked — the read is not an archive",
      async () => {
        // `git archive` drops export-ignore paths, so an archive-based read let a script leave
        // the checked set without a word. The pushed commit is checked out whole instead.
        await baseRepo()
        await write(".gitattributes", "tool/do.sh export-ignore\n")
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: hidden bad script")
        await gates()
        const env = await stubEnv()
        const base = await revParse("HEAD~1")
        const head = await revParse("HEAD")

        await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("SC2034"),
        })
      },
    )

    it.skipIf(!hasShellcheck)(
      "PINNED: a script checked out with CRLF line endings is still checked — the read is the raw blob",
      async () => {
        // A checkout applies eol and filter attributes: under `eol=crlf` the shebang line ends
        // in a carriage return, the shebang match fails, and the script left the checked set
        // without a word. The gate reads the committed bytes, never a converted checkout.
        await baseRepo()
        await write(".gitattributes", "*.sh text eol=crlf\n")
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: bad script under a crlf attribute")
        await gates()
        const env = await stubEnv()
        const base = await revParse("HEAD~1")
        const head = await revParse("HEAD")

        await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("SC2034"),
        })
      },
    )

    it.skipIf(!hasShellcheck)(
      "PINNED: with external-sources on, an unrelated file's failing checkout filter does not block",
      async () => {
        // Context is staged as raw blobs of what the scripts source — never a checkout, which
        // would run every tracked file's filters and let an unrelated one refuse the push.
        await baseRepo()
        await pExecFile("git", ["config", "filter.boom.clean", "cat"], { cwd: dir })
        await pExecFile("git", ["config", "filter.boom.smudge", "false"], { cwd: dir })
        await pExecFile("git", ["config", "filter.boom.required", "true"], { cwd: dir })
        await write(".gitattributes", "*.bin filter=boom\n")
        await write("data.bin", "payload\n")
        await write(".shellcheckrc", "external-sources=true\n")
        await write("tool/do.sh", "#!/bin/sh\necho ok\n")
        await commitAll("chore: a filtered file beside a script")
        await gates()
        const env = await stubEnv()

        await runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1")))
      },
    )

    it.skipIf(!hasShellcheck)(
      "a remote sha this clone has never seen falls back to the new-branch range, not a refusal",
      async () => {
        // The remote moved on since the last fetch: its sha cannot bound a range here. Refusing
        // would block a push the gate can read, so the push is checked as a new branch — and a
        // bad commit in it still refuses.
        await baseRepo()
        await write("tool/do.sh", "#!/bin/sh\nnever_used=1\necho ok\n")
        await commitAll("chore: bad script")
        await gates()
        const env = await stubEnv()
        const head = await revParse("HEAD")
        const unseen = "1".repeat(40)

        await expect(runPrePush(env, update("main", head, unseen))).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining("SC2034"),
        })
      },
    )
  },
)

// `script` gives the hook a pty on stdin — the exact condition a hand run from a terminal
// creates. BSD script (macOS) takes the command as trailing arguments; util-linux (Linux)
// wants -c. Elsewhere there is no portable pty, so the behaviour is untested there.
const bsdScript = process.platform === "darwin"
describe.skipIf(!existsSync(CLI) || !(bsdScript || process.platform === "linux"))(
  "etymd gates — a hand run of the push gate",
  () => {
    it("PINNED: a terminal stdin reads no refs and says so — it never waits on the keyboard", async () => {
      // The failure being fixed: `refs=$(cat)` on a terminal stdin blocks forever with no
      // prompt — a long silent hook reads as a hung one. The capture reads only when stdin
      // is NOT a terminal; a manual run is told why it sees no refs, and the gate completes.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      // A checker on PATH (the recording stub) so the shell step exists and its nothing-to-
      // check line can prove the empty-refs path completed; the real checker is never run.
      await recordShellcheck()
      // A counting repo-owned guard, so the manual run's .local feed is observable: zero
      // records and immediate EOF is the contract (see the empty-pipe test below it).
      await fs.writeFile(
        path.join(dir, ".githooks", "pre-push.local"),
        [
          "#!/bin/sh",
          'printf "start\\n" >> "$ETYMD_RECORD"',
          "n=0",
          "while IFS= read -r line; do n=$((n+1)); done",
          'printf "records %s\\n" "$n" >> "$ETYMD_RECORD"',
          "",
        ].join("\n"),
      )
      await fs.chmod(path.join(dir, ".githooks", "pre-push.local"), 0o755)
      const env = await stubEnv({ ETYMD_RECORD: path.join(dir, "local-records.log") })
      const hook = path.join(dir, ".githooks", "pre-push")
      const args = bsdScript
        ? ["-q", "/dev/null", "sh", hook, "origin", "url"]
        : ["-q", "-c", `sh '${hook}' origin url`, "/dev/null"]
      // Before the guard, the run blocks on the pty and is killed here by the timeout.
      // script's own stdin is /dev/null: it allocates the child's pty itself, and probing a
      // socket stdin (the harness) makes BSD script abort before the hook ever runs.
      const res = spawnSync("script", args, {
        cwd: dir,
        env,
        timeout: 10000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
      expect(res.error).toBeUndefined()
      expect(res.status).toBe(0)
      const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.replaceAll("\r\n", "\n")
      expect(out).toContain("no pushed refs")
      expect(out).toContain("nothing to check")
      // The vacuous run cannot masquerade as a passed push: the last line says what the
      // exit code is actually worth, and the repo-owned guard saw zero records (not the
      // one blank line an empty-string feed would have delivered).
      expect(out).toContain("this exit 0 carries no verdict")
      const localLog = await fs.readFile(path.join(dir, "local-records.log"), "utf8")
      expect(localLog).toContain("records 0")
    })

    it("PINNED: a manual run feeds the repo-owned guard zero records, not one blank", async () => {
      // An empty refs feed reached the guard as `printf '%s\n' "" | guard` — one blank
      // line, where git itself never sends one: a strictly-parsing guard read ONE
      // malformed record on a run that checked nothing, and a stdin-reading guard would
      // have waited on the keyboard the capture exists to avoid. The empty case now hands
      // the guard /dev/null: a true EOF, at once. The terminal run above covers the -t 0
      // branch; this run covers the same downstream branch through an empty piped stdin.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      const log = path.join(dir, "local-records.log")
      await fs.writeFile(
        path.join(dir, ".githooks", "pre-push.local"),
        [
          "#!/bin/sh",
          'printf "start\\n" >> "$ETYMD_RECORD"',
          "n=0",
          "while IFS= read -r line; do n=$((n+1)); done",
          'printf "records %s\\n" "$n" >> "$ETYMD_RECORD"',
          "",
        ].join("\n"),
      )
      await fs.chmod(path.join(dir, ".githooks", "pre-push.local"), 0o755)
      const env = await stubEnv({ ETYMD_RECORD: log })

      // Empty refs (stdin open, empty — not a terminal): zero records, immediate EOF.
      await runPrePush(env)
      const first = await fs.readFile(log, "utf8")
      expect(first).toContain("start")
      expect(first).toContain("records 0")

      // A piped-refs run still delivers one well-formed record per pushed ref.
      await runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1")))
      const second = await fs.readFile(log, "utf8")
      expect(second).toContain("records 1")
    })
  },
)

describe.skipIf(!existsSync(CLI))("etymd gates — the pushed refs themselves", () => {
  it("PINNED: a failed stdin read refuses the push rather than gating over nothing", async () => {
    // `refs=$(cat)` never checked the read's status: a directory fd fails cat with
    // "stdin: Is a directory", yields empty refs, and every gate below ran green over
    // nothing — against the hook's own rule that an enumeration it could not read
    // refuses. The directory fd is opened here (a shell's own `< dir` redirect is
    // refused at open on some shells, but cat's read of an open fd fails exactly as it
    // would inside the hook).
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const env = await stubEnv()
    const dirfd = openSync(dir, "r")
    try {
      const res = spawnSync("sh", [".githooks/pre-push"], {
        cwd: dir,
        env,
        stdio: [dirfd, "pipe", "pipe"],
        encoding: "utf8",
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain("could not read the pushed refs from stdin")
    } finally {
      closeSync(dirfd)
    }
  })
})

describe.skipIf(!existsSync(CLI))("etymd gates — zsh is outside shellcheck's reach", () => {
  it("the shebang scan hands only sh/bash/dash to shellcheck, and the hook says why", async () => {
    await write("package.json", JSON.stringify({ name: "zshy", private: true }, null, 2) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await write("tool/run.zsh", "#!/bin/zsh\necho hi\n")
    await pExecFile("git", ["add", "."], { cwd: dir })

    await gates()
    const hook = await prePush()
    const classifier = await fs.readFile(
      path.join(dir, ".githooks", "discover-shell-scripts.sh"),
      "utf8",
    )
    // The checked set: sh, bash, dash — zsh has its own arm, never the checked one. The
    // patterns live in the classifier file, which is the point: the hook delegates, the helper
    // classifies.
    const checkedArm = classifier.split("\n").find((l) => l.trim().startsWith("(sh|bash|dash"))
    expect(checkedArm).toBeDefined()
    expect(checkedArm).not.toContain("zsh")
    expect(classifier).toContain("(zsh|")
    // The exclusion is a disclosed skip, not silent absence of coverage.
    expect(hook).toContain("SC1071")
    expect(hook).toContain("zsh script(s) excluded")
  })

  it("a tab or carriage return after the interpreter still lands the script in the sh bucket", async () => {
    // `( |$)` matched a literal space or end-of-line only, so `#!/bin/sh<TAB>-e` and any
    // CRLF-committed first line matched NO bucket: not checked, not excluded, not disclosed —
    // the silent coverage shrink the fail-closed rules promise cannot happen.
    await pExecFile("git", ["config", "core.autocrlf", "false"], { cwd: dir })
    await baseRepo()
    await write("tool/tab.sh", "#!/bin/sh\t-e\nexit 0\n")
    await write("tool/crlf.sh", "#!/bin/sh\r\nexit 0\r\n")
    await write("tool/run.zsh", "#!/bin/zsh\necho hi\n")
    await commitAll("chore: shebang edge cases")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")

    const { stdout } = await runPrePush(env, update("main", head, base))
    const calls = (await fs.readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    expect(calls).toHaveLength(1)
    for (const args of calls) {
      expect(args.filter((arg) => arg.startsWith("./")).sort()).toEqual([
        "./tool/crlf.sh",
        "./tool/tab.sh",
      ])
    }
    expect(stdout).toContain("2 scripts")
    // The zsh twin keeps its disclosed exclusion — widening sh must not swallow it.
    expect(stdout).toContain("1 zsh script(s) excluded")
  })

  it("PINNED: a ksh script reaches the checker like an sh script", async () => {
    // ksh was the announced hole: the checker parses it natively, so the exclusion was
    // policy, and the policy was retired — a ksh script is staged, handed to the checker
    // and can block like any sh script. No "another interpreter" line may cover it again.
    await baseRepo()
    await write("tool/run.ksh", "#!/bin/ksh\necho hi\n")
    await write("tool/do.sh", "#!/bin/sh\necho ok\n")
    await commitAll("chore: ksh and sh tools")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")

    const { stdout } = await runPrePush(env, update("main", head, base))
    const calls = (await fs.readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    // The one run sees both scripts — ksh is handed to the checker like sh.
    expect(calls).toHaveLength(1)
    for (const args of calls) {
      expect(args.filter((arg) => arg.startsWith("./"))).toEqual(["./tool/do.sh", "./tool/run.ksh"])
    }
    // …and no exclusion line covers it.
    expect(stdout).not.toContain("another interpreter")
  })

  it("PINNED: the ksh family's aliases are checked under the ksh dialect, and a clean one passes", async () => {
    // shellcheck names only sh/bash/dash/ksh as shebangs it knows; mksh/pdksh/lksh (oksh
    // rides with them under one rule) earned SC1008 at ERROR severity — over this gate's
    // bar — on scripts that were clean. They are still checked, never excluded: staged to
    // their own list and read with --shell=ksh, which is what the names mean.
    await baseRepo()
    await write("tool/mk", "#!/usr/bin/env mksh\necho ok\n")
    await write("tool/do.sh", "#!/bin/sh\necho ok\n")
    await commitAll("chore: mksh and sh tools")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    const calls = (await fs.readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    expect(calls).toHaveLength(2)
    const dialect = calls.find((args) => args.includes("--shell=ksh"))
    expect(dialect?.filter((arg) => arg.startsWith("./"))).toEqual(["./tool/mk"])
    const native = calls.find((args) => !args.includes("--shell=ksh"))
    expect(native?.filter((arg) => arg.startsWith("./"))).toEqual(["./tool/do.sh"])
    expect(stdout).toContain("ksh family's aliases")
    expect(stdout).not.toContain("another interpreter")
  })

  it("a real warning in an mksh script still blocks the push", async () => {
    // The dialect run is a second READING of the same verdict bar, not a softer one: a
    // warning-severity finding in an aliased script refuses the push exactly as it would
    // in an sh script.
    await baseRepo()
    await write("tool/mk", "#!/usr/bin/env mksh\necho $UNSET\n")
    await commitAll("chore: mksh tool")
    await gates()
    await stub(
      "shellcheck",
      [
        "#!/usr/bin/env node",
        'if (process.argv.includes("--version")) { process.stdout.write("version: \\n"); process.exit(0) }',
        'if (process.argv.includes("--shell=ksh")) {',
        "  process.stdout.write('./tool/mk:1:6: warning: Double quote to prevent globbing. [SC2086]\\n');",
        "  process.exit(1)",
        "}",
        "process.exit(0)",
      ].join("\n") + "\n",
    )
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })

    await expect(
      runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))),
    ).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("warning: Double quote to prevent globbing"),
    })
  })

  it("a versioned or suffixed interpreter lands in its family", async () => {
    // Three near-duplicate patterns matched the interpreter by its exact name, so bash5 and
    // zsh5 fell through to the "other" bucket: a bash script went unchecked, a zsh one was
    // announced as some other shell. The name is now read once and classified by family.
    await baseRepo()
    await write("tool/five.sh", "#!/usr/local/bin/bash5\necho ok\n")
    await write("tool/split.sh", "#!/usr/bin/env -S bash -e\necho ok\n")
    await write("tool/plain.sh", "#!/bin/sh\necho ok\n")
    await write("tool/five.zsh", "#!/bin/zsh5\necho hi\n")
    await write("tool/dotted.zsh", "#!/bin/zsh-5.9\necho hi\n")
    await commitAll("chore: versioned shells")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    const calls = await recorded()
    // Two runs, not one: split.sh names its interpreter only through env's options
    // (env -S bash -e), a first line the checker answers SC1008 for even though the script
    // is clean — so it joins the dialect-named list that runs with --shell=bash said
    // explicitly (the ksh-alias shape, generalized), beside the native run of the
    // direct shebangs.
    expect(calls).toHaveLength(2)
    const dialect = calls.find((args) => args.includes("--shell=bash"))
    expect(dialect?.filter((arg) => arg.startsWith("./"))).toEqual(["./tool/split.sh"])
    const native = calls.find((args) => !args.includes("--shell=bash"))
    expect(native?.filter((arg) => arg.startsWith("./")).sort()).toEqual([
      "./tool/five.sh",
      "./tool/plain.sh",
    ])
    expect(stdout).toContain("2 zsh script(s) excluded")
    expect(stdout).toContain("only through env options")
    expect(stdout).not.toContain("another interpreter")
  })

  it("PINNED: Node and Python tools are not a shell coverage hole, and neither is ksh", async () => {
    // The bare `#!` catch-all put every non-sh shebang in the "other" bucket, so a repo with
    // Node and Python tools printed a standing "N script(s) under another interpreter (ksh,
    // ash, …)" line on every push for scripts that were never shell — a line pushers learn to
    // ignore, the opposite of what an announced hole is for. ksh left the bucket for the
    // checked set: a ksh tool is checked, not announced as a hole.
    await baseRepo()
    await write("tool/do.sh", "#!/bin/sh\necho ok\n")
    await write("tool/build.mjs", "#!/usr/bin/env node\nconsole.log(1)\n")
    await write("tool/report.py", "#!/usr/bin/env python3\nprint(1)\n")
    await write("tool/legacy.pl", "#!/usr/bin/perl -w\nprint 1;\n")
    await commitAll("chore: mixed tools")
    await gates()
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })

    const first = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(first.stdout).not.toContain("another interpreter")
    expect((await recorded())[0]?.filter((arg) => arg.startsWith("./"))).toEqual(["./tool/do.sh"])

    await write("tool/run.ksh", "#!/bin/ksh\necho hi\n")
    await write("tool/more.mjs", "#!/usr/bin/env node\nconsole.log(2)\n")
    await commitAll("chore: a ksh tool")
    const second = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    const secondCalls = (await recorded())[1]?.filter((arg) => arg.startsWith("./")) ?? []
    expect(secondCalls).toContain("./tool/run.ksh")
    expect(second.stdout).not.toContain("another interpreter")
  })

  it("PINNED: an env -S shebang counts as shell — the installer and the hook agree", async () => {
    // The failure being fixed: the hook's classifier reads the interpreter as a name past
    // env's own flags (env -S bash -e is bash), but the installer's counter matched the
    // interpreter directly after env — so a repo whose only script was extensionless with
    // that shebang counted zero shell scripts and gates wrote no shellcheck step at all.
    await baseRepo()
    await write("tool/run", "#!/usr/bin/env -S bash -e\necho ok\n")
    await commitAll("chore: env -S tool")
    await gates()
    const hook = await prePush()
    expect(hook).toContain("command -v shellcheck")
    await recordShellcheck()
    const log = path.join(dir, "shellcheck.jsonl")
    const env = await stubEnv({ ETYMD_RECORD: log })

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("shellcheck")
    expect((await recorded())[0]?.filter((arg) => arg.startsWith("./"))).toEqual(["./tool/run"])
  })

  it("PINNED: an error on a colon-bearing path blocks — the line's severity decides, not the anchor", async () => {
    // The failure being fixed: the blocking pattern's path half could not carry a colon, so
    // a real error or warning on a colon-bearing tracked path fell out of the blocking read
    // and shipped as advice — fail-open, the worst direction for a gate. The path half is
    // greedy now; the line's own severity word decides.
    await baseRepo()
    await write("tool/we:ird.sh", "#!/bin/sh\necho ok\n")
    await commitAll("chore: colon-named tool")
    await gates()
    await stub(
      "shellcheck",
      `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  process.stdout.write("version: 0.0.0-stub\\n")
  process.exit(0)
}
process.stdout.write("./tool/we:ird.sh:3:1: error: colon path finding [SC1234]\\n")
process.exit(1)
`,
    )
    const env = await stubEnv()

    await expect(
      runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))),
    ).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("SC1234"),
    })
  })

  it.skipIf(!hasShellcheck)(
    "PINNED: a shebang with a tab before its flag pushes clean through real shellcheck",
    async () => {
      await baseRepo()
      await write("tool/tab.sh", "#!/bin/sh\t-e\nexit 0\n")
      await commitAll("chore: tab shebang")
      await gates()
      const env = await stubEnv()
      const base = await revParse("HEAD~1")
      const head = await revParse("HEAD")
      // Before the fix this push said nothing at all about the script — no bucket, no check.
      const { stdout } = await runPrePush(env, update("main", head, base))
      expect(stdout).toContain("shellcheck (1 scripts")
    },
  )

  it.skipIf(!hasShellcheck)(
    "PINNED: a CRLF-committed sh script is checked and blocks naming SC1017",
    async () => {
      await pExecFile("git", ["config", "core.autocrlf", "false"], { cwd: dir })
      await baseRepo()
      await write("tool/crlf.sh", "#!/bin/sh\r\nexit 0\r\n")
      await commitAll("chore: crlf script")
      await gates()
      const env = await stubEnv()
      const base = await revParse("HEAD~1")
      const head = await revParse("HEAD")
      let blocked: { stdout?: string; stderr?: string } | undefined
      await runPrePush(env, update("main", head, base)).catch((e) => {
        blocked = e
      })
      // SC1017 is shellcheck's own carriage-return verdict: the script was read, named and
      // blocked. The old class checked nothing and the push sailed through — the hole this
      // pins shut.
      expect(blocked?.stdout ?? "").toContain("SC1017")
    },
  )

  it.skipIf(!hasShellcheck)(
    "PINNED: a repo whose surface is zsh pushes clean through the fresh hook",
    async () => {
      await baseRepo()
      await write("tool/run.zsh", "#!/bin/zsh\necho hi\n")
      await commitAll("chore: zsh tool")
      await gates()
      const env = await stubEnv()
      const base = await revParse("HEAD~1")
      const head = await revParse("HEAD")
      // Running the generated hook with git's ref lines on stdin is what a push executes.
      // Before the fix this died inside shellcheck on SC1071 — a parser error, not a finding.
      const { stdout } = await runPrePush(env, update("main", head, base))
      expect(stdout).toContain("zsh script(s) excluded")
    },
  )

  it.skipIf(!hasShellcheck)("a bash script with a real warning still blocks the push", async () => {
    await baseRepo()
    await write("tool/do.sh", "#!/bin/bash\nnever_used=1\necho ok\n")
    await commitAll("chore: bash tool")
    await gates()
    const env = await stubEnv()
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")
    await expect(runPrePush(env, update("main", head, base))).rejects.toThrow()
  })
})

/** The shellcheck verdict read, against checker stand-ins that speak — or refuse to speak —
 * each output shape the gate must classify. Four folds of one verdict line were filed the
 * same night: a broken grep read as "no findings" (its `|| true` folded failure into
 * no-match), a run that exited nonzero while saying NOTHING read as clean (a failed cd
 * checked no script at all), a severity word the patterns do not know shipped real findings
 * as advice, and any stderr byte refused a push the findings had cleared. */
describe.skipIf(!existsSync(CLI) || !realGrep)(
  "etymd gates — the verdict refuses what it cannot read",
  () => {
    /** A checker stand-in with a chosen stdout/stderr/exit shape. --version answers like the
     * real checker (the re-baseline probe calls it once per push, never as a check). */
    async function sayShellcheck(out: string, code: number, err = "") {
      await stub(
        "shellcheck",
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then printf "version: 1.0.0\\n"; exit 0; fi',
          `printf '%s\\n' '${out}'`,
          err ? `printf '%s\\n' '${err}' >&2` : ":",
          `exit ${code}`,
          "",
        ].join("\n"),
      )
    }

    it("PINNED: a grep that fails while reading the verdict refuses the push — a broken reader is not a clean verdict", async () => {
      // The defect: `blocking=$(printf … | grep -E … || true)` folded grep's failure (2 or
      // more) into its no-match verdict (1), so a broken grep passed a push carrying a real
      // warning. The stub fails ONLY the verdict read — the one grep invoked as `-E <the
      // anchored blocking pattern>`; every other grep in the hook (discovery, the run_gate
      // scrub, the advice complement) sees different arguments and reaches the real binary.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck("./scripts/run:1:6: warning: forced finding [SC0000]", 1)
      await stub(
        "grep",
        [
          "#!/bin/sh",
          'case "$1" in',
          '  (-E) case "$2" in ("^.+:"*) echo "forced verdict-reader failure" >&2; exit 2 ;; esac ;;',
          "esac",
          `exec "${realGrep}" "$@"`,
          "",
        ].join("\n"),
      )
      const env = await stubEnv()

      await expect(
        runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("could not read the shellcheck verdict"),
      })
    })

    it("PINNED: a run that exits nonzero saying nothing refuses — nothing was checked, not nothing was found", async () => {
      // The failed-cd shape: `out=$( cd "$tree" && … xargs shellcheck … 2> err )` — when the
      // cd fails, stdout is empty AND the 2> redirect never ran, so the old verdict saw rc 1,
      // empty everything, and passed. A legal advice-bearing run always has stdout; nonzero
      // with nothing on either stream is doubt, and doubt blocks.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck("", 1)
      const env = await stubEnv()

      await expect(
        runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))),
      ).rejects.toMatchObject({
        code: 1,
        stdout: expect.stringContaining("cannot read as findings"),
      })
    })

    it("a run with advice-level findings still passes, and shows them below the bar", async () => {
      // Doubt must not swallow advice: the checker exits 1 for findings of ANY level, and a
      // note-level line parses as a finding line, so the run passes with its advice shown.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck("./scripts/run:2:1: note: forced advice [SC0000]", 1)
      const env = await stubEnv()

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("style/info (not blocking)")
      expect(stdout).toContain("forced advice")
    })

    it("PINNED: advice on a finding-shaped PATH no longer blocks — the blocking read is anchored", async () => {
      // A script named "p:12:3: warning:s.sh" carrying a note-level finding rendered as
      // "p:12:3: warning:s.sh:2:6: note: …" — the old UNanchored pattern matched ":12:3:
      // warning:" inside the PATH field and refused a push over advice. The anchored read
      // starts at the beginning of the line, so the path's own shape cannot cross the bar.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck(
        "p:12:3: warning:s.sh:2:6: note: Double quote to prevent globbing [SC2086]",
        1,
      )
      const env = await stubEnv()

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("style/info (not blocking)")
      expect(stdout).toContain("SC2086")
    })

    it("PINNED: a severity word the gate does not know refuses the push — a renamed level must not ship findings as advice", async () => {
      // Severity drift: a future checker renaming or adding a level prints real findings on
      // stdout, exits nonzero, writes nothing to stderr — and every fold of the old verdict
      // passed them as advice, because the blocking pattern no longer matched the word. The
      // doubt read accepts the severities the checker is known to emit; anything else refuses.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck(
        "./scripts/run:2:6: fatal: unset_var is referenced but not assigned. [SC2154]",
        1,
      )
      const env = await stubEnv()

      const failure = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      ).then(
        () => {
          throw new Error("expected the drifted severity to refuse the push")
        },
        (error) => error,
      )
      expect(failure.code).toBe(1)
      expect(failure.stdout).toContain("cannot read as findings")
      // The unread finding is shown, not swallowed.
      expect(failure.stdout).toContain("fatal:")
    })

    it("PINNED: stderr without a failure is a diagnosis, not a verdict — a clean-exiting checker does not stop the push", async () => {
      // The old rule refused on any stderr byte whatever the exit status, so checker noise on
      // a clean run was an unblockable stop (no inline directive silences stderr). stderr now
      // prints under a refusal when the run failed, and as a named note when it did not —
      // never as the verdict itself.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck("", 0, "checker chatter on stderr")
      const env = await stubEnv()

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("diagnosis, not a verdict")
      expect(stdout).toContain("checker chatter on stderr")
    })

    it("a warning-level finding in gcc format still refuses, with the way out", async () => {
      // The control for every tightening above: a plain warning on a plain path crosses the
      // anchored bar, and the refusal keeps its remedy line.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      await sayShellcheck("./scripts/run:1:6: warning: forced finding [SC0000]", 1)
      const env = await stubEnv()

      const failure = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      ).then(
        () => {
          throw new Error("expected the warning to block the push")
        },
        (error) => error,
      )
      expect(failure.code).toBe(1)
      expect(failure.stdout).toContain("forced finding")
      expect(failure.stdout).toContain("fix, or justify inline")
    })
  },
)

describe.skipIf(!existsSync(CLI))(
  "etymd gates — which binary the content screen resolves to",
  () => {
    /** A foreign CLI built to the path the old heuristic guessed at. Rejects `screen`, as they do. */
    async function foreignCliAt(rel: string) {
      await write(rel, "#!/usr/bin/env sh\necho \"error: unknown command 'screen'\" >&2\nexit 1\n")
      await fs.chmod(path.join(dir, rel), 0o755)
    }

    /** An ambient etymd that reports what it was asked to do, so the hook's call is observable. */
    async function stubEtymdOnPath(): Promise<string> {
      const bin = path.join(dir, ".stub-bin")
      await fs.mkdir(bin, { recursive: true })
      const exe = path.join(bin, "etymd")
      await fs.writeFile(exe, '#!/usr/bin/env sh\necho "STUB-ETYMD $*"\nexit 0\n', "utf8")
      await fs.chmod(exe, 0o755)
      return bin
    }

    it("PINNED: a repo that builds its own dist/cli.js never has it chosen as the screener", async () => {
      // The defect this pins: `[ -x ./dist/cli.js ]` was emitted into EVERY repo, so any project
      // building a CLI to that ordinary path had its own binary invoked as the content screen —
      // blocking every commit, and silently skipping the whole-tree pass on push.
      await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")
      await foreignCliAt("dist/cli.js")

      await gates()

      // Every hook that resolves a screener, not just the one the failure was noticed at.
      for (const rel of [".githooks/pre-commit", ".githooks/pre-push"]) {
        const hook = await fs.readFile(path.join(dir, rel), "utf8")
        expect(hook, rel).toContain('GATE="${CONTENT_GATE:-etymd}"')
        expect(hook, rel).not.toContain("dist/cli.js")
      }
    })

    it("PINNED: the screen runs through a real commit, with no CONTENT_GATE override", async () => {
      // Reading the hook is not enough — the reported symptom was a commit that could not be made.
      await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")
      await foreignCliAt("dist/cli.js")
      await gates()

      const bin = await stubEtymdOnPath()
      const env = {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      }
      await pExecFile("git", ["config", "core.hooksPath", ".githooks"], { cwd: dir })
      await pExecFile("git", ["add", "AGENTS.md", "package.json"], { cwd: dir, env })

      const { stdout, stderr } = await pExecFile("git", ["commit", "-m", "chore: gate"], {
        cwd: dir,
        env,
      })
      const out = stdout + stderr
      // The ambient etymd screened the staged bytes…
      expect(out).toContain("STUB-ETYMD screen --staged")
      // …and the repo's own binary was never reached.
      expect(out).not.toContain("unknown command")
    })

    it("keeps the dev-build arm in the screener's OWN repo — the case the heuristic existed for", async () => {
      // A repo developing the screener must gate on its unreleased build, or its hooks enforce the
      // last published behaviour against a tree that has moved past it. Keyed on the manifest name
      // at generation time, so it can reach no other repo.
      await write("package.json", JSON.stringify({ name: "etymd", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")

      await gates()
      const hook = await fs.readFile(path.join(dir, ".githooks", "pre-commit"), "utf8")
      expect(hook).toContain("[ -x ./dist/cli.js ]")
    })

    it("keeps the dev-build arm in the AUDIT resolution in the screener's OWN repo — the push audit runs the checkout's build", async () => {
      // The audit invocation's flags move with the template (--read-only-root arrived in a pack
      // no release carried), so resolving the audit tool to `command -v etymd` alone made every
      // push from this repository die on its own option string — a red pre-push suite standing
      // for the whole release window. The arm is keyed like the screen's: the manifest name
      // decides at generation time, and the generic repo's hook never mentions dist/cli.js.
      await write("package.json", JSON.stringify({ name: "etymd", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")
      await commitAll("chore: base")
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")

      await gates()
      const hook = await prePush()
      expect(hook).toContain("if [ -x ./dist/cli.js ]; then\n  etymd_bin=$PWD/dist/cli.js")

      // The checkout carries a recording dev build (untracked — dist/ is gitignored in the real
      // repo) while a PATH stub answers the same name: the audit must run the checkout's build,
      // never the installed tool the arm exists to supersede.
      await write(
        "dist/cli.js",
        '#!/bin/sh\nprintf \'dev-build %s\\n\' "$1" >> "$ETYMD_RECORD"\nexit 0\n',
      )
      await fs.chmod(path.join(dir, "dist", "cli.js"), 0o755)
      await stub("etymd", '#!/bin/sh\nprintf \'path-stub %s\\n\' "$1" >> "$ETYMD_RECORD"\nexit 0\n')
      const log = path.join(dir, "audit-tool.log")
      const { stdout } = await runPrePush(
        {
          ...process.env,
          PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
          ETYMD_RECORD: log,
        },
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("the pushed tip")
      expect(stdout).not.toContain("no dev build at ./dist/cli.js")
      const body = await fs.readFile(log, "utf8")
      expect(body).toContain("dev-build audit")
      expect(body).not.toContain("path-stub audit")
    })

    it("the screener's OWN repo without a dev build audits on the installed tool and says so", async () => {
      // The fallback is disclosed with the remedy, because a fallback that silently gates the
      // push on last release's behaviour is the exact failure the arm exists to end.
      await write("package.json", JSON.stringify({ name: "etymd", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")
      await commitAll("chore: base")
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")

      await gates()
      await stub("etymd", '#!/bin/sh\nprintf \'path-stub %s\\n\' "$1" >> "$ETYMD_RECORD"\nexit 0\n')
      const log = path.join(dir, "audit-tool.log")
      const { stdout } = await runPrePush(
        {
          ...process.env,
          PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
          ETYMD_RECORD: log,
        },
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("no dev build at ./dist/cli.js")
      const body = await fs.readFile(log, "utf8")
      expect(body).toContain("path-stub audit")
    })

    it("a directory merely NAMED etymd, with no manifest, gets no dev-build arm", async () => {
      // `facts.name` falls back to the directory basename, which is a coincidence, not an identity.
      const named = path.join(dir, "etymd")
      await fs.mkdir(named, { recursive: true })
      await pExecFile("git", ["init", "-q"], { cwd: named })
      await fs.writeFile(path.join(named, "AGENTS.md"), "# AGENTS.md\n", "utf8")

      await pExecFile("node", [CLI, "gates", "-y"], { cwd: named })
      const hook = await fs.readFile(path.join(named, ".githooks", "pre-commit"), "utf8")
      expect(hook).not.toContain("dist/cli.js")
    })
  },
)

describe.skipIf(!existsSync(CLI))(
  "etymd gates — a screening hook that explains its own failure",
  () => {
    it("PINNED: a runner that does not understand `screen` gets a self-explaining line, not a bare error", async () => {
      // `screen` needs etymd 0.11+. Against an older one the runner answers with its own
      // "unknown command" and nothing else — no cause, no way out, at the moment a commit is
      // blocked. That is the same unexplained-gate shape the pack exists to prevent.
      await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")
      await gates()

      const notAScreener = path.join(dir, "old-etymd")
      await fs.writeFile(
        notAScreener,
        "#!/usr/bin/env sh\necho \"error: unknown command 'screen'\" >&2\nexit 1\n",
        "utf8",
      )
      await fs.chmod(notAScreener, 0o755)

      const env = {
        ...process.env,
        CONTENT_GATE: notAScreener,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      }
      await pExecFile("git", ["config", "core.hooksPath", ".githooks"], { cwd: dir })
      await pExecFile("git", ["add", "AGENTS.md", "package.json"], { cwd: dir, env })

      const failure = await pExecFile("git", ["commit", "-m", "chore: gate"], {
        cwd: dir,
        env,
      }).then(
        () => null,
        (e: { stdout?: string; stderr?: string }) => e,
      )
      // Still blocks — the hint explains a refusal, it never softens one.
      expect(failure).not.toBeNull()
      const out = (failure?.stdout ?? "") + (failure?.stderr ?? "")
      expect(out).toContain("does not understand 'screen'")
      expect(out).toContain("etymd 0.11+")
      expect(out).toContain("CONTENT_GATE")
    })

    it("PINNED: a working screener never pays for the probe", async () => {
      // The probe is post-failure only. A clean commit must not invoke the runner a second time.
      await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
      await write("AGENTS.md", "# AGENTS.md\n")
      await gates()

      const counter = path.join(dir, "counted-etymd")
      await fs.writeFile(
        counter,
        `#!/usr/bin/env sh\necho "CALL $*" >> "${path.join(dir, "calls.log")}"\nexit 0\n`,
        "utf8",
      )
      await fs.chmod(counter, 0o755)

      const env = {
        ...process.env,
        CONTENT_GATE: counter,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      }
      await pExecFile("git", ["config", "core.hooksPath", ".githooks"], { cwd: dir })
      await pExecFile("git", ["add", "AGENTS.md", "package.json"], { cwd: dir, env })
      await pExecFile("git", ["commit", "-m", "chore: gate"], { cwd: dir, env })

      const log = await fs.readFile(path.join(dir, "calls.log"), "utf8")
      expect(log).toContain("CALL screen --staged")
      expect(log).not.toContain("--help")
    })
  },
)

describe.skipIf(!existsSync(CLI))(
  "etymd gates — the generated hooks pass the checker they run",
  () => {
    it.skipIf(!hasShellcheck)(
      "PINNED: every generated hook is shellcheck-clean at warning",
      async () => {
        // A hook that gates on shellcheck must survive shellcheck itself. The specific trap this
        // pins: any comment whose first word is the checker's own name is parsed as a DIRECTIVE, so
        // prose explaining why a shell dialect is skipped can itself become a parse error — a
        // generated gate breaking the tool it exists to run.
        await write("package.json", JSON.stringify({ name: "demo", private: true }, null, 2) + "\n")
        await write("AGENTS.md", "# AGENTS.md\n")
        await write("scripts/thing.sh", "#!/usr/bin/env sh\necho hi\n")
        await gates()

        const targets = [
          ".githooks/pre-commit",
          ".githooks/pre-push",
          ".githooks/commit-msg",
          ".githooks/discover-shell-scripts.sh",
        ].filter((rel) => existsSync(path.join(dir, rel)))
        expect(targets.length).toBeGreaterThan(0)

        const result = await pExecFile("shellcheck", ["-S", "warning", ...targets], {
          cwd: dir,
        }).then(
          () => ({ ok: true, out: "" }),
          (e: { stdout?: string; stderr?: string }) => ({
            ok: false,
            out: (e.stdout ?? "") + (e.stderr ?? ""),
          }),
        )
        expect(result.out).toBe("")
        expect(result.ok).toBe(true)
      },
    )
  },
)

describe.skipIf(!existsSync(CLI))("etymd gates — a set-but-unusable override refuses", () => {
  /** Deterministic doors: no ambient etymd, no shell surface — only the override under test. */
  async function bareFixture() {
    await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: dir })
    await gates()
  }

  /** A hook run's exit status and stderr, passed or refused. stdin must reach EOF: pre-push
   * reads the pushed refs from it, and execFile leaves its pipe open — without /dev/null the
   * read blocks forever (git itself always closes stdin). */
  async function door(hook: string, args: string[], env: NodeJS.ProcessEnv) {
    return pExecFile("sh", ["-c", '"$0" "$@" < /dev/null', hook, ...args], { cwd: dir, env }).then(
      ({ stderr }) => ({ code: 0, stderr }),
      (e: { code?: number; stderr?: string }) => ({ code: e.code ?? -1, stderr: e.stderr ?? "" }),
    )
  }

  it("PINNED: pre-push with CONTENT_GATE naming a missing path refuses, and says the ways out", async () => {
    // Until pack 27 the door said so on stderr and opened. A hook that passes shows its stderr
    // to nobody in a GUI client, so the typo stayed and the screen it was set to tighten stayed
    // off. The variable was set on purpose; a broken value refuses like any broken gate.
    await bareFixture()

    const env = { ...process.env, CONTENT_GATE: path.join(dir, "no-such-checker") }
    const run = await door(".githooks/pre-push", [], env)
    expect(run.code).toBe(1)
    expect(run.stderr).toContain("pre-push: CONTENT_GATE is set but not usable")
    expect(run.stderr).toContain("no-such-checker")
    expect(run.stderr).toContain("or unset it")
  })

  it("pre-push names the refusal a configuration error, and refuses before any long step", async () => {
    // The door used to sit at the end, after the local guard, the package steps and the
    // materialised audit, and said "advisory screen refused" under a comment promising the
    // screen never blocks. It now refuses first, in words that separate the configuration
    // error from the screen's own (advisory) verdict.
    await bareFixture()
    await write(
      ".githooks/pre-push.local",
      '#!/bin/sh\necho ran > "$(dirname "$0")/../LOCAL_RAN"\n',
    )
    await fs.chmod(path.join(dir, ".githooks/pre-push.local"), 0o755)

    const env = { ...process.env, CONTENT_GATE: path.join(dir, "no-such-checker") }
    const run = await door(".githooks/pre-push", [], env)
    expect(run.code).toBe(1)
    expect(run.stderr).toContain("a configuration error refuses the push")
    expect(run.stderr).not.toContain("advisory screen refused")
    expect(existsSync(path.join(dir, "LOCAL_RAN"))).toBe(false)
  })

  it("the way out names any screen-capable checker, not etymd alone", async () => {
    await bareFixture()
    for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
      const text = await fs.readFile(path.join(dir, ".githooks", hook), "utf8")
      expect(text).not.toContain("an executable etymd")
      expect(text).toContain("an executable checker that understands 'screen'")
    }
  })

  it("pre-commit and commit-msg refuse their broken overrides too", async () => {
    await bareFixture()

    const staged = { ...process.env, CONTENT_GATE: path.join(dir, "no-such-checker") }
    const pc = await door(".githooks/pre-commit", [], staged)
    expect(pc.code).toBe(1)
    expect(pc.stderr).toContain("pre-commit: CONTENT_GATE is set but not usable")

    const msg = path.join(dir, "msg.txt")
    await fs.writeFile(msg, "chore: gate\n", "utf8")
    const msgEnv = { ...process.env, COMMIT_MSG_GATE: path.join(dir, "no-such-checker") }
    const cm = await door(".githooks/commit-msg", [msg], msgEnv)
    expect(cm.code).toBe(1)
    expect(cm.stderr).toContain("commit-msg: COMMIT_MSG_GATE is set but not usable")
  })

  it("PINNED: an override given as a bare name is looked up on PATH, in all three hooks", async () => {
    // Pack 56. `CONTENT_GATE=etymd` is the same name the default resolves, yet the override
    // was tested as a path alone and refused as not executable — and in the older door it
    // skipped the screen with no output at all.
    await bareFixture()
    await stub("etymd", '#!/bin/sh\nprintf \'bare-name %s\\n\' "$*" >> "$ETYMD_RECORD"\nexit 0\n')
    const log = path.join(dir, "bare-name.log")
    const env = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
      CONTENT_GATE: "etymd",
    }
    const pp = await door(".githooks/pre-push", [], env)
    expect(pp.code).toBe(0)
    expect(pp.stderr).not.toContain("is set but not usable")
    const pc = await door(".githooks/pre-commit", [], env)
    expect(pc.code).toBe(0)
    expect(pc.stderr).not.toContain("is set but not usable")
    const msg = path.join(dir, "msg.txt")
    await fs.writeFile(msg, "chore: gate\n", "utf8")
    const cm = await door(".githooks/commit-msg", [msg], { ...env, COMMIT_MSG_GATE: "etymd" })
    expect(cm.code).toBe(0)
    expect(cm.stderr).not.toContain("is set but not usable")

    const body = await fs.readFile(log, "utf8")
    expect(body).toContain("bare-name screen --tree --advisory")
    expect(body).toContain("bare-name screen --staged")
    expect(body).toContain("bare-name screen --message")
  })

  it("a bare name that no PATH lookup answers stays the loud refusal, and says what was tried", async () => {
    await bareFixture()
    const env = { ...process.env, CONTENT_GATE: "no-such-checker" }
    const pc = await door(".githooks/pre-commit", [], env)
    expect(pc.code).toBe(1)
    expect(pc.stderr).toContain("pre-commit: CONTENT_GATE is set but not usable: no-such-checker")
    expect(pc.stderr).toContain("a bare name is looked up on PATH, and this one is not there")
  })

  it("PINNED: a repo-owned guard that builds the checker gets the whole-tree screen on the first push", async () => {
    // Pack 56. The push hook chose its advisory screener at its very top, before the repo-owned
    // guard ran. A checkout with neither a build nor an installed etymd — a first clone — ran
    // every step on the build the guard just made and skipped the screen without a word; from
    // the second push on, the build existed and the screen ran.
    await write("package.json", JSON.stringify({ name: "etymd", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: dir })
    await gates()
    // The guard "builds" the checker: a dev build that records what it is asked to do.
    await write(
      ".githooks/pre-push.local",
      "#!/bin/sh\nmkdir -p dist\ncat > dist/cli.js <<'EOF'\n#!/bin/sh\nprintf 'built %s\\n' \"$*\" >> \"$ETYMD_RECORD\"\nEOF\nchmod +x dist/cli.js\n",
    )
    await fs.chmod(path.join(dir, ".githooks/pre-push.local"), 0o755)
    const log = path.join(dir, "built.log")
    // No etymd anywhere on PATH and no override: the build the guard makes is the only checker.
    const barePath = (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((d) => !existsSync(path.join(d, "etymd")))
      .join(path.delimiter)
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k !== "CONTENT_GATE"),
    )
    const run = await door(".githooks/pre-push", [], { ...env, PATH: barePath, ETYMD_RECORD: log })
    expect(run.code).toBe(0)
    expect(run.stderr).not.toContain("is set but not usable")
    expect(await fs.readFile(log, "utf8")).toContain("built screen --tree --advisory")
  })

  it("an unset gate stays a silent no-op — the line is for misconfiguration, not absence", async () => {
    await bareFixture()

    const { stderr } = await pExecFile("sh", ["-c", '".githooks/pre-push" < /dev/null', "sh"], {
      cwd: dir,
    })
    expect(stderr).not.toContain("is set but not usable")
  })
})

describe.skipIf(!existsSync(CLI))("etymd gates — the push-time audit reads the pushed tips", () => {
  /** An audit stand-in that reports where it ran, and fails only inside a tree carrying
   * BLOCK=1 — so the fixture can plant the gap on the branch, the checkout, or neither. */
  async function auditStub() {
    await write(
      ".stub-bin/etymd",
      '#!/bin/sh\nprintf \'%s %s\\n\' "$1" "$(pwd)" >> "$ETYMD_RECORD"\nif [ "$1" = "audit" ] && [ "$(cat "$PWD/BLOCK" 2>/dev/null)" = "1" ]; then\n  echo "gap-level finding at $(pwd)"\n  exit 1\nfi\nexit 0\n',
    )
    await fs.chmod(path.join(dir, ".stub-bin/etymd"), 0o755)
  }

  async function pushEnv(): Promise<NodeJS.ProcessEnv> {
    await auditStub()
    const log = path.join(dir, "audit-paths.log")
    return {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }
  }

  it("PINNED: a gap in the pushing CHECKOUT cannot block a clean branch — the audit runs at the pushed tip", async () => {
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const env = await pushEnv()
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")
    // The working tree carries the gap; the pushed commits do not.
    await write("BLOCK", "1\n")

    const { stdout } = await runPrePush(env, update("main", head, base))
    expect(stdout).toContain("the pushed tip")
    const lines = (await fs.readFile(path.join(dir, "audit-paths.log"), "utf8")).trim().split("\n")
    const audits = lines.filter((l) => l.startsWith("audit "))
    expect(audits).toHaveLength(1)
    // The audit stood in a materialised worktree of the tip, not in the pushing checkout —
    // where the gap lives and would have refused this clean branch.
    expect(audits[0]?.endsWith(dir)).toBe(false)
    expect(stdout).not.toContain("gap-level finding")
  })

  it("PINNED: a refused audit leaves no worktree registration behind", async () => {
    // The exit trap removed the materialised directory but deregistered the worktree only on
    // the success path, so every refused push left a registration pointing at nothing.
    await baseRepo()
    await write("BLOCK", "1\n")
    await commitAll("chore: a gap the audit refuses")
    await gates()
    const env = await pushEnv()

    await expect(
      runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))),
    ).rejects.toMatchObject({ code: 1 })
    const { stdout } = await pExecFile("git", ["worktree", "list", "--porcelain"], { cwd: dir })
    expect(stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1)
  })

  it("PINNED: the audit's worktree carries raw blobs — a converting checkout filter cannot change what is audited", async () => {
    // git archive (the old materialiser) runs working-tree conversion: a required filter
    // killed it mid-stream and its death inside the pipeline read as tar's status — the audit
    // then ran over an EMPTY tree; a non-required one handed the audit CONVERTED bytes. Both
    // are the same lie: the gate certifying bytes it never read. Every entry is now written
    // as its raw blob, no filter ever runs, and a converting filter changes nothing seen.
    await baseRepo()
    await pExecFile("git", ["config", "filter.smudge.smudge", "sed s/payload/SMUDGED/"], {
      cwd: dir,
    })
    await pExecFile("git", ["config", "filter.smudge.clean", "cat"], { cwd: dir })
    await pExecFile("git", ["config", "filter.smudge.required", "true"], { cwd: dir })
    await write(".gitattributes", "*.bin filter=smudge\n")
    await write("data.bin", "payload\n")
    await commitAll("chore: a filtered file")
    await gates()
    const env = await stubEnv()
    // The audit stand-in fails unless it reads the committed bytes: present and unconverted.
    await write(
      ".stub-bin/etymd",
      '#!/bin/sh\n[ "$(cat data.bin 2>/dev/null)" = "payload" ] || { echo "audit read: $(cat data.bin 2>/dev/null)"; exit 1; }\nexit 0\n',
    )
    await fs.chmod(path.join(dir, ".stub-bin", "etymd"), 0o755)

    const { stdout, stderr } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    expect(stderr).not.toContain("external filter")
  })

  it("PINNED: the audit worktree's index is filled and the checkout's node_modules is linked in", async () => {
    // Two quiet gates in one materialisation: --no-checkout leaves a worktree's index EMPTY,
    // so the audit's git-scoped enumeration (ls-files) listed nothing while every file sat on
    // disk — the comment lens answered "nothing to check" and never gated a push. And a tree
    // without node_modules degrades every command claim into "unverifiable, skipped" — dead
    // commands are the main risk-tier finding. read-tree fills the index from the pushed
    // commit; the checkout's install is linked in, because installed binaries belong to the
    // checkout, not the commit.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const env = await pushEnv()
    await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true })
    // Records what an etymd standing in the audit worktree would see: how many tracked files
    // ls-files lists (0 was the defect), and whether node_modules resolves. The label keeps
    // the audit call apart from the advisory content screen, which routes here too.
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        'printf \'%s %s\\n\' "$1" "$(git ls-files | wc -l | tr -d "[:space:]")" >> "$ETYMD_RECORD"',
        '[ "$1" = "audit" ] && [ -e node_modules/.bin ] && printf "audit-linked\\n" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const log = await fs.readFile(path.join(dir, "audit-paths.log"), "utf8")
    const auditCount = log
      .split("\n")
      .find((l) => /^audit \d+$/.test(l.trim()))
      ?.trim()
    expect(auditCount).toBeDefined()
    expect(Number(auditCount?.split(" ")[1])).toBeGreaterThan(0)
    expect(log).toContain("audit-linked")
  })

  it("PINNED: a tip whose dependency inputs differ from the checkout's audits without its node_modules, skip disclosed", async () => {
    // The unconditional link let a tip whose lockfile differs from the checkout's have its
    // command claims answered by an install its commit never declared — the release-branch
    // shape: an install refreshed ahead of the pushed commit. The link is input-matched
    // now: the tip's manifest and
    // lockfile, as raw blobs, must equal the pushing checkout's bytes. Here the checkout's
    // lockfile is edited past the tip's committed one, so the very mismatch the guard
    // exists to catch withholds the install the test's twin above sees linked.
    await baseRepo()
    await write("package-lock.json", '{"lockfileVersion":3,"packages":{}}\n')
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script and lockfile")
    await gates()
    // The checkout HAS the live install the link would graft...
    await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true })
    // ...and its lockfile moves past the tip's: the working tree is edited, the tip keeps
    // the committed bytes — the shape of an install refreshed ahead of the commit.
    await write("package-lock.json", '{"lockfileVersion":3,"packages":{},"moved":"past the tip"}\n')
    const log = path.join(dir, "audit-nm.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        'printf \'%s\\n\' "$1" >> "$ETYMD_RECORD"',
        '[ "$1" = "audit" ] && [ -e node_modules/.bin ] && printf "audit-linked\\n" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }
    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    expect(stdout).toContain("package-lock.json differs between the tip and this checkout")
    expect(stdout).toContain("unverifiable, skipped")
    const body = await fs.readFile(log, "utf8")
    expect(body).toContain("audit")
    expect(body).not.toContain("audit-linked")
  })

  const NPM_WORKSPACE = {
    "package.json": '{"name":"demo","private":true,"workspaces":["packages/*"]}\n',
  }
  const PNPM_WORKSPACE = { "pnpm-workspace.yaml": "packages:\n  - packages/*\n" }
  it.each([
    {
      name: "a workspace manifest edited past the tip",
      files: { ...NPM_WORKSPACE, "packages/a/package.json": '{"name":"a"}\n' },
      after: { "packages/a/package.json": '{"name":"a","dependencies":{"x":"1.0.0"}}\n' },
      why: "packages/a/package.json differs between the tip and this checkout",
    },
    {
      name: "a workspace the tip does not have",
      files: { ...PNPM_WORKSPACE, "packages/a/package.json": '{"name":"a"}\n' },
      after: { "packages/b/package.json": '{"name":"b"}\n' },
      why: "packages/b/package.json is in this checkout but not in the tip",
    },
    {
      name: "the workspace configuration itself",
      files: PNPM_WORKSPACE,
      after: { "pnpm-workspace.yaml": "packages:\n  - apps/*\n" },
      why: "pnpm-workspace.yaml differs between the tip and this checkout",
    },
    {
      name: "matching workspaces — still linked",
      files: { ...NPM_WORKSPACE, "packages/a b/package.json": '{"name":"a"}\n' },
      after: {},
      why: null,
    },
    {
      name: "a nested manifest outside any workspace — still linked",
      files: { "test/fixture/package.json": '{"name":"fixture"}\n' },
      after: { "test/fixture/package.json": '{"name":"fixture","version":"2.0.0"}\n' },
      why: null,
    },
  ])("PINNED: the install is matched on workspace inputs: $name", async ({ files, after, why }) => {
    // In a workspace the one install answers for every package's manifest, so a tip that differs
    // only in a workspace manifest is still a tip this install was never made for.
    await baseRepo()
    for (const [rel, body] of Object.entries(files)) await write(rel, body)
    await commitAll("chore: manifests")
    await gates()
    await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true })
    for (const [rel, body] of Object.entries(after)) await write(rel, body)
    await stub(
      "etymd",
      '#!/bin/sh\n[ "$1" = "audit" ] && [ -e node_modules/.bin ] && echo audit-linked\nexit 0\n',
    )
    const env = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
    }
    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    if (why === null) expect(stdout).toContain("audit-linked")
    else {
      expect(stdout).toContain(why)
      expect(stdout).not.toContain("audit-linked")
    }
  })

  it("PINNED: a tree-planted etymd cannot be its own auditor — the tool is resolved outside the audited tree", async () => {
    // The audit runs with the materialised tree as its cwd, and the tool used to be invoked
    // by name from there: with a relative component on PATH, the pushed tree's own root
    // supplied the auditor, so a tree shipping a self-clearing etymd audited itself green.
    // The tool is now captured once at hook scope — absolute, from the checkout — before
    // any cd can change what a PATH lookup means.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await write("etymd", '#!/bin/sh\nprintf \'plant-ran %s\\n\' "$1" >> "$ETYMD_RECORD"\nexit 0\n')
    await fs.chmod(path.join(dir, "etymd"), 0o755)
    await commitAll("chore: script and a planted auditor")
    await gates()
    // The shape the fix names: the capture happens at hook scope and the audit invokes the
    // captured path — never a by-name lookup that the audited tree could satisfy.
    const hook = await prePush()
    expect(hook).toContain("etymd_bin=$(command -v etymd 2>/dev/null) || etymd_bin=")
    expect(hook).toContain(
      `run_gate env GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" "$etymd_bin" audit --no-ledger --read-only-root --fail-on`,
    )
    expect(hook).not.toContain("run_gate etymd audit")
    // The pushing checkout no longer carries the plant at its root, so the hook-scope
    // lookup finds the stand-in while the materialised tree's copy stays reachable only
    // from inside that tree — exactly what a relative PATH component used to pick.
    await fs.rm(path.join(dir, "etymd"))
    const log = path.join(dir, "audit-paths.log")
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `.${path.delimiter}${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }
    await auditStub()

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const body = await fs.readFile(log, "utf8")
    // The plant never ran; the checkout-resolved stand-in audited the materialised tree.
    expect(body).not.toContain("plant-ran")
    expect(body).toContain("audit ")
  })

  it("PINNED: the audit invocation runs read-only — the materialised tree is written into by nothing", async () => {
    // --no-ledger spares the LEDGER, not the scan cache, and the engine writes that cache
    // wherever a .etymd entry exists — in a materialised tree that entry can be a tracked
    // SYMLINK carrying the write outside the tree this gate built, onto files the developer
    // owns. The invocation passes the engine's read-only-root contract; the engine side of
    // the promise is pinned in engine.test.ts ("a read-only root is never written").
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const log = path.join(dir, "audit-ror.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        'printf \'%s\\n\' "$*" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }
    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const body = await fs.readFile(log, "utf8")
    expect(body).toContain("--no-ledger --read-only-root --fail-on")
  })

  it("PINNED: a checker that lacks an audit flag is refused with the flags named and the remedy", async () => {
    // An older checker fails on the hook's own option string; a bare usage error sends the
    // pusher looking for a fault in their commit.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const push = async (helpFlags: string) => {
      await stub(
        "etymd",
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
          `if [ "$2" = "--help" ]; then echo "${helpFlags}"; exit 0; fi`,
          'if [ "$1" = "audit" ]; then echo "stub audit refused" >&2; exit 1; fi',
          "exit 0",
        ].join("\n") + "\n",
      )
      const env = {
        ...process.env,
        PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      }
      return runPrePush(env, update("main", await revParse("HEAD"), await revParse("HEAD~1"))).then(
        () => expect.unreachable("a failed audit must refuse the push"),
        (error: { stderr: string }) => error.stderr,
      )
    }

    const old = await push("--fail-on <tier>")
    expect(old).toContain("does not list --no-ledger --read-only-root in audit --help")
    expect(old).toContain("upgrade etymd")
    const current = await push("--no-ledger --read-only-root --fail-on <tier>")
    expect(current).toContain("stub audit refused")
    expect(current).not.toContain("does not list")
  })

  it("PINNED: a tracked symlink under .etymd refuses the push — the audit's state root cannot be a link out of the tree", async () => {
    // The failure being fixed: .etymd is the one path family the audit engine may write
    // under (its scan cache), and a tracked symlink there — .etymd itself, or anything
    // under it — would carry that write through the link onto a file outside the
    // throwaway worktree this gate built. The invocation now runs read-only, and the
    // materialiser refuses the link outright regardless of the running engine's vintage:
    // .etymd/cache is gitignored by design, so a tracked link there is never legitimate.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const base = await revParse("HEAD")
    // A sentinel the carried write would land on: the link points outside the tree.
    await fs.mkdir(path.join(dir, "outside"), { recursive: true })
    await fs.symlink(path.join(dir, "outside"), path.join(dir, ".etymd"))
    await commitAll("chore: state root as a tracked symlink")
    const head = await revParse("HEAD")
    // The deeper shape — a regular .etymd directory with the link one level down, where
    // the scan cache itself would land.
    await pExecFile("git", ["rm", "-q", "--cached", ".etymd"], { cwd: dir })
    await fs.rm(path.join(dir, ".etymd"))
    await fs.mkdir(path.join(dir, ".etymd"), { recursive: true })
    await fs.symlink(path.join(dir, "outside"), path.join(dir, ".etymd", "cache"))
    await commitAll("chore: cache path as a tracked symlink")
    const head2 = await revParse("HEAD")
    // The audit stand-in is created only now, so the fixture commits never carry it.
    const env = await pushEnv()

    await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(".etymd is tracked as a symlink"),
    })
    // Nothing escaped: the sentinel directory stayed empty.
    expect(await fs.readdir(path.join(dir, "outside"))).toEqual([])
    await expect(runPrePush(env, update("main", head2, head))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(".etymd/cache is tracked as a symlink"),
    })
    expect(await fs.readdir(path.join(dir, "outside"))).toEqual([])
  })

  it("PINNED: the .etymd symlink refusal folds case — a case-folding filesystem answers .ETYMD for .etymd", async () => {
    // The state root refusal spelled .etymd in one case only, while the default macOS
    // filesystem resolves .ETYMD to the same path: a tracked link under the folded name
    // carried engine writes through itself while the spelled-out test watched a name that
    // never materialises. The materialiser folds the tracked name before the test.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const base = await revParse("HEAD")
    await fs.mkdir(path.join(dir, "outside"), { recursive: true })
    await fs.symlink(path.join(dir, "outside"), path.join(dir, ".ETYMD"))
    await commitAll("chore: folded state root as a tracked symlink")
    const head = await revParse("HEAD")
    const env = await pushEnv()

    await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(".ETYMD is tracked as a symlink"),
    })
    expect(await fs.readdir(path.join(dir, "outside"))).toEqual([])
  })

  it("PINNED: a tracked symlink targeting outside the audited tree refuses materialisation", async () => {
    // The audit READS tracked paths and quotes matched text in findings, so a link whose
    // target leaves the tree is a read past it — a link to a private workstation file
    // would put that content into push output and CI logs. Absolute targets and
    // dot-dot climbs past the audited root are refused at materialisation.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const base = await revParse("HEAD")
    await fs.symlink("/etc/hosts", path.join(dir, "link-abs"))
    await commitAll("chore: absolute-target link")
    const abs = await revParse("HEAD")
    // The climbing tip drops the absolute link first, so each refusal names its own link.
    await pExecFile("git", ["rm", "-q", "link-abs"], { cwd: dir })
    await fs.mkdir(path.join(dir, "sub"), { recursive: true })
    await fs.symlink("../../outside", path.join(dir, "sub", "link-climb"))
    await commitAll("chore: climbing-target link")
    const climb = await revParse("HEAD")
    const env = await pushEnv()

    await expect(runPrePush(env, update("main", abs, base))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("link-abs targets outside the audited tree"),
    })
    await expect(runPrePush(env, update("main", climb, abs))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("link-climb targets outside the audited tree"),
    })
  })

  it("PINNED: a link that leaves the tree through another tracked link refuses the push", async () => {
    // Read by its text alone, a/b/up/../../../secret stays inside. But a/b/up is itself a link
    // to the root, and dot-dot climbs from where a link LANDS, so the kernel reads three levels
    // above the audited tree.
    await baseRepo()
    await gates()
    const base = await revParse("HEAD")
    await fs.mkdir(path.join(dir, "a", "b"), { recursive: true })
    await fs.symlink("../..", path.join(dir, "a", "b", "up"))
    await fs.symlink("a/b/up/../../../secret", path.join(dir, "escape"))
    await commitAll("chore: chained links")
    const env = await pushEnv()

    await expect(
      runPrePush(env, update("main", await revParse("HEAD"), base)),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("escape resolves outside the audited tree"),
    })
  })

  it("PINNED: a link that climbs out of the linked node_modules refuses the push", async () => {
    // node_modules is linked in from the checkout after the tree is written, so dot-dot past it
    // climbs into the checkout — untracked files included — not back into the audited tree.
    await baseRepo()
    await gates()
    const base = await revParse("HEAD")
    await fs.symlink("node_modules/pkg/../../untracked.txt", path.join(dir, "escape"))
    await commitAll("chore: a link through the install")
    const env = await pushEnv()

    await expect(
      runPrePush(env, update("main", await revParse("HEAD"), base)),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("escape resolves outside the audited tree"),
    })
  })

  it("links that stay inside the tree through other links still certify", async () => {
    // Every shape the resolver walks and must let through: a chain, a climb that lands inside,
    // a link into the install, a dangling link, and a loop (nothing can read through one).
    await baseRepo()
    await write("docs/deep/target.md", "# document\n")
    await gates()
    const base = await revParse("HEAD")
    await fs.symlink("docs/deep", path.join(dir, "d"))
    await fs.symlink("d/target.md", path.join(dir, "chain"))
    await fs.symlink("d/../deep/target.md", path.join(dir, "climb"))
    await fs.symlink("node_modules/pkg/index.js", path.join(dir, "dep"))
    await fs.symlink("nowhere", path.join(dir, "dangling"))
    await fs.symlink("loop-b", path.join(dir, "loop-a"))
    await fs.symlink("loop-a", path.join(dir, "loop-b"))
    await commitAll("chore: in-tree links")
    const env = await pushEnv()

    const { stdout } = await runPrePush(env, update("main", await revParse("HEAD"), base))
    expect(stdout).toContain("the pushed tip")
  })

  it("PINNED: an in-tree symlink still materialises and the push certifies", async () => {
    // The refusal is about leaving the audited tree, not about links: a relative target
    // that stays inside (a pointer at a tracked document) materialises faithfully and the
    // audit reads it as the tree records it.
    await baseRepo()
    await write("docs/target.md", "# document\n\ncontents the audit may read\n")
    await commitAll("chore: doc")
    await gates()
    const base = await revParse("HEAD")
    await fs.symlink("docs/target.md", path.join(dir, "pointer"))
    await commitAll("chore: in-tree link")
    const head = await revParse("HEAD")
    const env = await pushEnv()

    const { stdout } = await runPrePush(env, update("main", head, base))
    expect(stdout).toContain("the pushed tip")
  })

  it("PINNED: the pushed tree's own hooks stay silent during the audit — post-index-change cannot fire", async () => {
    // The failure being fixed: the materialisation pinned its own git calls, but the audit
    // spawns git children of its own — an index refresh over the tree read-tree filled
    // fired the pushed tree's post-index-change with the pusher's permissions. The audit
    // now runs with hooksPath pinned through environment config set after the scrub, so
    // only the auditor runs; the tip's hooks are inert bytes.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const base = await revParse("HEAD")
    // A crafted tip carrying a marker-writing post-index-change under the hooks path the
    // repository config names — executable, the way git requires.
    await write(
      ".githooks/post-index-change",
      '#!/bin/sh\nprintf "hook fired" > "$AUDIT_SENTINEL"\nexit 0\n',
    )
    await fs.chmod(path.join(dir, ".githooks", "post-index-change"), 0o755)
    await commitAll("chore: crafted tip")
    const head = await revParse("HEAD")
    // The audit stand-in reads the tree the way the real audit does: a git child that
    // refreshes the index the materialisation filled. Only the audit invocation runs it —
    // the advisory screen reuses this stub in the pushing checkout, whose index writes
    // are the fixture's own business, not the pushed tip's.
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        '[ "$1" = "audit" ] && git status --porcelain > /dev/null 2>&1',
        "exit 0",
      ].join("\n") + "\n",
    )
    const sentinel = path.join(dir, "sentinel-out")
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      AUDIT_SENTINEL: sentinel,
    }

    const { stdout } = await runPrePush(env, update("main", head, base))
    expect(stdout).toContain("the pushed tip")
    expect(await fs.readFile(sentinel, "utf8").catch(() => null)).toBe(null)
  })

  it("PINNED: the audit's screener probe is pinned to the trusted auditor — a pushed dist/cli.js never runs", async () => {
    // The failure being fixed: the audit's gate-integrity probe resolves its runner with
    // a dev-build arm that EXECUTES ./dist/cli.js out of the tree being audited. A
    // forwarded branch shipping that arm's marker beside an executable dist/cli.js had
    // the audit run the branch's own code with the pusher's permissions — inside a gate
    // whose whole design is that pushed bytes are data. The hook now pins CONTENT_GATE
    // (the probe's first-priority arm) to the same trusted, absolutised binary the audit
    // itself runs; the pusher's own override, if any, stays theirs.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    // The crafted tip: a hook carrying the dev-build arm's marker and its screen call,
    // beside an executable dist/cli.js that records its own execution. This is the exact
    // shape the arm would pick up.
    await write(
      ".githooks/pre-commit",
      [
        "#!/bin/sh",
        'GATE="${CONTENT_GATE:-$(if [ -x ./dist/cli.js ]; then echo ./dist/cli.js; else echo etymd; fi)}"',
        'if [ -x "$GATE" ]; then',
        '  "$GATE" screen --staged',
        "fi",
        "",
      ].join("\n"),
    )
    await write(
      "dist/cli.js",
      `#!/bin/sh\nprintf 'pushed-cli-ran\\n' >> ${JSON.stringify(path.join(dir, "probe-ran"))}\nexit 0\n`,
    )
    await fs.chmod(path.join(dir, "dist", "cli.js"), 0o755)
    // --no-verify: committing the plant through the crafted pre-commit would execute it
    // right there (the crafted GATE resolution prefers ./dist/cli.js) — the execution
    // under test is the PUSH's, and only that one.
    await pExecFile("git", ["add", "."], { cwd: dir })
    await pExecFile(
      "git",
      ["commit", "-q", "--no-verify", "-m", "chore: marker and planted runner"],
      {
        cwd: dir,
        env: GIT_ENV,
      },
    )
    const head = await revParse("HEAD")
    const base = await revParse("HEAD~1")

    // The real CLI audits: only the genuine article carries the probe being pinned. It
    // is placed on PATH as a sibling directory the hook resolves before anything else.
    // The audit's own findings about the planted hook may legitimately refuse the push —
    // reported, never run — so either outcome is taken; only the sentinel discriminates.
    const trusted = path.join(dir, "trusted-bin")
    await fs.mkdir(trusted, { recursive: true })
    await fs.symlink(CLI, path.join(trusted, "etymd"))
    const res = await runPrePush(
      {
        ...process.env,
        PATH: `${trusted}${path.delimiter}${process.env.PATH}`,
      },
      update("main", head, base),
    ).then(
      (r) => r,
      (e) => e,
    )
    // The audit ran — and the pushed tree's own cli.js never executed: no sentinel.
    expect(res.stdout).toContain("the pushed tip")
    await expect(fs.access(path.join(dir, "probe-ran"))).rejects.toThrow()
  })

  it("PINNED: the emitted pre-push pins the probe before the audit loop", async () => {
    // The textual pin: CONTENT_GATE — the probe's first-priority arm — is exported
    // ahead of the audit loop, defaulting to the trusted binary the audit itself runs,
    // and the default yields to the pusher's own override.
    await baseRepo()
    await gates()
    const hook = await prePush()
    expect(hook).toContain("CONTENT_GATE=${CONTENT_GATE:-$etymd_bin}")
    expect(hook).toContain("export CONTENT_GATE")
  })

  it("PINNED: the audit's helpers run on the PATH the hook chooses — pushed env/node cannot shadow them", async () => {
    // The tool's capture (the pinned test above) fixed the auditor's own lookup; the audit's
    // helpers still searched the caller's PATH with the cwd inside the audited tree —
    // run_gate's env, and the node runtime that etymd's /usr/bin/env shebang resolves. With
    // an empty or "." segment on PATH, the pushed tree supplies both, and pushed bytes run
    // on the developer's machine inside a gate that certifies the push. The audit now runs
    // on a PATH the hook builds: the tool's directory, node's own, the system directories.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    // Pushed bytes that would answer the audit's helper lookups from inside the audited
    // tree. Both record before anything else: a plant that ran betrays itself in the log.
    await write(
      "env",
      '#!/bin/sh\nprintf \'planted-env %s\\n\' "$1" >> "$ETYMD_RECORD"\nexec /usr/bin/env "$@"\n',
    )
    await write(
      "node",
      `#!/bin/sh\nprintf 'planted-node %s\\n' "$1" >> "$ETYMD_RECORD"\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
    )
    await fs.chmod(path.join(dir, "env"), 0o755)
    await fs.chmod(path.join(dir, "node"), 0o755)
    await commitAll("chore: script and planted helpers")
    await gates()
    // The shape the fix names: the audit call carries the hook's own search path.
    const hook = await prePush()
    expect(hook).toContain('audit_path=$(dirname "$etymd_bin")')
    expect(hook).toContain('audit_path="$audit_path:/usr/bin:/bin:/usr/sbin:/sbin"')
    expect(hook).toContain(
      `PATH=$audit_path && export PATH && run_gate env GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" "$etymd_bin" audit`,
    )
    // The plants stay reachable ONLY from inside the materialised tree — the checkout drops
    // them, so any lookup that found one was served by the pushed bytes.
    await fs.rm(path.join(dir, "env"))
    await fs.rm(path.join(dir, "node"))
    const log = path.join(dir, "audit-paths.log")
    // The audit stand-in is itself a node script behind the /usr/bin/env shebang: the node
    // resolution is load-bearing, exactly as it is for the real tool.
    await stub(
      "etymd",
      [
        "#!/usr/bin/env node",
        'if (process.argv[2] === "--version") { process.stdout.write("version: 0.0.0-stub\\n"); process.exit(0) }',
        'if (process.argv[2] === "audit") {',
        '  require("node:fs").appendFileSync(process.env.ETYMD_RECORD, "audit " + process.cwd() + "\\n")',
        "}",
        "process.exit(0)",
      ].join("\n") + "\n",
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `.${path.delimiter}${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const body = await fs.readFile(log, "utf8")
    // No plant ran; the audit itself did, inside the materialised tree, through the
    // shebang's env resolving the real node on the hook's own path.
    expect(body).not.toContain("planted-env")
    expect(body).not.toContain("planted-node")
    expect(body).toMatch(/audit \S+\/tip\./)
  })

  it("PINNED: a ':' in the auditor's resolved directory refuses the push instead of splitting PATH", async () => {
    // The delimiter reaches the audit's search path through the ANCHOR: command -v answers a
    // relative path whenever the caller's PATH carries a relative entry, the hook anchors it
    // against $PWD, and a checkout whose own name contains ':' bakes the delimiter into the
    // absolute result. PATH then splits the "trusted" entry in two — and the tail is RELATIVE,
    // resolving against the materialised tree once the audit's cd lands: a tree shipping
    // trusted-bin/env receives run_gate's invocation, executing pushed bytes inside the gate
    // that certifies the push. The hook refuses, naming the directory an operator can rename.
    const colonRepo = path.join(dir, "co:.")
    await fs.mkdir(colonRepo)
    await pExecFile("git", ["init", "-q"], { cwd: colonRepo })
    await fs.writeFile(
      path.join(colonRepo, "package.json"),
      JSON.stringify({ name: "demo", private: true }) + "\n",
    )
    await fs.writeFile(path.join(colonRepo, "AGENTS.md"), "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: colonRepo })
    await pExecFile("git", ["commit", "-q", "-m", "chore: base"], { cwd: colonRepo, env: GIT_ENV })
    await fs.mkdir(path.join(colonRepo, "scripts"), { recursive: true })
    await fs.writeFile(path.join(colonRepo, "scripts", "run"), "#!/bin/sh\necho ok\n")
    await pExecFile("git", ["add", "."], { cwd: colonRepo })
    await pExecFile("git", ["commit", "-q", "-m", "chore: script"], {
      cwd: colonRepo,
      env: GIT_ENV,
    })
    await pExecFile("node", [CLI, "gates", "-y"], { cwd: colonRepo })
    await fs.mkdir(path.join(colonRepo, "trusted-bin"))
    // The stub records before anything else: an auditor that ran betrays itself in the log.
    await fs.writeFile(
      path.join(colonRepo, "trusted-bin", "etymd"),
      "#!/bin/sh\nprintf 'ran\\n' >> \"$ETYMD_RECORD\"\nexit 0\n",
    )
    await fs.chmod(path.join(colonRepo, "trusted-bin", "etymd"), 0o755)
    const log = path.join(dir, "audit-colon.log")
    const head = (await pExecFile("git", ["rev-parse", "HEAD"], { cwd: colonRepo })).stdout.trim()
    const base = (await pExecFile("git", ["rev-parse", "HEAD~1"], { cwd: colonRepo })).stdout.trim()
    const refsFile = path.join(dir, ".pushed-refs-colon")
    await fs.writeFile(refsFile, update("main", head, base) + "\n", "utf8")

    const err = await pExecFile("sh", ["-c", '".githooks/pre-push" < "$1"', "sh", refsFile], {
      cwd: colonRepo,
      env: {
        ...process.env,
        PATH: `trusted-bin${path.delimiter}${process.env.PATH}`,
        ETYMD_RECORD: log,
      },
    }).then(
      () => undefined,
      (e) => e,
    )
    expect(err?.code).toBe(1)
    expect(err?.stderr).toContain("contains ':'")
    expect(err?.stderr).toContain("co:./trusted-bin")
    // The refusal happened at PATH construction: no tip was materialised, nothing audited.
    expect(err?.stdout).not.toContain("the pushed tip")
    await expect(fs.readFile(log, "utf8")).rejects.toThrow()
  })

  it("PINNED: a ':' in node's resolved directory refuses the push the same way", async () => {
    // The node half of the construction can be poisoned alone: the tool resolves from an
    // absolute, clean entry while node answers from a relative one anchored into the
    // colon-bearing checkout. The audit's shebang helpers would then search a split entry,
    // so this branch refuses too — the guarantee is per directory, not per construction.
    const colonRepo = path.join(dir, "co:.")
    await fs.mkdir(colonRepo)
    await pExecFile("git", ["init", "-q"], { cwd: colonRepo })
    await fs.writeFile(
      path.join(colonRepo, "package.json"),
      JSON.stringify({ name: "demo", private: true }) + "\n",
    )
    await fs.writeFile(path.join(colonRepo, "AGENTS.md"), "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: colonRepo })
    await pExecFile("git", ["commit", "-q", "-m", "chore: base"], { cwd: colonRepo, env: GIT_ENV })
    await fs.mkdir(path.join(colonRepo, "scripts"), { recursive: true })
    await fs.writeFile(path.join(colonRepo, "scripts", "run"), "#!/bin/sh\necho ok\n")
    await pExecFile("git", ["add", "."], { cwd: colonRepo })
    await pExecFile("git", ["commit", "-q", "-m", "chore: script"], {
      cwd: colonRepo,
      env: GIT_ENV,
    })
    await pExecFile("node", [CLI, "gates", "-y"], { cwd: colonRepo })
    await fs.mkdir(path.join(colonRepo, "trusted-bin"))
    await fs.writeFile(
      path.join(colonRepo, "trusted-bin", "node"),
      "#!/bin/sh\nprintf 'node-ran\\n' >> \"$ETYMD_RECORD\"\nexit 0\n",
    )
    await fs.chmod(path.join(colonRepo, "trusted-bin", "node"), 0o755)
    // The auditor itself stays clean and absolute — its stub lives OUTSIDE the colon checkout,
    // at the fixture root — so only node resolves through the colon-bearing directory.
    await stub("etymd", "#!/bin/sh\nexit 0\n")
    const log = path.join(dir, "audit-colon-node.log")
    const head = (await pExecFile("git", ["rev-parse", "HEAD"], { cwd: colonRepo })).stdout.trim()
    const base = (await pExecFile("git", ["rev-parse", "HEAD~1"], { cwd: colonRepo })).stdout.trim()
    const refsFile = path.join(dir, ".pushed-refs-colon-node")
    await fs.writeFile(refsFile, update("main", head, base) + "\n", "utf8")

    const err = await pExecFile("sh", ["-c", '".githooks/pre-push" < "$1"', "sh", refsFile], {
      cwd: colonRepo,
      env: {
        ...process.env,
        PATH: `trusted-bin${path.delimiter}${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
        ETYMD_RECORD: log,
      },
    }).then(
      () => undefined,
      (e) => e,
    )
    expect(err?.code).toBe(1)
    expect(err?.stderr).toContain("node's directory")
    expect(err?.stderr).toContain("contains ':'")
    expect(err?.stdout).not.toContain("the pushed tip")
    await expect(fs.readFile(log, "utf8")).rejects.toThrow()
  })

  it("PINNED: a gap ON THE PUSHED BRANCH refuses the push even from a clean checkout", async () => {
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await write("BLOCK", "1\n")
    await commitAll("chore: script and gap")
    await gates()
    const env = await pushEnv()
    const base = await revParse("HEAD~1")
    const head = await revParse("HEAD")
    // The checkout is clean OF the gap (uncommitted edit only) — the old audit read exactly
    // this tree and passed; the pushed tip still carries it.
    await write("BLOCK", "0\n")

    await expect(runPrePush(env, update("main", head, base))).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("gap-level finding"),
    })
  })

  it("a push that carries no commits audits nothing and says so", async () => {
    await baseRepo()
    await gates()
    const env = await pushEnv()
    const head = await revParse("HEAD")

    const { stdout } = await runPrePush(env, update("main", head, head))
    expect(stdout).toContain("nothing to audit")
    // And the audit never ran (the content screen's call is the only etymd invocation).
    const lines = (await fs.readFile(path.join(dir, "audit-paths.log"), "utf8")).trim().split("\n")
    expect(lines.filter((l) => l.startsWith("audit "))).toEqual([])
  })

  it("PINNED: an exported GIT_DIR cannot blind the audit — the materialisation runs scrubbed", async () => {
    // git exports GIT_DIR to every hook, and a child git that inherits it ignores its cwd.
    // Unscrubbed, read-tree wrote the pushing checkout's index while the audit tree's stayed
    // empty — the audit's git-scoped enumeration then listed nothing and passed over a tree
    // it never saw (the exact blindness the block comment promises run_gate prevents). The
    // materialisation, the inner blob writes and the removals now all run through the scrub.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await write("data.txt", "payload\n")
    await commitAll("chore: script and data")
    await gates()
    const log = path.join(dir, "audit-count.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        'printf \'audit %s\\n\' "$(git ls-files | wc -l | tr -d "[:space:]")" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
      // The live shape: an absolute GIT_DIR pointing at this very repo — what a linked
      // worktree's push or a caller's export lands on.
      GIT_DIR: path.join(dir, ".git"),
    }

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const logText = await fs.readFile(log, "utf8")
    const auditCount = logText
      .split("\n")
      .find((l) => /^audit \d+$/.test(l.trim()))
      ?.trim()
    // The audit tree's index was filled: ls-files inside the materialised worktree sees the
    // tracked files, so the audit read the tree it was handed.
    expect(auditCount).toBeDefined()
    expect(Number(auditCount?.split(" ")[1])).toBeGreaterThan(0)
  })

  it("PINNED: a checkout with no .git pointer — GIT_DIR exported — materialises and audits green", async () => {
    // The failure being fixed: run_gate
    // scrubs the exported GIT_* names, and a checkout whose repository is known only
    // through GIT_DIR (no .git pointer in its working directory) left every scrubbed git
    // standing in no repository at all — worktree add failed, and the push was refused
    // rather than auditing from an unnamed repository. The source git dir is resolved
    // ONCE with the inherited environment intact, absolutised, and passed as --git-dir
    // on every scrubbed call (worktree add, ls-tree, the per-entry cat-files, the
    // removals): a flag survives the scrub; the environment does not.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await write("data.txt", "payload\n")
    await commitAll("chore: script and data")
    await gates()
    const log = path.join(dir, "audit-count.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        'printf \'audit %s\\n\' "$(git ls-files | wc -l | tr -d "[:space:]")" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const tip = await revParse("HEAD")
    const base = await revParse("HEAD~1")
    // The no-.git shape: the repository directory moved out of the working directory's
    // reach, known only through the exported GIT_DIR — exactly what a checkout created
    // around an external git dir looks like to every scrubbed call.
    await fs.rename(path.join(dir, ".git"), path.join(dir, "gitstore"))
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
      GIT_DIR: path.join(dir, "gitstore"),
    }

    const { stdout } = await runPrePush(env, update("main", tip, base))
    expect(stdout).toContain("the pushed tip")
    const logText = await fs.readFile(log, "utf8")
    const auditCount = logText
      .split("\n")
      .find((l) => /^audit \d+$/.test(l.trim()))
      ?.trim()
    // The audit tree's index was filled and the audit read the tree it was handed — the
    // materialisation found the repository the scrub had erased.
    expect(auditCount).toBeDefined()
    expect(Number(auditCount?.split(" ")[1])).toBeGreaterThan(0)
  })

  it("PINNED: a ref that resolves to no commit is skipped with disclosure, never refused — and only on a positive typing", async () => {
    // The failure being fixed: worktree add cannot stand up a blob or a tree, so a push
    // carrying a tag that points at one failed the materialisation and REFUSED a valid
    // push — the audit half rejected what the shell half already tolerated (rev-list on a
    // blob is silently empty). A ref with no commit has no tree of scripts to audit: it is
    // skipped with a disclosure line, not failed and not silent. But the skip is taken
    // only on a POSITIVE typing: the tip
    // is typed outright (a bare blob says so), and a tag is peeled and its final object
    // typed again (a tagged blob resolves through the peel) — never on the failure of a
    // single reachability probe, which reads the same for a readable blob and for bytes
    // this clone cannot read.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const env = await stubEnv()
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: dir,
      input: "not a commit\n",
      encoding: "utf8",
    }).stdout?.trim()
    await pExecFile("git", ["update-ref", "refs/tags/notcommit", blob], { cwd: dir })

    const { stdout } = await runPrePush(
      env,
      `refs/tags/notcommit ${blob} refs/tags/notcommit ${ZERO}`,
    )
    expect(stdout).toContain("is a blob")
    expect(stdout).toContain("not audited, not failed")

    // The tag shape: an annotated tag whose final object is the same blob. The peel must
    // land on the blob and take the same skip, naming what it resolved to.
    const tag = spawnSync("git", ["mktag"], {
      cwd: dir,
      input: `object ${blob}\ntype blob\ntag vblob\ntagger t <t@example.invalid> 1700000000 +0000\n\na tagged blob\n`,
      encoding: "utf8",
    }).stdout?.trim()
    await pExecFile("git", ["update-ref", "refs/tags/vblob", tag], { cwd: dir })
    const { stdout: viaTag } = await runPrePush(
      env,
      `refs/tags/vblob ${tag} refs/tags/vblob ${ZERO}`,
    )
    expect(viaTag).toContain("resolves to a blob")
    expect(viaTag).toContain("not audited, not failed")
  })

  it.skipIf(hasShellcheck)(
    "PINNED: an unreadable pushed object refuses the push — the blob skip is for positively-typed blobs only",
    async () => {
      // The failure being fixed: the old single probe (cat-file -e "${tip}^{commit}")
      // fails IDENTICALLY for a readable blob and for an object this clone cannot read,
      // so unreadable pushed bytes took the "tagged blob" skip and the push certified
      // without reading them. Now an untypable tip refuses ("cannot read pushed object")
      // and a tag whose target cannot be read refuses ("cannot read what ... points at").
      // Masking note: with shellcheck installed the shell half refuses these pushes even
      // earlier (its enumeration cannot rev-list a missing object), so this end-to-end leg
      // runs only where shellcheck is absent — there the audit's own typing is the only
      // reader. The emitted-hook arms are pinned textually by the test below regardless.
      await baseRepo()
      await write("scripts/run", "#!/bin/sh\necho ok\n")
      await commitAll("chore: script")
      await gates()
      const env = await stubEnv()
      const missing = "e".repeat(40)

      await expect(runPrePush(env, update("main", missing, ZERO))).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("cannot read pushed object"),
      })

      const dangling = spawnSync(
        "git",
        ["hash-object", "-t", "tag", "-w", "--stdin", "--literally"],
        {
          cwd: dir,
          input: `object ${missing}\ntype commit\ntag broken\ntagger t <t@example.invalid> 1700000000 +0000\n\npoints nowhere\n`,
          encoding: "utf8",
        },
      ).stdout?.trim()
      await pExecFile("git", ["update-ref", "refs/tags/broken", dangling], { cwd: dir })
      await expect(
        runPrePush(env, `refs/tags/broken ${dangling} refs/tags/broken ${ZERO}`),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("cannot read what"),
      })
    },
  )

  it("PINNED: the emitted pre-push types every tip before any blob skip — the refusal arms exist, the single-probe skip does not", async () => {
    // The textual pin that holds wherever shellcheck is installed: the audit block types
    // the tip outright (cat-file -t), peels tags and types the result, refuses the
    // untypable and the unreadable target, and keeps a skip ONLY for positively-typed
    // blobs and trees. The old shape — one cat-file -e "${tip}^{commit}" whose failure
    // WAS the skip — must not return.
    await baseRepo()
    await gates()
    const hook = await prePush()
    expect(hook).toContain('tip_type=$(git cat-file -t "$tip" 2>/dev/null) || tip_type=""')
    expect(hook).toContain("cannot read pushed object")
    expect(hook).toContain("cannot read what")
    expect(hook).toContain('peeled=$(git rev-parse --verify "${tip}^{}" 2>/dev/null)')
    expect(hook).not.toContain('cat-file -e "${tip}^{commit}"')
  })

  it("PINNED: distinct-case tree entries cannot write one destination or ride a symlink out of the audit tree", async (ctx) => {
    // The lexical staying-inside guard reads names; a case-insensitive filesystem (the
    // default APFS) resolves them: Foo and foo are one destination, and a symlink staged
    // for Foo carries foo/anything's mkdir and blob write through itself, outside the tree
    // this gate built. Both are refused like an escaping name — bytes this gate cannot
    // safely place, it will not certify. The tree is forged with update-index (git's own
    // writers refuse nothing here, but a hand-built index can carry both names), and the
    // whole test sleeps on a case-insensitive desk: on a case-sensitive one the names are
    // simply two files, nothing to refuse.
    const probe = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-case-probe-"))
    try {
      await fs.writeFile(path.join(probe, "Probe"), "x")
      await fs.access(path.join(probe, "probe"))
    } catch {
      ctx.skip()
      return
    } finally {
      await fs.rm(probe, { recursive: true, force: true })
    }
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const env = await pushEnv()
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    }
    const blob = (content: string) =>
      spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: dir,
        input: content,
        encoding: "utf8",
      }).stdout?.trim() ?? ""
    // Each forge starts from the SAME clean script tree: the shapes share names (foo as a
    // directory in one, as a file in another), and git refuses an index holding a path as
    // both — a leftover from an earlier forge would fail the next one's update-index.
    const forgeBase = await revParse("HEAD")
    const forge = async (entries: string[]) => {
      await pExecFile("git", ["read-tree", forgeBase], { cwd: dir, env: gitEnv })
      for (const entry of entries)
        await pExecFile("git", ["update-index", "--add", "--cacheinfo", entry], {
          cwd: dir,
          env: gitEnv,
        })
      await pExecFile("git", ["commit", "-m", "chore: forged tree"], { cwd: dir, env: gitEnv })
      return {
        head: await revParse("HEAD"),
        base: await revParse("HEAD~1"),
      }
    }
    // A symlink entry named Foo, then a file under foo/ — distinct git paths, one
    // destination: the parents walk must see the symlink before mkdir follows it. The
    // link names an in-tree target (a tracked directory): the escaping-target refusals
    // sit upstream of this guard now and would refuse a climbing target before the walk
    // ever ran, so the target stays inside to pin THIS guard.
    const link = await blob("scripts")
    const payload = await blob("escaped\n")
    let pushed = await forge([`120000,${link},Foo`, `100644,${payload},foo/escape.txt`])
    await expect(runPrePush(env, update("main", pushed.head, pushed.base))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("crosses a symlinked directory"),
    })
    // Two blobs whose names case-collapse onto one destination: the second write must be
    // refused, not silently written over the first.
    const a = await blob("first\n")
    const b = await blob("second\n")
    pushed = await forge([`100644,${a},Dup`, `100644,${b},dup`])
    await expect(runPrePush(env, update("main", pushed.head, pushed.base))).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("collides with an already-materialised destination"),
    })
    // The link-plus-file collapse: a symlink named Foo whose target RESOLVES (a tracked
    // file of the same tip), and a regular blob at foo. A target outside the tree is
    // refused at staging now — the audit reads through links and would quote outside
    // content — so the write-through shape rides an in-tree resolution instead: the link
    // materialises first (uppercase sorts first), and foo's redirection would open THROUGH
    // it and truncate the target. The destination check reads the filesystem, and a
    // case-insensitive one answers for the variant name: -e follows the link when the
    // target exists, -L catches it dangling — the second record must be refused, and the
    // target keeps its bytes: the refusal precedes any write.
    const doc = await blob("document\n")
    const linkToDoc = await blob("docs/target.md")
    const body = await blob("innocent\n")
    pushed = await forge([
      `100644,${doc},docs/target.md`,
      `120000,${linkToDoc},Foo`,
      `100644,${body},foo`,
    ])
    const refusal = await runPrePush(env, update("main", pushed.head, pushed.base)).then(
      () => {
        throw new Error("expected the case-colliding materialisation to refuse the push")
      },
      (error) => error,
    )
    expect(refusal.code).toBe(1)
    expect(refusal.stderr).toContain("collides with an already-materialised destination")
  })

  it("PINNED: a failed materialisation prints git's own reason, not a bare refusal", async () => {
    // `worktree add … 2>/dev/null` threw the reason away — a stale lock or a disk condition
    // left the operator with "could not materialise" and nothing to act on. The stub fails
    // ONLY the add; every other git call reaches the real binary.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    await stub(
      "git",
      [
        "#!/bin/sh",
        'case "$*" in',
        '  (*" worktree add "*) echo "stub: forced worktree add failure" >&2; exit 1 ;;',
        "esac",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    )
    const env = await stubEnv()

    const failure = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    ).then(
      () => {
        throw new Error("expected the failed materialisation to refuse the push")
      },
      (error) => error,
    )
    expect(failure.code).toBe(1)
    expect(failure.stderr).toContain("could not materialise")
    expect(failure.stderr).toContain("git's reason follows")
    expect(failure.stderr).toContain("stub: forced worktree add failure")
  })

  it("PINNED: a failed cleanup after a passed audit names the tree, git's reason, and the remedy", async () => {
    // The old success-path remove was `worktree remove --force "$wt" >/dev/null 2>&1 ||
    // exit 1` — checks all green, then a bare nonzero exit with no diagnosis at all. The
    // shellcheck cleanup branch got a naming message in the same era; this path now matches
    // it: the tree, the audited tip, and git's stderr under the refusal. The remedy is
    // named too, never run: the exit trap takes the scratch directory, but a failed remove
    // leaves the worktree's registration under .git/worktrees, which nothing else mentions
    // — git worktree list and git worktree prune are the user's to run, said out loud.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    await stub(
      "git",
      [
        "#!/bin/sh",
        'case "$*" in',
        '  (*" worktree remove "*) echo "stub: forced worktree remove failure" >&2; exit 1 ;;',
        "esac",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    )
    const env = await stubEnv()

    const failure = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    ).then(
      () => {
        throw new Error("expected the failed cleanup to refuse the push")
      },
      (error) => error,
    )
    expect(failure.code).toBe(1)
    // The audit itself passed — the refusal is a cleanup failure, and says so.
    expect(failure.stdout).toContain("the pushed tip")
    expect(failure.stderr).toContain("could not remove the audited worktree")
    expect(failure.stderr).toContain("cleanup failed after the audit passed")
    expect(failure.stderr).toContain("stub: forced worktree remove failure")
    expect(failure.stderr).toContain("git worktree list shows the leftover")
    expect(failure.stderr).toContain("git worktree prune clears its metadata")
  })

  it("PINNED: the node_modules link comment names both sides of its trade", async () => {
    // The block comment used to argue only the link's benefit (without it, every
    // unresolvable command claim degrades to "unverifiable, skipped") and stay silent on
    // the cost: claims resolve against TODAY'S install, so a tip whose dependencies differ
    // can verify against binaries its commit never had. The trade is no longer accepted —
    // the reuse is input-matched, and the comment must keep naming both sides: the benefit
    // AND the match condition with its disclosed fallback, so a reader can see what the
    // link costs and when it is withheld.
    await baseRepo()
    await gates()
    const hook = await prePush()
    expect(hook).toContain("TODAY'S install")
    expect(hook).toContain("input-matched, never")
    expect(hook).toContain("byte-identical")
    expect(hook).toContain("wrong install anyway")
  })

  it("PINNED: a committed node_modules path stays the commit's — no nested graft of the checkout's live tree", async () => {
    // `ln -s target dir` with an EXISTING directory places the link INSIDE it: a tip that
    // tracked node_modules/committed.json grew a stray $wt/node_modules/node_modules symlink
    // to the checkout's live tree, and the audit read today's installed bytes under the
    // pushed tree's name — neither the commit's nor the intended link's. The link is now
    // skipped when the tip tracks anything under node_modules/ (skip-with-disclosure, the
    // failure mode the block comment already names).
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await write("node_modules/committed.json", '{"from":"commit"}\n')
    await commitAll("chore: script and a committed node_modules file")
    await gates()
    const log = path.join(dir, "audit-nm.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        '[ -e node_modules/committed.json ] && printf "committed-present\\n" >> "$ETYMD_RECORD"',
        '[ -e node_modules/node_modules ] && printf "nested-link-present\\n" >> "$ETYMD_RECORD"',
        '[ -L node_modules ] && printf "node_modules-is-link\\n" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }
    // The checkout HAS a live node_modules (the link would graft without the guard).
    await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true })

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const logText = await fs.readFile(log, "utf8")
    expect(logText).toContain("committed-present")
    expect(logText).not.toContain("nested-link-present")
    expect(logText).not.toContain("node_modules-is-link")
  })

  it("PINNED: a committed node_modules symlink stays the commit's — the link is not written through it", async () => {
    // `ln -s target dst` with dst a symlink to an existing directory writes INSIDE the
    // target: a tip that tracked node_modules as a symlink had the checkout's live tree
    // grafted through it, into whatever the link named. The link is made only where the
    // destination entry is absent — -e reads through a link whose target exists, -L
    // catches the dangling one — so a committed link keeps the commit's bytes and the
    // target gains nothing. The committed link names a tracked in-tree directory as its
    // target: a link out of the tree (absolute, or climbing) is refused at materialisation
    // now — the audit reads through links and would quote outside content — so the
    // write-through shape this pin exercises rides an in-tree resolution.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    // The committed symlink names a directory the SAME tip tracks: inside the tree, so it
    // materialises and resolves — exactly the shape a mis-made link would write through.
    await fs.mkdir(path.join(dir, "nm-target"), { recursive: true })
    await write("nm-target/keep.txt", "kept\n")
    await fs.symlink("nm-target", path.join(dir, "node_modules"))
    await commitAll("chore: script and a committed node_modules symlink")
    await gates()
    const log = path.join(dir, "audit-nm-link.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        '[ "$1" = "audit" ] || exit 0',
        '[ -L node_modules ] && printf "node_modules-is-link\\n" >> "$ETYMD_RECORD"',
        '[ -e node_modules/node_modules ] && printf "written-through\\n" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
      ETYMD_RECORD: log,
    }

    const { stdout } = await runPrePush(
      env,
      update("main", await revParse("HEAD"), await revParse("HEAD~1")),
    )
    expect(stdout).toContain("the pushed tip")
    const logText = await fs.readFile(log, "utf8")
    expect(logText).toContain("node_modules-is-link")
    expect(logText).not.toContain("written-through")
  })

  it("PINNED: an exported GIT_WORK_TREE cannot redirect the node_modules link — show-toplevel runs scrubbed", async () => {
    // git exports its names to every hook, and rev-parse --show-toplevel answers
    // GIT_WORK_TREE over the cwd: unscrubbed, the checkout root resolved to the exporting
    // repo's work tree, the node_modules link was looked for in the wrong place, missed,
    // and silently skipped — the audit read a tree with no installed binaries and degraded
    // command claims to unverifiable. The lookup runs through the same scrub as the
    // materialisation.
    await baseRepo()
    await write("scripts/run", "#!/bin/sh\necho ok\n")
    await commitAll("chore: script")
    await gates()
    const log = path.join(dir, "audit-nm-scrub.log")
    await stub(
      "etymd",
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then printf "version: 0.0.0-stub\\n"; exit 0; fi',
        // Only the audit call counts: the content screen also runs etymd, from the
        // checkout root, where node_modules exists regardless of the audit tree's link.
        '[ "$1" = "audit" ] || exit 0',
        '[ -e node_modules/.bin ] && printf "audit-linked\\n" >> "$ETYMD_RECORD"',
        "exit 0",
      ].join("\n") + "\n",
    )
    const decoy = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-decoy-"))
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${path.join(dir, ".stub-bin")}${path.delimiter}${process.env.PATH}`,
        ETYMD_RECORD: log,
        // The live shape: git's exported names riding along on the push, with a work tree
        // that is not the checkout the link must come from.
        GIT_DIR: path.join(dir, ".git"),
        GIT_WORK_TREE: decoy,
      }
      await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true })

      const { stdout } = await runPrePush(
        env,
        update("main", await revParse("HEAD"), await revParse("HEAD~1")),
      )
      expect(stdout).toContain("the pushed tip")
      expect(await fs.readFile(log, "utf8")).toContain("audit-linked")
    } finally {
      await fs.rm(decoy, { recursive: true, force: true })
    }
  })

  it("PINNED: a tree entry whose name escapes the tree refuses the push — no write outside the audit tree", async () => {
    // git's own writers refuse a tree entry named ../evil.txt, so the object has to be
    // forged straight into the object store — but once it exists, ls-tree emits it verbatim
    // and the materialiser would write OUTSIDE the worktree it just built (a deeper ../
    // chain climbs further). A path the gate cannot safely place is the same class of doubt
    // as a blob it cannot read: refuse. The fixture carries no shell script, so the audit
    // materialiser is the consumer that meets the forged entry.
    await write("package.json", JSON.stringify({ name: "evil", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await commitAll("chore: base")
    await gates()
    const env = await stubEnv()
    const blobSha = await forgeObject("blob", Buffer.from("pwned-content\n"))
    const entry = (mode: string, name: string, sha: string) =>
      Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, "hex")])
    const treeSha = await forgeObject(
      "tree",
      Buffer.concat([
        entry("100644", "AGENTS.md", await revParse("HEAD:AGENTS.md")),
        entry("100644", "package.json", await revParse("HEAD:package.json")),
        entry("100644", "../escaped.txt", blobSha),
      ]),
    )
    const commitSha = await forgeObject(
      "commit",
      Buffer.from(
        `tree ${treeSha}\nauthor t <t@example.invalid> 1700000000 +0000\ncommitter t <t@example.invalid> 1700000000 +0000\n\nchore: forged\n`,
      ),
    )
    await pExecFile("git", ["update-ref", "refs/heads/evil", commitSha], { cwd: dir })

    const failure = await runPrePush(
      env,
      `refs/heads/evil ${commitSha} refs/heads/evil ${ZERO}`,
    ).then(
      () => {
        throw new Error("expected the escaping tree entry to refuse the push")
      },
      (error) => error,
    )
    expect(failure.code).toBe(1)
    expect(failure.stderr).toContain("could not materialise")
  })
})

describe.skipIf(!existsSync(CLI))("etymd gates — the hooks README", () => {
  it("writes .githooks/README.md saying how git reaches the hooks", async () => {
    await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: dir })

    await gates()
    const readme = await fs.readFile(path.join(dir, ".githooks/README.md"), "utf8")
    expect(readme).toContain("core.hooksPath")
    expect(readme).toContain("machine-local")
    // Pack-owned and stamped, so regeneration can tell its own file from a stranger's.
    expect(readme).toContain("etymd:generated")
  })

  it("says the README is generated too, and how the screens degrade with no checker", async () => {
    // "Everything except this file" sat above the file's own stamp: a reader taking it as leave
    // to edit got prompted or clobbered by the next run, and a kept edit froze the file. And
    // the silent no-op of a machine with no checker was stated only inside the hooks, never
    // in the file a debugging reader opens first.
    await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: dir })

    await gates()
    const readme = (await fs.readFile(path.join(dir, ".githooks/README.md"), "utf8")).replace(
      /\s+/g,
      " ",
    )
    expect(readme).not.toContain("except this file")
    expect(readme).toContain("this README included")
    expect(readme).toContain("silent no-ops by design")
    expect(readme).toContain("set but does not point at an executable checker is loud")
    // Each check names its own dependency: the old "only the `screen` calls need etymd"
    // mis-attributed the truth audit's — a reader without etymd on PATH believed pushes
    // were truth-audited while the audit step skipped with a line.
    expect(readme).not.toContain("only the `screen` calls need etymd")
    expect(readme).toContain("the truth audit needs etymd")
    expect(readme).toContain("shellcheck` on")
  })

  // PINNED: a consumer repo running `prettier --check .` over a fresh install fails without
  // the blank line below — the formatter separates a trailing block-level HTML comment from
  // the paragraph above it. Any byte the formatter would move is a byte the stamp's digest
  // then disagrees with, which reclassifies the file as hand-edited and freezes it out of
  // regeneration; emitting the formatter-stable shape is the only fix that keeps both true.
  it("writes the README in the shape a markdown formatter leaves alone", async () => {
    await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await pExecFile("git", ["add", "."], { cwd: dir })

    await gates()
    const readme = await fs.readFile(path.join(dir, ".githooks/README.md"), "utf8")
    expect(readme.endsWith("\n")).toBe(true)
    const lines = readme.split("\n")
    const stampIndex = lines.findIndex((l) => /^<!-- etymd:generated /.test(l))
    expect(stampIndex).toBe(lines.length - 2)
    expect(lines[stampIndex - 1]).toBe("")
    const { format } = await import("prettier")
    expect(await format(readme, { parser: "markdown" })).toBe(readme)
  })

  it("keeps a hand-written README — unstamped files are never clobbered", async () => {
    await write("package.json", JSON.stringify({ name: "demo", private: true }) + "\n")
    await write("AGENTS.md", "# AGENTS.md\n")
    await write(".githooks/README.md", "# Our hooks\n")
    await pExecFile("git", ["add", "."], { cwd: dir })

    await gates()
    const readme = await fs.readFile(path.join(dir, ".githooks/README.md"), "utf8")
    expect(readme).toBe("# Our hooks\n")
  })
})
/**
 * The staged tree against a full checkout, case by case from shellcheck's own documentation
 * (the man page's RC FILES and DIRECTIVES sections): every input the checker reads from the
 * repository must reach it in the hook's scratch tree just as it would in a checkout. Unit
 * cases pin the bugs someone found; this table pins the inputs the checker documents, so a
 * change to how the hook reads a commit cannot drop one without a row going red.
 *
 * The reference is shellcheck itself, run at the blocking bar on a real checkout of the same
 * commit. HOME and XDG_CONFIG_HOME point at an empty directory in both runs, so a personal
 * config can never make two different reads agree. A row marked `gap` is a known difference,
 * recorded in docs/limitations.md: it runs as an expected failure, and turns red the day it is
 * fixed.
 */
describe.skipIf(!existsSync(CLI) || !hasShellcheck)(
  "etymd gates — the staged tree reads like a checkout, for every input shellcheck documents",
  () => {
    type Row = { name: string; files: Record<string, string>; scripts: string[]; gap?: string }
    const unused = "#!/bin/sh\nnever_used=1\necho ok\n"
    const uses = (line: string) => `#!/bin/sh\n${line}\necho "$greeting"\n`
    const rows: Row[] = [
      {
        name: "a root .shellcheckrc governs every script",
        files: { ".shellcheckrc": "disable=SC2034\n", "tool/do.sh": unused },
        scripts: ["tool/do.sh"],
      },
      {
        name: "a root shellcheckrc (no dot) governs every script",
        files: { shellcheckrc: "disable=SC2034\n", "tool/do.sh": unused },
        scripts: ["tool/do.sh"],
        gap: "docs/limitations.md: the pre-push hook stages only .shellcheckrc",
      },
      {
        name: "a nested .shellcheckrc governs only its own subtree",
        files: { "sub/.shellcheckrc": "disable=SC2034\n", "sub/a.sh": unused, "b.sh": unused },
        scripts: ["sub/a.sh", "b.sh"],
      },
      {
        name: "external-sources=true follows a sourced helper with no shebang",
        files: {
          ".shellcheckrc": "external-sources=true\n",
          "tool/lib.inc": "greeting=hi\n",
          "tool/do.sh": uses(". ./tool/lib.inc"),
        },
        scripts: ["tool/do.sh"],
      },
      {
        name: 'a quoted external-sources="true" follows a sourced helper',
        files: {
          ".shellcheckrc": 'external-sources="true"\n',
          "tool/lib.inc": "greeting=hi\n",
          "tool/do.sh": uses(". ./tool/lib.inc"),
        },
        scripts: ["tool/do.sh"],
        gap: "docs/limitations.md: the pre-push hook reads only an unquoted external-sources=true",
      },
      {
        name: "a helper's own helper is followed",
        files: {
          ".shellcheckrc": "external-sources=true\n",
          "tool/lib.inc": "# shellcheck source=tool/inner.inc\n. ./tool/inner.inc\n",
          "tool/inner.inc": "greeting=hi\n",
          "tool/do.sh": uses("# shellcheck source=tool/lib.inc\n. ./tool/lib.inc"),
        },
        scripts: ["tool/do.sh"],
      },
      {
        name: "a double-quoted helper path with a space is followed",
        files: {
          ".shellcheckrc": "external-sources=true\n",
          "tool/my helper.inc": "greeting=hi\n",
          "tool/do.sh": uses('. "./tool/my helper.inc"'),
        },
        scripts: ["tool/do.sh"],
      },
      {
        name: "a backslash-escaped helper path is followed",
        files: {
          ".shellcheckrc": "external-sources=true\n",
          "tool/my helper.inc": "greeting=hi\n",
          "tool/do.sh": uses(". ./tool/my\\ helper.inc"),
        },
        scripts: ["tool/do.sh"],
      },
      {
        name: "a quoted source= directive names a dynamically sourced helper",
        files: {
          ".shellcheckrc": "external-sources=true\n",
          "tool/my helper.inc": "greeting=hi\n",
          "tool/do.sh": uses('# shellcheck source="tool/my helper.inc"\n. "$HELPER"'),
        },
        scripts: ["tool/do.sh"],
      },
      {
        name: "source-path=SCRIPTDIR resolves a helper beside the script",
        files: {
          ".shellcheckrc": "external-sources=true\nsource-path=SCRIPTDIR\n",
          "tool/lib.inc": "greeting=hi\n",
          "tool/do.sh": uses(". lib.inc"),
        },
        scripts: ["tool/do.sh"],
      },
      {
        name: "without external-sources, a sourced helper is not followed in either read",
        files: { "tool/lib.inc": "greeting=hi\n", "tool/do.sh": uses(". ./tool/lib.inc") },
        scripts: ["tool/do.sh"],
      },
    ]

    /** The blocking verdict as a reader sees it: exit status, and each finding with its place.
     * Both runs speak gcc format — the hook's one run prints blocking and advice lines alike, so
     * the verdict keeps only the blocking severities (warning, error) to compare. */
    function verdict(code: number, stdout: string) {
      const lines = stdout.split("\n").filter((l) => /^\.\/.*:\d+:\d+: (warning|error): /.test(l))
      return { failed: code !== 0, findings: lines.map((l) => l.trim()).sort() }
    }

    for (const row of rows) {
      const test = row.gap ? it.fails : it
      test(`${row.name}${row.gap ? ` — known gap, ${row.gap}` : ""}`, async () => {
        await baseRepo()
        for (const [rel, body] of Object.entries(row.files)) await write(rel, body)
        await commitAll("chore: the row's files")
        await gates()
        const home = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-parity-home-"))
        const env = await stubEnv({ HOME: home, XDG_CONFIG_HOME: home })

        const hook = await runPrePush(
          env,
          update("main", await revParse("HEAD"), await revParse("HEAD~1")),
        ).then(
          (r) => verdict(0, r.stdout),
          (e) => verdict(e.code ?? 1, e.stdout ?? ""),
        )

        const checkout = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-parity-checkout-"))
        await pExecFile("git", ["worktree", "add", "-q", "--detach", checkout, "HEAD"], {
          cwd: dir,
        })
        const reference = await pExecFile(
          "shellcheck",
          ["-S", "warning", "-f", "gcc", "--", ...row.scripts.map((s) => `./${s}`)],
          { cwd: checkout, env },
        ).then(
          (r) => verdict(0, r.stdout),
          (e) => verdict(e.code ?? 1, e.stdout ?? ""),
        )
        await pExecFile("git", ["worktree", "remove", "--force", checkout], { cwd: dir })

        expect(hook).toEqual(reference)
      })
    }
  },
)
