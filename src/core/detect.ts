import { execFile } from "node:child_process"
import { promises as fs, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import type {
  CiSystem,
  DetectedArtifact,
  DiscoveredCommands,
  HookFacts,
  PackageInfo,
  PackageManager,
  WorkspaceKind,
} from "./types.js"
import {
  git,
  isDirectory,
  matchesAnyGlob,
  normalizeRelPath,
  pathExists,
  readJson,
  readText,
} from "./util.js"

export interface PackageJson {
  name?: string
  version?: string
  private?: boolean
  packageManager?: string
  engines?: { node?: string; vscode?: string }
  workspaces?: string[] | { packages?: string[] }
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  husky?: { hooks?: Record<string, string> }
  "lint-staged"?: unknown
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".pnpm",
  "out",
])

// Dot-dirs that carry workflow meaning belong in the map an agent navigates by.
const MEANINGFUL_DOT_DIRS = new Set([
  ".github",
  ".gitlab",
  ".claude",
  ".cursor",
  ".githooks",
  ".husky",
  ".changeset",
  ".vscode",
  ".storybook",
])

export async function detectPackageManager(
  root: string,
  pkg: PackageJson | null,
): Promise<PackageManager> {
  if (pkg?.packageManager) {
    const name = pkg.packageManager.split("@")[0]
    if (name === "pnpm" || name === "yarn" || name === "npm" || name === "bun") return name
  }
  const lock: [string, PackageManager][] = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
    ["bun.lockb", "bun"],
  ]
  for (const [file, pm] of lock) {
    if (await pathExists(path.join(root, file))) return pm
  }
  return "unknown"
}

export async function detectWorkspace(
  root: string,
  pkg: PackageJson | null,
): Promise<{ kind: WorkspaceKind; packageGlobs: string[] }> {
  if (await pathExists(path.join(root, "nx.json"))) return { kind: "nx", packageGlobs: [] }
  if (await pathExists(path.join(root, "turbo.json"))) return { kind: "turbo", packageGlobs: [] }
  if (await pathExists(path.join(root, "lerna.json"))) return { kind: "lerna", packageGlobs: [] }

  const pnpmWs = await readText(path.join(root, "pnpm-workspace.yaml"))
  if (pnpmWs) {
    const globs = pnpmWs
      .split("\n")
      .map((l) => l.match(/^\s*-\s*["']?([^"'#]+)["']?/)?.[1]?.trim())
      .filter((g): g is string => Boolean(g))
    return { kind: "pnpm", packageGlobs: globs }
  }

  if (pkg?.workspaces) {
    const globs = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces.packages ?? [])
    return {
      kind: (pkg.packageManager?.startsWith("yarn") ? "yarn" : "npm") as WorkspaceKind,
      packageGlobs: globs,
    }
  }

  return { kind: "none", packageGlobs: [] }
}

/** Expand simple `dir/*` and `dir/**` globs into concrete package dirs (bounded, no glob lib). */
export async function listWorkspacePackages(root: string, globs: string[]): Promise<PackageInfo[]> {
  const found: PackageInfo[] = []
  const seen = new Set<string>()

  const addFromDir = async (dir: string) => {
    const pkgPath = path.join(dir, "package.json")
    if (seen.has(pkgPath)) return
    const pkg = await readJson<PackageJson>(pkgPath)
    if (!pkg?.name) return
    seen.add(pkgPath)
    found.push({
      name: pkg.name,
      dir: path.relative(root, dir) || ".",
      private: Boolean(pkg.private),
      version: pkg.version,
    })
  }

  for (const glob of globs) {
    const base = glob.replace(/\/\*\*?$/, "")
    const parent = path.join(root, base)
    if (!(await isDirectory(parent))) continue
    let entries: string[]
    try {
      entries = await fs.readdir(parent)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry) || entry.startsWith(".")) continue
      const child = path.join(parent, entry)
      if (await isDirectory(child)) await addFromDir(child)
    }
  }
  return found.sort((a, b) => a.dir.localeCompare(b.dir))
}

/**
 * Expand file globs into concrete repo-relative files. Walks only the literal prefix of each
 * glob (`design/**` walks `design/`, never the whole repo), so the cost stays proportional to
 * what was asked for and an explicitly named dot-dir stays reachable.
 */
export async function expandFileGlobs(root: string, globs: string[], cap = 500): Promise<string[]> {
  if (!globs.length) return []
  const out = new Set<string>()

  const walk = async (rel: string) => {
    if (out.size >= cap) return
    let entries: import("node:fs").Dirent[]
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.size >= cap) return
      if (IGNORED_DIRS.has(entry.name)) continue
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(child)
      else if (entry.isFile() && matchesAnyGlob(child, globs)) out.add(child)
    }
  }

  // One walk root per glob: everything before its first wildcard segment.
  const roots = new Set<string>()
  for (const glob of globs) {
    const segments = normalizeRelPath(glob).split("/")
    const literal: string[] = []
    for (const seg of segments) {
      if (/[*?]/.test(seg)) break
      literal.push(seg)
    }
    // A wildcard-free glob names a file (or a dir prefix); drop the last segment to get a dir.
    if (literal.length === segments.length) literal.pop()
    roots.add(literal.join("/"))
  }
  // Drop walk roots already covered by an ancestor root.
  const minimal = [...roots].filter(
    (r) => ![...roots].some((other) => other !== r && (other === "" || r.startsWith(other + "/"))),
  )
  for (const r of minimal) {
    if (r && !(await isDirectory(path.join(root, r)))) continue
    await walk(r)
  }

  return [...out].sort()
}

