import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"

const pExecFile = promisify(execFile)

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export async function readJson<T = unknown>(p: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(p, "utf8")
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8")
  } catch {
    return null
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Mirror of a shell `[ -x "$f" ]` test on a file that exists.
 *
 * Returns null where the answer is not knowable rather than guessing: Windows has no POSIX
 * execute bit, so `mode` there says nothing about whether the shell running the hook would
 * consider the file executable. A caller must decide what to do with "unknown" — reporting it
 * as not-executable would invent a silent gate that may well be running.
 */
export async function isExecutable(p: string): Promise<boolean | null> {
  try {
    const stat = await fs.stat(p)
    if (!stat.isFile()) return false
    if (process.platform === "win32") return null
    return (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** Run git in a repo, returning trimmed stdout or null on any failure (never throws).
 *
 * A listing grows with its repository: `git ls-files -z` is about 70 bytes a path, so a tree of
 * some fifteen thousand files already overruns the 1 MiB Node caps a child's output at by
 * default. The overrun kills the child, and the kill reads as "git did not answer" — a lens or
 * a screen retires on every large repository while the small fixtures stay green. Measured on a
 * 1,800-file tree of long paths (1,104,090 bytes): refused under the default, listed below. The
 * bound stays a guard against a runaway child, not a ceiling on repository size. */
export async function git(root: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await pExecFile("git", args, {
      cwd: root,
      timeout: 4000,
      maxBuffer: 256 * 1024 * 1024,
    })
    return stdout.trim()
  } catch {
    return null
  }
}

/**
 * The `GIT_CONFIG_*` variables that override a config read from OUTSIDE the config files:
 * command-scope entries (`GIT_CONFIG_COUNT` with `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`) and
 * `-c` passthrough (`GIT_CONFIG_PARAMETERS`, set when a parent git hands its options to a child).
 */
const CONFIG_OVERRIDE_ENV = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/

/**
 * Run git with those overrides scrubbed, so a `git config` read answers from the config files
 * (system, global, local, worktree) alone. A hook harness legitimately pins
 * `core.hooksPath=/dev/null` through the environment to stop its own children firing hooks —
 * the generated pre-push audit does exactly that — and an effective-config read would then
 * report the repository's hooks as unwired exactly while it is running them, turning every
 * local gate into a false CI-only finding. What a scan records about a repository is the
 * durable file-scoped wiring, never the ambient override.
 */
export async function gitFileScopedConfig(root: string, args: string[]): Promise<string | null> {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (CONFIG_OVERRIDE_ENV.test(k)) delete env[k]
  try {
    const { stdout } = await pExecFile("git", args, { cwd: root, timeout: 4000, env })
    return stdout.trim()
  } catch {
    return null
  }
}

/** Prose word count — the unit etymd measures contract weight in (stable across tokenizers). */
export function wordCount(text: string): number {
  const m = text.trim().match(/\S+/g)
  return m ? m.length : 0
}

/** A deliberately rough token estimate (~0.75 words/token) for context-budget headroom talk. */
export function approxTokens(words: number): number {
  return Math.round(words / 0.75)
}

export function relativizePath(root: string, p: string): string {
  const r = path.relative(root, p)
  return r === "" ? "." : r
}

/**
 * True inside a CI runner. Some facts are properties of a DEVELOPER's machine (git hook wiring,
 * local tool installs) and are absent from an ephemeral checkout by design — judging them from CI
 * would fail the very gate this tool tells people to add. `CI` is set by every mainstream runner;
 * the named vars are belt-and-braces.
 */
export const CI_ENV_VARS = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "JENKINS_URL",
  "TF_BUILD",
] as const

export function isCiEnvironment(): boolean {
  return CI_ENV_VARS.some((v) => Boolean(process.env[v]))
}

/** Repo-relative POSIX form: `\` → `/`, no leading `./`, no trailing `/`. */
export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function globToRegExp(glob: string): RegExp {
  let re = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i += 1
        // `a/**/b` must also match `a/b` — swallow the separator so `**` can span zero segments.
        if (glob[i + 1] === "/") {
          i += 1
          re += "(?:.*/)?"
        } else {
          re += ".*"
        }
      } else {
        re += "[^/]*"
      }
    } else if (c === "?") {
      re += "[^/]"
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    }
  }
  return new RegExp(`^${re}$`)
}

/**
 * Match a repo-relative path against a minimal glob (`*` within a segment, `**` across segments,
 * `?` one character). Bounded and dependency-free, like the workspace-glob expansion in detect.ts.
 * A wildcard-free pattern is a path prefix — `.claude/skills` covers everything under it, which is
 * how a human writing an exclude list expects it to read.
 */
export function matchesGlob(p: string, glob: string): boolean {
  const target = normalizeRelPath(p)
  const pattern = normalizeRelPath(glob)
  if (!pattern) return false
  if (!/[*?]/.test(pattern)) return target === pattern || target.startsWith(pattern + "/")
  return globToRegExp(pattern).test(target)
}

export function matchesAnyGlob(p: string, globs: string[]): boolean {
  return globs.some((g) => matchesGlob(p, g))
}
