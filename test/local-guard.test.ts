import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import { afterEach, describe, expect, it } from "vitest"

const pExecFile = promisify(execFile)

// This repository's own repo-owned guard, read from the tracked file: the tests exercise what
// ships beside the generated hook, not a copy of it.
const GUARD = path.resolve(import.meta.dirname, "..", ".githooks", "pre-push.local")

const T0 = new Date("2026-01-01T00:00:00Z")
const before = new Date(T0.getTime() - 100_000)
const after = new Date(T0.getTime() + 100_000)

let dir = ""
let repo = ""
let calls = ""
let env: NodeJS.ProcessEnv = {}

/** A scratch repository holding the tracked guard, and a stub `npm` first on PATH that records
 * every call it receives and answers with the given exit status. */
async function fixture(buildExit = 0) {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-local-guard-"))
  repo = path.join(dir, "repo")
  const bin = path.join(dir, "bin")
  calls = path.join(dir, "npm-calls")
  await fs.mkdir(path.join(repo, ".githooks"), { recursive: true })
  await fs.mkdir(bin)
  await pExecFile("git", ["init", "-q", repo])
  const guard = path.join(repo, ".githooks", "pre-push.local")
  await fs.copyFile(GUARD, guard)
  await fs.chmod(guard, 0o755)
  await fs.writeFile(
    path.join(bin, "npm"),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "' + calls + '"\nexit ' + buildExit + "\n",
  )
  await fs.chmod(path.join(bin, "npm"), 0o755)
  // Scrubbed of git's exported names, as the generated hook hands them to this guard.
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
  env.PATH = bin + path.delimiter + (process.env.PATH ?? "")
}

async function write(rel: string, mtime: Date) {
  const file = path.join(repo, rel)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "placeholder\n")
  await fs.utimes(file, mtime, mtime)
}

/** Age a directory tree's own directory entries. The guard reads the sources as a whole: a
 * directory's time moves whenever an entry is added or removed under it, so a fixture claiming
 * "nothing changed" has to settle the directories too, not only the files. */
async function ageDirectories(rel: string, mtime: Date) {
  const full = path.join(repo, rel)
  await fs.utimes(full, mtime, mtime)
  for (const entry of await fs.readdir(full, { withFileTypes: true })) {
    if (entry.isDirectory()) await ageDirectories(path.join(rel, entry.name), mtime)
  }
}

const runGuard = () =>
  pExecFile(path.join(repo, ".githooks", "pre-push.local"), [], { cwd: repo, env })

const npmCalls = async () => (await fs.readFile(calls, "utf8")).split("\n").filter(Boolean)

afterEach(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true })
})

describe("the repo-owned pre-push guard builds dist/ before the suite", () => {
  it("builds when dist/cli.js is missing", async () => {
    await fixture()
    await write("src/index.ts", before)
    await runGuard()
    expect(await npmCalls()).toEqual(["run build"])
  })

  it("does not build when dist/cli.js is newer than every source", async () => {
    await fixture()
    await write("src/index.ts", before)
    await write("src/deep/nested/module.ts", before)
    await write("tsup.config.ts", before)
    await ageDirectories("src", before)
    await write("dist/cli.js", T0)
    await runGuard()
    expect(await fs.readFile(calls, "utf8").catch(() => "")).toBe("")
  })

  it("builds when a source is newer than dist/cli.js", async () => {
    await fixture()
    await write("src/index.ts", before)
    await write("src/deep/nested/module.ts", after)
    await write("tsup.config.ts", before)
    await write("dist/cli.js", T0)
    await runGuard()
    expect(await npmCalls()).toEqual(["run build"])
  })

  it("builds when the build config is newer than dist/cli.js", async () => {
    await fixture()
    await write("src/index.ts", before)
    await write("tsup.config.ts", after)
    await write("dist/cli.js", T0)
    await runGuard()
    expect(await npmCalls()).toEqual(["run build"])
  })

  it("a failed build refuses the push", async () => {
    await fixture(1)
    await write("src/index.ts", before)
    await expect(runGuard()).rejects.toThrow()
  })
})