type CommandRole = Exclude<keyof DiscoveredCommands, "raw">

type Pattern = (key: string, value: string) => boolean

/** A meta-runner chains other scripts; prefer the narrow command it delegates to. */
const isMeta = (value: string) => /npm-run-all|run-s\b|run-p\b|concurrently|&&/.test(value)

// Per-role priority ladders, most specific first. Checked against ALL scripts per rung, so a
// bare meta `test` declared first cannot shadow the narrower `test:unit(:local)`.
const ROLE_LADDERS: { role: CommandRole; exclude?: RegExp; ladder: Pattern[] }[] = [
  {
    role: "formatCheck",
    ladder: [
      (k) => /^format:check$/.test(k),
      (k) => /^test:format(:local)?$/.test(k),
      (k) => /^(prettier:check|check:format|format:ci)$/.test(k),
      (_k, v) => /prettier(\s|.*\s)(-l\b|--check)/.test(v),
    ],
  },
  {
    role: "typecheck",
    exclude: /generate|codegen|build|emit|watch/,
    ladder: [
      (k) => /^(typecheck|type-check)$/.test(k),
      (k) => /^test:types(:local)?$/.test(k),
      (k) => /^(types|check:types|types:check)$/.test(k),
      (_k, v) => /tsc\b.*--noemit/i.test(v),
    ],
  },
  {
    role: "test",
    exclude: /watch|coverage|snapshot|e2e|integration|debug|notsilent|mdx/,
    ladder: [
      (k) => /^test:unit(:local|:ci)?$/.test(k),
      (k) => /^test:jest$/.test(k),
      (k, v) => /^test$/.test(k) && !isMeta(v),
      (k) => /^test$/.test(k),
    ],
  },
  {
    role: "lint",
    exclude: /fix|format|staged|watch|style/,
    ladder: [
      (k) => /^lint$/.test(k),
      (k) => /^test:lint(:local)?$/.test(k),
      (k) => /^lint:/.test(k),
      (_k, v) => /eslint\b/.test(v) && !/--fix/.test(v),
    ],
  },
  {
    role: "format",
    exclude: /check|:ci$/,
    ladder: [
      (k) => /^format$/.test(k),
      (k) => /^(format:write|format:prettier|format:fix|prettier)$/.test(k),
      (_k, v) => /prettier\b.*--write/.test(v),
    ],
  },
  {
    role: "build",
    exclude: /watch|storybook/,
    ladder: [(k) => /^build$/.test(k), (k) => /^build:/.test(k)],
  },
  {
    role: "dev",
    ladder: [(k) => /^dev$/.test(k), (k) => /^start$/.test(k), (k) => /^dev:/.test(k)],
  },
]

export function classifyCommands(scripts: Record<string, string> = {}): DiscoveredCommands {
  const out: DiscoveredCommands = { raw: scripts }
  const entries = Object.entries(scripts)
  for (const { role, exclude, ladder } of ROLE_LADDERS) {
    for (const pattern of ladder) {
      const hit = entries.find(([k, v]) => !exclude?.test(k) && pattern(k, v))
      if (hit) {
        out[role] = hit[0]
        break
      }
    }
  }
  return out
}

const FRAMEWORK_MARKERS: [string, string][] = [
  ["next", "Next.js"],
  ["@tanstack/react-start", "TanStack Start"],
  ["@tanstack/start", "TanStack Start"],
  ["@tanstack/react-router", "TanStack Router"],
  ["react", "React"],
  ["vue", "Vue"],
  ["svelte", "Svelte"],
  ["@angular/core", "Angular"],
  ["express", "Express"],
  ["fastify", "Fastify"],
  ["@nestjs/core", "NestJS"],
  ["@trpc/server", "tRPC"],
  ["vite", "Vite"],
  ["react-scripts", "CRA"],
  ["@apollo/client", "Apollo"],
  ["drizzle-orm", "Drizzle"],
  ["prisma", "Prisma"],
  ["@sanity/client", "Sanity"],
  ["nx", "Nx"],
]

export function detectFrameworks(pkg: PackageJson | null): string[] {
  if (!pkg) return []
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const out: string[] = []
  for (const [marker, label] of FRAMEWORK_MARKERS) {
    if (deps[marker] && !out.includes(label)) out.push(label)
  }
  return out
}

export async function detectCi(root: string): Promise<{ system: CiSystem; files: string[] }> {
  if (await pathExists(path.join(root, ".gitlab-ci.yml"))) {
    return { system: "gitlab", files: [".gitlab-ci.yml"] }
  }
  const workflows = path.join(root, ".github", "workflows")
  if (await isDirectory(workflows)) {
    try {
      const files = (await fs.readdir(workflows))
        .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
        .map((f) => path.join(".github/workflows", f))
      if (files.length) return { system: "github", files }
    } catch {
      /* ignore */
    }
  }
  return { system: "none", files: [] }
}

async function hasLintStagedConfig(root: string, pkg: PackageJson | null): Promise<boolean> {
  if (pkg && pkg["lint-staged"]) return true
  for (const f of [
    ".lintstagedrc",
    ".lintstagedrc.json",
    ".lintstagedrc.js",
    "lint-staged.config.js",
  ]) {
    if (await pathExists(path.join(root, f))) return true
  }
  return false
}

function outsideOf(base: string, target: string): boolean {
  const rel = path.relative(base, target)
  return path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)
}

/**
 * The ONE weld of a hooks directory onto the scan root: `resolve`, never `join` — a directory
 * recorded absolute (it sits outside the repo) must stay where git runs it, while `join` would
 * weld it onto the scan root and read a path that does not exist. Every reader of `hooks.dir`
 * goes through here; a hand-rolled join at a call site is how the outside-repo case regressed.
 */
export function hooksDirAbs(root: string, dir: string): string {
  return path.resolve(root, dir)
}

/**
 * `core.hooksPath` the way git reads it: a worktree-top-relative path, an absolute path and a `~`
 * path can all name one directory, and the directory is the fact. The TOP is git's reference
 * frame (a relative path resolves against it wherever git is invoked from, so a scan of a
 * subdirectory still reads the directory git actually runs); the RESULT is stated in the scan
 * root's frame, because that is the frame every reader of `hooks.dir` resolves against — `../…`
 * segments when the directory sits above the scan root, repo-structural and still not a machine
 * path. Absolute only for a directory outside the repo.
 */
export function normalizeHooksPath(root: string, raw: string, hooksTop: string = root): string {
  return hooksFrames(root, raw, hooksTop).recorded
}

/**
 * The recorded spelling plus git's own frame of the same directory, from one resolution. One
 * frame for every spelling: `rev-parse --show-toplevel` and a `--type=path` value come back
 * through the REAL path (symlinks resolved — macOS `/var` vs `/private/var`), while the scan
 * root may be spelled through the symlink, and `path.relative` across the two frames produces
 * garbage. Realpaths where they exist; a target that does not exist classifies on spellings
 * (built from the top, so it already shares the top's).
 */
function hooksFrames(
  root: string,
  raw: string,
  hooksTop: string,
): { relTop: string; recorded: string } {
  // `git config --type=path` expands `~` itself; the plain-read fallback for older gits cannot,
  // so the expansion lives here and both reads resolve identically.
  const spelled = raw === "~" || raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(1)) : raw
  const abs = path.resolve(hooksTop, spelled)
  // The real frame whenever the target exists (its spelling may be unchanged yet the top's
  // may not be); a target that does not exist keeps the spellings as passed — a relative raw
  // was built from the top and shares its spelling, so the pair stays consistent.
  let topFrame = hooksTop
  let rootFrame = root
  let target = abs
  try {
    target = realpathSync(abs)
    topFrame = realpathSync(hooksTop)
    rootFrame = realpathSync(root)
  } catch {
    /* classify on the spellings as passed */
  }
  const relTop = normalizeRelPath(path.relative(topFrame, target))
  const insideTop = !outsideOf(topFrame, target)
  return {
    relTop,
    recorded: insideTop ? normalizeRelPath(path.relative(rootFrame, target)) || "." : abs,
  }
}

export async function detectHooks(
  root: string,
  hooksPath: string | undefined,
  pkg: PackageJson | null,
  /** The worktree top git resolves a relative `core.hooksPath` against — the scan root only
   *  when it IS the top. The frames coincide except in a subdirectory scan. */
  hooksTop: string = root,
): Promise<HookFacts> {
  const lintStaged = await hasLintStagedConfig(root, pkg)

  // A custom core.hooksPath wins: git actually runs those hooks, wherever they live.
  if (hooksPath) {
    const { relTop, recorded: dir } = hooksFrames(root, hooksPath, hooksTop)
    // husky v9's `prepare` wires core.hooksPath to `.husky/_` (its shim dir); the user's real
    // hooks live one level up in `.husky/` — that is husky, not a custom hook setup. The shim is
    // recognised in git's frame (the top), whatever frame `dir` is recorded in.
    if (relTop === ".husky/_") {
      const huskyDir = normalizeHooksPath(root, ".husky", hooksTop)
      const base = hooksDirAbs(root, huskyDir)
      return {
        source: "husky",
        dir: huskyDir,
        preCommit: await pathExists(path.join(base, "pre-commit")),
        prePush: await pathExists(path.join(base, "pre-push")),
        commitMsg: await pathExists(path.join(base, "commit-msg")),
        lintStaged,
      }
    }
    const base = hooksDirAbs(root, dir)
    return {
      source: relTop === ".githooks" ? "githooks" : "custom",
      dir,
      preCommit: await pathExists(path.join(base, "pre-commit")),
      prePush: await pathExists(path.join(base, "pre-push")),
      commitMsg: await pathExists(path.join(base, "commit-msg")),
      lintStaged,
    }
  }

  if (await isDirectory(path.join(root, ".githooks"))) {
    // Tracked hooks exist but core.hooksPath is unset — recorded so doctor can flag "not wired".
    const base = path.join(root, ".githooks")
    return {
      source: "githooks",
      dir: ".githooks",
      preCommit: await pathExists(path.join(base, "pre-commit")),
      prePush: await pathExists(path.join(base, "pre-push")),
      commitMsg: await pathExists(path.join(base, "commit-msg")),
      lintStaged,
    }
  }

  if (await isDirectory(path.join(root, ".husky"))) {
    const base = path.join(root, ".husky")
    return {
      source: "husky",
      dir: ".husky",
      preCommit: await pathExists(path.join(base, "pre-commit")),
      prePush: await pathExists(path.join(base, "pre-push")),
      commitMsg: await pathExists(path.join(base, "commit-msg")),
      lintStaged,
    }
  }

  // husky v3/v4: config-defined hooks, no .husky/ dir (package.json `husky` key or husky.config.js).
  const legacyHooks = pkg?.husky?.hooks
  const configText = legacyHooks ? null : await readText(path.join(root, "husky.config.js"))
  if (legacyHooks || configText) {
    const hookNamed = (name: string) =>
      legacyHooks ? Boolean(legacyHooks[name]) : Boolean(configText && configText.includes(name))
    return {
      source: "husky-legacy",
      preCommit: hookNamed("pre-commit"),
      prePush: hookNamed("pre-push"),
      commitMsg: hookNamed("commit-msg"),
      lintStaged,
    }
  }

  return { source: "none", preCommit: false, prePush: false, commitMsg: false, lintStaged }
}

const ARTIFACT_SPECS: Omit<DetectedArtifact, "exists">[] = [
  { id: "agents", label: "AGENTS.md (operating contract)", path: "AGENTS.md", kind: "contract" },
  {
    id: "project-context",
    label: "PROJECT_CONTEXT.md (ground-truth state)",
    path: "PROJECT_CONTEXT.md",
    kind: "state",
  },
  {
    id: "decisions",
    label: "DECISIONS.md (decision record)",
    path: "DECISIONS.md",
    kind: "decisions",
  },
  {
    id: "decisions-doc",
    label: "docs/decisions.md (decision record)",
    path: "docs/decisions.md",
    kind: "decisions",
  },
  { id: "adr-dir", label: "ADR directory (docs/adr)", path: "docs/adr", kind: "decisions" },
  {
    id: "decisions-dir",
    label: "ADR directory (docs/decisions)",
    path: "docs/decisions",
    kind: "decisions",
  },
  { id: "claude", label: "CLAUDE.md (Claude Code pointer)", path: "CLAUDE.md", kind: "adapter" },
  {
    id: "copilot",
    label: "Copilot instructions",
    path: ".github/copilot-instructions.md",
    kind: "adapter",
  },
  {
    id: "cursorrules",
    label: ".cursorrules (legacy Cursor)",
    path: ".cursorrules",
    kind: "adapter",
  },
  { id: "cursor-rules", label: ".cursor/rules", path: ".cursor/rules", kind: "adapter" },
  { id: "gemini", label: "GEMINI.md", path: "GEMINI.md", kind: "adapter" },
  { id: "cline", label: ".clinerules", path: ".clinerules", kind: "adapter" },
  { id: "windsurf", label: ".windsurfrules", path: ".windsurfrules", kind: "adapter" },
  { id: "skills", label: "Agent skills (.claude/skills)", path: ".claude/skills", kind: "skill" },
  {
    id: "failure-modes-skill",
    label: "Failure-modes register (skill)",
    path: ".claude/skills/failure-modes",
    kind: "skill",
  },
  {
    id: "failure-modes-doc",
    label: "Failure-modes register (doc)",
    path: "docs/failure-modes.md",
    kind: "other",
  },
  {
    id: "sessions",
    label: "Session archive (docs/sessions)",
    path: "docs/sessions",
    kind: "sessions",
  },
  { id: "githooks", label: "Tracked git hooks (.githooks)", path: ".githooks", kind: "gate" },
  {
    id: "inventory",
    label: "Reuse inventory (docs/INVENTORY.md)",
    path: "docs/INVENTORY.md",
    kind: "map",
  },
]

/** Read enough of a file to see a shebang, without pulling a large file into memory. */
async function firstLine(file: string): Promise<string> {
  let handle
  try {
    handle = await fs.open(file, "r")
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(128), 0, 128, 0)
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0] ?? ""
  } catch {
    return ""
  } finally {
    await handle?.close()
  }
}

/** `sh`, `bash`, `dash`, `zsh` and the ksh family — via a direct path, through `env`, or
 * through an applet runner. Not `python`, not `node`. The name is read by the same token walk
 * the generated gate's classifier runs (templates.ts): the first word after `#!` with its
 * directory stripped, or — where that word is `env` — the first plain word past env's own
 * flags and NAME=value settings, or — where it is `busybox` — the applet it runs. Whatever
 * that gate stages for checking counts here, or a repo whose scripts are all `busybox sh`
 * or `env -S /bin/bash` counts zero and the installer silently omits the very step that
 * would have checked them. That includes the classifier's versioned and suffixed names
 * (bash5, zsh-5.9, ksh93) — and the walk strips the interpreter word's directory before
 * testing, so a multi-segment path merely CONTAINING a shell name (`…/bash5/wrapper`, whose
 * interpreter is `wrapper`) still does not count. */
const SHELL_NAME =
  /^(?:(?:ba|da|z)?sh|ksh|(?:mk|pdk|ok|lk)sh)(?:[0-9][^\s/]*|-[0-9][^\s/]*)?$/

/** The interpreter name a shebang line runs, as the generated classifier reads it: `#!`,
 * then words split on space runs (tabs and a trailing carriage return are spaces, and
 * leading whitespace is skipped — `#! <words>` and a CRLF first line both classify), the
 * first word's directory stripped; `env` hands the read to the first plain word past its
 * own options and NAME=value settings (`-u/--unset/-C/--chdir/-P` each take one argument,
 * every other flag stands alone — the classifier does not model `-S`'s string-splitting, it
 * reads the word the kernel or env hands it, which is the interpreter's path); `busybox`
 * runs an applet named by the next word. A line without `#!` reads nothing. */
export function shebangInterpreter(line: string): string {
  if (!line.startsWith("#!")) return ""
  const words = line
    .slice(2)
    .replace(/[\t\r]/g, " ")
    .replace(/^ +/, "")
    .split(/ +/)
    .filter(Boolean)
  let i = 0
  let name = words[0]?.replace(/.*\//, "") ?? ""
  if (name === "env") {
    const withArg = new Set(["-u", "--unset", "-C", "--chdir", "-P"])
    i = 1
    while (i < words.length) {
      const word = words[i] ?? ""
      if (withArg.has(word)) {
        i += 2
        continue
      }
      if (word.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        i++
        continue
      }
      break
    }
    name = words[i]?.replace(/.*\//, "") ?? ""
  }
  if (name === "busybox") name = words[i + 1] ?? ""
  return name
}

/** Extensions we treat as shell without opening the file. */
const SHELL_EXT = /\.(?:sh|bash|zsh|ksh)$/

/**
 * Count tracked files a shell executes.
 *
 * Extension is not enough on its own: git hooks, and most `bin/` entry points, are extensionless
 * by convention, and those are the scripts most worth checking. So extensionless candidates are
 * confirmed by shebang — bounded by SHEBANG_PROBE_CAP, since this runs on every scan and a large
 * repo should not pay an unbounded open() sweep for a fact used to decide one hook step.
 */
export async function detectShellSurface(
  root: string,
  isRepo: boolean,
): Promise<{ scripts: number }> {
  if (!isRepo) return { scripts: 0 }
  const listed = await git(root, ["ls-files", "-z"])
  // Empty output is zero tracked files, not a failure — only null means git did not answer.
  if (listed === null) return { scripts: 0 }

  const files = listed.split("\0").filter(Boolean)
  const byExtension = files.filter((f) => SHELL_EXT.test(f))
  // Extensionless files only — anything with a non-shell extension is not a shell script, and
  // probing `.ts`/`.md` would waste the cap on files that can never qualify.
  const candidates = files.filter((f) => !path.basename(f).includes("."))
  const SHEBANG_PROBE_CAP = 400
  const probed = await Promise.all(
    candidates
      .slice(0, SHEBANG_PROBE_CAP)
      .map(async (f) => SHELL_NAME.test(shebangInterpreter(await firstLine(path.join(root, f))))),
  )
  return { scripts: byExtension.length + probed.filter(Boolean).length }
}

export async function detectArtifacts(root: string): Promise<DetectedArtifact[]> {
  const artifacts = await Promise.all(
    ARTIFACT_SPECS.map(async (spec) => ({
      ...spec,
      exists: await pathExists(path.join(root, spec.path)),
    })),
  )
  // Existing ADR conventions are recognized, never required: NNNN-*.md files directly under
  // docs/ are a native decision record (the classic ADR naming), same slot as the adr-dir and
  // decisions-dir specs above — detection, not scaffolding, so no pack change rides on this.
  let adrFiles = false
  try {
    adrFiles = (await fs.readdir(path.join(root, "docs"))).some((f) => /^\d{4}-.+\.md$/.test(f))
  } catch {
    /* no docs dir */
  }
  artifacts.push({
    id: "adr-files",
    label: "ADR files (docs/NNNN-*.md)",
    path: "docs",
    kind: "decisions",
    exists: adrFiles,
  })
  return artifacts
}

// -------------------------------------------------------------------------------------------
// the Claude Code pointer contract — ONE definition, used by `fleet add` and the fleet sweep
// -------------------------------------------------------------------------------------------

/**
 * Root `CLAUDE.md`: a full-line `@AGENTS.md` (or `@./AGENTS.md`) import — Claude Code follows it.
 * Up to three spaces of indent, as markdown allows before a line stops being a paragraph; four
 * or more is an indented code block, which Claude Code does not read imports from.
 */
const ROOT_POINTER_IMPORT_RE = /^ {0,3}@(\.\/)?AGENTS\.md[ \t]*$/m
/** `.claude/CLAUDE.md`: the same import, one directory up — the other location Claude Code reads. */
const DOT_CLAUDE_IMPORT_RE = /^ {0,3}@\.\.\/AGENTS\.md[ \t]*$/m

/**
 * The text with fenced code blocks removed. Claude Code ignores an `@` import inside one, and a
 * fence is exactly where a snippet teaching the import gets pasted — so reading one there would
 * pass a file that imports nothing. An unclosed fence runs to the end of the file, as markdown
 * renders it.
 */
function withoutFencedCode(text: string): string {
  const kept: string[] = []
  let fence: string | null = null
  for (const line of text.split("\n")) {
    if (fence === null) {
      // An opener may carry an info string (```md), but a backtick fence's info string may not
      // contain a backtick — that line is inline code, not a fence.
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open?.[1] && !(open[1][0] === "`" && open[2]?.includes("`"))) fence = open[1]
      else kept.push(line)
    } else {
      // A closing fence is the opener's character, at least as long, and nothing after it but
      // whitespace — so ```md inside an open block does not close it.
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null
    }
  }
  return kept.join("\n")
}

/**
 * The first Claude Code release that reads `AGENTS.md` when a directory has no `CLAUDE.md`.
 * Source: the Claude Code changelog, entry for 2.1.277 — "Added AGENTS.md support: in a project
 * with no CLAUDE.md, Claude Code reads AGENTS.md instead" —
 * https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
 */
export const CLAUDE_AGENTS_FALLBACK_VERSION = "2.1.277"

/** True when that Claude Code release reads a bare `AGENTS.md` with no pointer beside it. */
export function readsAgentsNatively(version: string): boolean {
  return !mayPredate(version, CLAUDE_AGENTS_FALLBACK_VERSION)
}

export type ClaudePointerResult =
  | {
      ok: true
      via:
        | "no-agents"
        | "same-file"
        | "root-import"
        | "dotclaude-import"
        | "local-import"
        | "native-fallback"
    }
  | {
      ok: false
      /**
       * `no-import`: a CLAUDE.md exists and does not import AGENTS.md, so Claude Code reads it
       * instead of AGENTS.md on every version. `old-reader`: no CLAUDE.md, and the installed
       * Claude Code predates the AGENTS.md fallback. `undetermined`: no CLAUDE.md, and the
       * Claude Code version could not be established — the check could not run, which callers
       * disclose rather than count as a pass.
       */
      kind: "no-import" | "old-reader" | "undetermined"
      /** What the repo actually looks like, for the finding's evidence line. */
      detail: string
    }

/** What a probe of the local Claude Code established — three answers, not two. */
export type ClaudeVersion =
  | { state: "version"; version: string }
  | { state: "absent" }
  | { state: "undetermined"; reason: string }

const VERSION_RE = /(\d+\.\d+\.\d+)/
const pExecFile = promisify(execFile)
let claudeVersionMemo: Promise<ClaudeVersion> | undefined

/**
 * The installed Claude Code version, when it can be established. `ETYMD_CLAUDE_VERSION`
 * overrides the probe: a version string pins it (`2.1.276-beta` reads as `2.1.276` — the numeric
 * triple is the comparable fact), `none` means "no Claude Code here", and anything else is a
 * broken pin, returned as undetermined rather than quietly ignored — a typo'd `latest` used to
 * compare as "current" and silently disable the old-reader check. A probe that fails reads as
 * absent ONLY for ENOENT (no binary); timeouts, broken shims and versionless output are
 * undetermined, because a check that cannot run says so. Read once per process, since a fleet
 * sweep asks for every repo.
 */
export function detectClaudeCodeVersion(): Promise<ClaudeVersion> {
  const override = process.env.ETYMD_CLAUDE_VERSION
  if (override !== undefined) {
    if (override === "" || override === "none") return Promise.resolve({ state: "absent" })
    const pinned = VERSION_RE.exec(override)?.[1]
    return Promise.resolve(
      pinned
        ? { state: "version", version: pinned }
        : {
            state: "undetermined",
            reason: `ETYMD_CLAUDE_VERSION=${override} is not a version — want X.Y.Z, or "none"`,
          },
    )
  }
  claudeVersionMemo ??= pExecFile("claude", ["--version"], { timeout: 5000 }).then(
    ({ stdout }) => {
      const version = VERSION_RE.exec(stdout)?.[1]
      return version
        ? { state: "version", version }
        : {
            state: "undetermined",
            reason: `\`claude --version\` printed no version (${JSON.stringify(stdout.trim().slice(0, 80))})`,
          }
    },
    (err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return { state: "absent" }
      }
      return {
        state: "undetermined",
        reason: `\`claude --version\` failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    },
  )
  return claudeVersionMemo
}

/**
 * May version `a` predate `b`? Deliberately not a general comparison — it leans one way. A
 * prerelease (`2.1.277-rc1`) sorts before its release, and a version that does not parse counts
 * as older: this answers "may the reader be too old to see AGENTS.md", and a version nobody can
 * read must not pass that check. Two prereleases of one release are not ordered.
 */
function mayPredate(a: string, b: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(v.trim())
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return true
  for (let i = 1; i <= 3; i++) {
    const x = Number(pa[i])
    const y = Number(pb[i])
    if (x !== y) return x < y
  }
  return pa[4] !== undefined && pb[4] === undefined
}

/**
 * Can Claude Code see this repo's agent instructions?
 *
 * Claude Code auto-discovers `CLAUDE.md` and follows its `@` imports. Since 2.1.277 it also reads
 * `AGENTS.md` when a directory has no `CLAUDE.md`; before that it never loaded `AGENTS.md`. So
 * instructions kept in `AGENTS.md` are invisible to it in two shapes: a CLAUDE.md-family file
 * that exists and does not import them — the root file, `.claude/CLAUDE.md`, or a
 * `CLAUDE.local.md`, which the reader counts as a `CLAUDE.md` — and no family file at all
 * on a Claude Code older than the fallback. The check is the pointer contract both `fleet add`
 * and the fleet sweep (`claude-pointer-missing`) speak — defined once here so the two surfaces
 * cannot drift apart, which is the failure this tool exists to catch.
 *
 * Passes when `AGENTS.md` is absent; either name is a symlink to the other (stat follows
 * links, so same dev:ino covers chains in both directions); the root `CLAUDE.md` carries a
 * full-line `@AGENTS.md` import; `.claude/CLAUDE.md` carries `@../AGENTS.md`; or there is no
 * CLAUDE.md-family file in either place — a `CLAUDE.local.md` counts — and the Claude Code
 * version is at or past the fallback, or no
 * Claude Code is installed (a machine without it has no reader to warn about — genuinely
 * absent, ENOENT, is a pass; a probe that failed any other way returns `undetermined`, which
 * callers must disclose rather than count as a pass). A declared
 * `contract.placement: "none"` does not exempt a repo that HAS an `AGENTS.md` — the declaration
 * covers absent instruction files, not one a whole harness cannot see.
 */
export async function checkClaudePointer(
  root: string,
  claudeVersion?: string | null | ClaudeVersion,
): Promise<ClaudePointerResult> {
  const agentsAbs = path.join(root, "AGENTS.md")
  const claudeAbs = path.join(root, "CLAUDE.md")
  if (!(await pathExists(agentsAbs))) return { ok: true, via: "no-agents" }

  const statOrNone = async (p: string) => {
    try {
      return await fs.stat(p)
    } catch {
      return null
    }
  }
  const [agentsSt, claudeSt] = await Promise.all([statOrNone(agentsAbs), statOrNone(claudeAbs)])
  // `stat` follows symlinks, so identical dev:ino means the two names are one file whichever
  // direction the link points — Claude Code reads the same bytes Codex does. ino 0 is "this
  // filesystem has no inode answer" and must not read as a match.
  if (
    agentsSt &&
    claudeSt &&
    agentsSt.ino !== 0 &&
    agentsSt.ino === claudeSt.ino &&
    agentsSt.dev === claudeSt.dev
  ) {
    return { ok: true, via: "same-file" }
  }

  const rootClaude = await readText(claudeAbs)
  if (rootClaude !== null && ROOT_POINTER_IMPORT_RE.test(withoutFencedCode(rootClaude))) {
    return { ok: true, via: "root-import" }
  }
  const dotClaude = await readText(path.join(root, ".claude", "CLAUDE.md"))
  if (dotClaude !== null && DOT_CLAUDE_IMPORT_RE.test(withoutFencedCode(dotClaude))) {
    return { ok: true, via: "dotclaude-import" }
  }

  // A `CLAUDE.local.md` shadows AGENTS.md the same way the files above do — but only when it
  // carries nothing of the contract. Pointing at AGENTS.md from the local file works exactly
  // like pointing from CLAUDE.md: a symlink makes the two names one file, and the same
  // `@AGENTS.md` import line carries the contract through it. Testing bare existence alone
  // refused repos whose pointer was precisely the suggested remedy, living in the local file.
  const localAbs = path.join(root, "CLAUDE.local.md")
  const localSt = await statOrNone(localAbs)
  if (
    localSt &&
    agentsSt &&
    agentsSt.ino !== 0 &&
    agentsSt.ino === localSt.ino &&
    agentsSt.dev === localSt.dev
  ) {
    return { ok: true, via: "same-file" }
  }
  const localClaude = await readText(localAbs)
  if (localClaude !== null && ROOT_POINTER_IMPORT_RE.test(withoutFencedCode(localClaude))) {
    return { ok: true, via: "local-import" }
  }
  if (rootClaude !== null || dotClaude !== null || localClaude !== null) {
    // `.claude/CLAUDE.md` alone also shadows AGENTS.md — the fallback does not fire beside it.
    // Observed on Claude Code 2.1.283 (headless, markers planted one per file): a project with
    // AGENTS.md and `.claude/CLAUDE.md` but no root CLAUDE.md loaded ONLY the `.claude/CLAUDE.md`.
    // A `CLAUDE.local.md` shadows the same way: the reader counts it among its CLAUDE.md files
    // (the vendor's memory page says so outright — adding one stops Claude from reading
    // AGENTS.md for you), and no import exists to carry the contract instead.
    return {
      ok: false,
      kind: "no-import",
      detail:
        rootClaude !== null
          ? "AGENTS.md and CLAUDE.md both present, but CLAUDE.md does not import it"
          : dotClaude !== null
            ? "AGENTS.md and .claude/CLAUDE.md both present, but .claude/CLAUDE.md does not import it"
            : "AGENTS.md and CLAUDE.local.md both present without importing it — the reader counts a CLAUDE.local.md as a CLAUDE.md, so the fallback does not fire beside it",
    }
  }

  let resolved: ClaudeVersion
  if (claudeVersion === undefined) resolved = await detectClaudeCodeVersion()
  else if (claudeVersion === null) resolved = { state: "absent" }
  else if (typeof claudeVersion === "string") {
    // An asserted version is parsed strictly — a triple plus an optional prerelease suffix —
    // and judged as given, never trimmed to its numeric triple the way a pin or probe output
    // is: the caller vouches for the whole string, so a prerelease of the fallback predates
    // it. A string that is not a version establishes nothing and reads as undetermined — the
    // fail-closed answer this kind exists for; the old-reader lean is for versions that parse.
    const strict = /^(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?$/.exec(claudeVersion.trim())
    resolved = strict
      ? { state: "version", version: strict[0] }
      : { state: "undetermined", reason: `version ${claudeVersion} is not X.Y.Z` }
  } else resolved = claudeVersion
  if (resolved.state === "undetermined") {
    return {
      ok: false,
      kind: "undetermined",
      detail: `AGENTS.md present, no CLAUDE.md, and the Claude Code version could not be established — ${resolved.reason}`,
    }
  }
  if (
    resolved.state === "version" &&
    mayPredate(resolved.version, CLAUDE_AGENTS_FALLBACK_VERSION)
  ) {
    return {
      ok: false,
      kind: "old-reader",
      detail: `AGENTS.md present, no CLAUDE.md, and Claude Code ${resolved.version} predates the AGENTS.md fallback (${CLAUDE_AGENTS_FALLBACK_VERSION})`,
    }
  }
  return { ok: true, via: "native-fallback" }
}

/** Top-level directory index with bounded file counts (skips ignored/heavy dirs; caps work). */
export async function walkTree(
  root: string,
): Promise<{ dirs: { name: string; files: number }[]; truncated: boolean }> {
  const state = { budget: 20000, truncated: false }

  const countFiles = async (dir: string): Promise<number> => {
    if (state.budget <= 0) {
      state.truncated = true
      return 0
    }
    let total = 0
    let entries: import("node:fs").Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue
      if (entry.isDirectory()) {
        total += await countFiles(path.join(dir, entry.name))
      } else if (entry.isFile()) {
        total += 1
        state.budget -= 1
        if (state.budget <= 0) {
          state.truncated = true
          break
        }
      }
    }
    return total
  }

  let top: import("node:fs").Dirent[]
  try {
    top = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return { dirs: [], truncated: false }
  }
  const dirs: { name: string; files: number }[] = []
  for (const entry of top) {
    if (!entry.isDirectory()) continue
    if (IGNORED_DIRS.has(entry.name)) continue
    // Workflow-bearing dot-dirs enter the map; other dot-dirs stay hidden.
    if (entry.name.startsWith(".") && !MEANINGFUL_DOT_DIRS.has(entry.name)) continue
    dirs.push({ name: entry.name, files: await countFiles(path.join(root, entry.name)) })
  }
  dirs.sort((a, b) => b.files - a.files)
  return { dirs, truncated: state.truncated }
}
