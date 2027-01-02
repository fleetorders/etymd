import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"

import { DEFAULT_CONFIG, type StateBudgets } from "../core/config.js"
import { CLAUDE_AGENTS_FALLBACK_VERSION, checkClaudePointer } from "../core/detect.js"
import { ETYMD_DIR } from "../core/facts.js"
import type { FleetEntry, FleetManifest } from "../core/fleet.js"
import { expandTilde, FLEET_TRUST_VALUES } from "../core/fleet.js"
import { git, isDirectory, pathExists, readText } from "../core/util.js"
import { lensesThatCouldNotRun } from "./finding.js"
import type { Finding, FindingTier, LensKind } from "./finding.js"
import { readLedger } from "./ledger.js"
import { MILESTONE_COLUMNS, parseMilestones } from "./milestones.js"
import { runAudit } from "./run.js"

const pExecFile = promisify(execFile)

// Fleet-scope findings — manifest truth, entry placement, coverage — have no single repo root,
// so they are constructed directly as Findings under one lens id. Deliberately NOT a Lens
// implementation: no second finding family has earned a FleetLens abstraction yet.
export const FLEET_LENS = "fleet-manifest"

/** The fleet `--json` schema marker — may still change before 1.0, declared in the output. */
export const FLEET_JSON_SCHEMA = "fleet-experimental-0.2"

/** The state files a guarded WORKTREE must not carry at its root (they live beside the manifest). */
const GUARDED_WALL_ARTIFACTS = ["PROJECT_CONTEXT.md", "DECISIONS.md"]

export interface FleetSweepOptions {
  /** Restrict to these registered names (unknown names throw — a typo must not skip silently). */
  only?: string[]
  profile?: "personal" | "guarded"
  /** Truth lenses only per repo (the doctor subset). */
  kind?: LensKind
  /**
   * Persist per-repo ledgers — ONLY for personal-profile entries that already carry `.etymd`.
   * The sweep never creates `.etymd` anywhere, and guarded worktrees are never written at all.
   */
  persistLedgers?: boolean
}

/** A lens of a member repository that could not run — what its `skipped` report says of itself. */
export interface FleetLensCouldNotRun {
  lens: string
  title: string
  reason?: string
}

export interface FleetProjectSweep {
  name: string
  profile: "personal" | "guarded"
  kind?: string
  resolvedRoot?: string
  /** Why this entry could not be audited — mirrored into `outOfScope`. */
  unresolved?: string
  staleAfterDays: number
  /** Days the newest state artifact trails the repo clock; null = nothing datable. */
  stateAgeDays: number | null
  counts: Record<FindingTier, number>
  /** Ranked, ledger-quieted findings from this repo's audit. */
  findings: Finding[]
  disclosures: string[]
  /** Lenses of this repo's audit that could not run: what they check is unchecked, not clean. */
  couldNotRun: FleetLensCouldNotRun[]
}

export interface FleetSweepResult {
  schema: typeof FLEET_JSON_SCHEMA
  manifest: string
  sweptAt: string
  projects: FleetProjectSweep[]
  /** Fleet-scope findings (`fleet-manifest`), the manifest's own checks — not ledger-quietable. */
  wall: Finding[]
  wallDisclosures: string[]
  /** Entry names that could not be audited — named here, never silently dropped. */
  outOfScope: string[]
  /** Manifest problems, verbatim — disclosed by every renderer, never defaulted away. */
  /** Archived entry names — records the sweep never touches; every renderer discloses them. */
  archived: string[]
  problems: string[]
  /** Defect classes open in ≥2 projects — the class-fix candidates (see recurringClasses()). */
  recurringClasses: RecurringClass[]
}

export interface RecurringClass {
  /** The `<lens>/<class>` id prefix — minted by the engine's lenses, identical across repos. */
  classId: string
  tier: FindingTier
  /** Project names (guarded entries by alias) where the class is currently open. */
  projects: string[]
}

/**
 * Group each repo's open findings by their engine-minted class prefix (`<lens>/<class>` —
 * everything before the first `:` in a finding id) and keep the classes open in TWO OR MORE
 * projects. This is where a repo-local finding becomes visible as a fleet-level lesson: one
 * repo's heavy AGENTS.md is that repo's problem; the same class in four repos is a class-fix
 * candidate the per-repo view structurally cannot see. Manifest findings are excluded — they are
 * fleet-scoped already. The class vocabulary is universal by construction (it ships with the
 * engine, versioned like any API surface); the sweep only groups, it never mints.
 */
export function recurringClasses(projects: FleetProjectSweep[]): RecurringClass[] {
  const byClass = new Map<string, { tier: FindingTier; projects: Set<string> }>()
  for (const p of projects) {
    for (const f of p.findings) {
      const classId = f.id.split(":")[0] ?? f.id
      const entry = byClass.get(classId)
      if (entry) {
        entry.projects.add(p.name)
        if (TIER_ORDER.indexOf(f.tier) < TIER_ORDER.indexOf(entry.tier)) entry.tier = f.tier
      } else {
        byClass.set(classId, { tier: f.tier, projects: new Set([p.name]) })
      }
    }
  }
  return [...byClass.entries()]
    .filter(([, v]) => v.projects.size >= 2)
    .map(([classId, v]) => ({ classId, tier: v.tier, projects: [...v.projects].sort() }))
    .sort(
      (a, b) =>
        TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) ||
        b.projects.length - a.projects.length ||
        a.classId.localeCompare(b.classId),
    )
}

const TIER_ORDER: FindingTier[] = ["risk", "gap", "polish"]

function finding(
  id: string,
  tier: FindingTier,
  claim: string,
  evidence: string[],
  why: string,
  action?: string,
): Finding {
  return {
    id,
    lens: FLEET_LENS,
    tier,
    claim,
    evidence,
    why,
    ...(action ? { action } : {}),
    effort: "S",
    confidence: "high",
  }
}

/**
 * Where a guarded entry's audit state persists: beside the manifest, never in the worktree.
 * Belt-and-braces to the loader's safe-name rule: a name that resolves anywhere but directly
 * under `<dir>/guarded/` is refused — the manifest can lie, and a lie must never steer a write.
 */
export function guardedPersistenceRoot(manifest: FleetManifest, name: string): string {
  const guardedDir = path.join(manifest.dir, "guarded")
  const root = path.resolve(guardedDir, name)
  if (path.dirname(root) !== guardedDir || root === guardedDir) {
    throw new Error(
      `entry name ${JSON.stringify(name)} escapes the guarded persistence zone — refusing to resolve a ledger root for it`,
    )
  }
  return root
}

export function stateBudgetsFor(entry: FleetEntry): Partial<StateBudgets> | undefined {
  const overlay: Partial<StateBudgets> = {}
  if (entry.staleAfterDays !== undefined) overlay.staleAfterDays = entry.staleAfterDays
  if (entry.stateBudget !== undefined) overlay.maxChars = entry.stateBudget
  return Object.keys(overlay).length ? overlay : undefined
}

/**
 * `git grep` over TRACKED files. `null` = the check could not run (not a repo, git absent) and
 * must be disclosed; `[]` = ran clean. Exit code 1 (no matches) is success, not failure — the
 * distinction `util.git()` cannot make, which is why this helper exists.
 */
async function gitGrepFiles(
  root: string,
  needle: string,
  mode: "fixed" | "regex" = "fixed",
): Promise<string[] | null> {
  try {
    const matchFlag = mode === "regex" ? "-E" : "-F"
    const { stdout } = await pExecFile("git", ["grep", "-I", "-l", matchFlag, "-e", needle], {
      cwd: root,
      timeout: 8000,
    })
    return stdout.split("\n").filter(Boolean)
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return []
    return null
  }
}

/**
 * A REAL machine path, not prose about the ban. Requires an actual username segment after
 * /Users/ that keeps going (a path separator, a closing quote, or end of line) — so the
 * rule text "`/Users/…` paths are banned" and a bare "/Users/" never fire, while
 * /Users/<anyone>/projects/x and a JSON-quoted "/Users/<anyone>" do.
 */
const MACHINE_PATH_RE = /\/Users\/[A-Za-z0-9._@-]{2,}([/"']|$)/m
const MACHINE_PATH_GREP = String.raw`/Users/[A-Za-z0-9._@-]{2,}(/|"|'|$)`

async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

/** True when an email's domain is (a registrable suffix of) one of the guarded hosts. */
export function emailMatchesGuardedHosts(email: string, hosts: string[]): boolean {
  const domain = email.split("@")[1]?.toLowerCase()
  if (!domain) return false
  return hosts.some((h) => {
    const host = h.toLowerCase()
    if (domain === host) return true
    // The email's domain may sit ONE label above the host (git.guarded.example → guarded.example) or
    // anywhere below it. Climbing further would match generic/public suffixes — a host on
    // git.guarded.example.com must never flag every @example.com commit as a guarded identity.
    if (
      domain.includes(".") &&
      host.endsWith(`.${domain}`) &&
      domain.split(".").length >= host.split(".").length - 1
    ) {
      return true
    }
    return domain.endsWith(`.${host}`)
  })
}

// ---------------------------------------------------------------------------------------------
// fleet check — manifest validation only, no lenses
// ---------------------------------------------------------------------------------------------

const PROBLEM_TIER: Record<string, FindingTier> = {
  "parse-error": "risk",
  "bad-shape": "risk",
  "local-missing": "gap",
}

/** The one line every fleet report carries over these names, or null when there are none. */
export function archivedNamesLine(names: string[]): string | null {
  const n = names.length
  if (!n) return null
  return `${n} archived entr${n === 1 ? "y" : "ies"} (${names.join(", ")}) — kept as ${n === 1 ? "a record" : "records"}; not resolved, checked or swept.`
}

/** The one line every fleet report carries when the manifest holds archived entries. */
function archivedDisclosure(manifest: FleetManifest): string[] {
  const line = archivedNamesLine(manifest.archived.map((e) => e.name))
  return line ? [line] : []
}

/**
 * Validate the manifest pair itself: parse problems, dangling mappings (the live ghost-entry
 * class), duplicate names, privacy leaks, dead links, machine paths. Pure manifest truth —
 * no lenses run, no repo is audited, nothing is written.
 */
export async function checkManifest(
  manifest: FleetManifest,
): Promise<{ findings: Finding[]; disclosures: string[] }> {
  const findings: Finding[] = []
  const disclosures: string[] = []
  const manifestFile = path.basename(manifest.manifestPath)
  const localFile = path.basename(manifest.localPath)

  for (const p of manifest.problems) {
    findings.push(
      finding(
        `${FLEET_LENS}/${p.kind}:${p.file}`,
        PROBLEM_TIER[p.kind] ?? "gap",
        `${p.file}: ${p.detail}`,
        [p.file],
        "A manifest that cannot be read is a fleet whose claims cannot be verified — every consumer is flying blind.",
        "Fix the file; the manifest pair is the fleet's single source of truth.",
      ),
    )
  }

  disclosures.push(...archivedDisclosure(manifest))

  // An archived entry still holds its name: a live entry reusing it is a duplicate.
  const seen = new Set<string>()
  const flaggedDup = new Set<string>()
  const flagDuplicate = (name: string) => {
    if (flaggedDup.has(name)) return
    flaggedDup.add(name)
    findings.push(
      finding(
        `${FLEET_LENS}/duplicate-name:${name}`,
        "gap",
        `\`${name}\` is registered more than once`,
        [`${manifestFile}: ${name} appears twice`],
        "Resolution is keyed by name — a duplicate makes every lookup, dismiss, and delta ambiguous.",
        "Rename one of the entries.",
      ),
    )
  }
  /** The checks about the manifest's own text. They hold for a record as much as for a member:
   * closing a project says nothing about what the publishable file ties together — trust gates
   * content screening, and a private entry's tracked path is a leak whether or not anyone works
   * in it. */
  const checkEntryText = (entry: FleetEntry): void => {
    // Trust is a SAFETY PREDICATE gating content screening, so "unanswered" must never collapse
    // into the permissive answer. Guarded entries are exempt: `profile: "guarded"` already implies it.
    // The declared-but-unknown case is separated from the undeclared one — a typo silently
    // reading as "no screening" is the failure this pair of findings exists to prevent.
    if (entry.profile !== "guarded" && !entry.private && !entry.trust) {
      const bad = entry.trustRaw
      findings.push(
        finding(
          `${FLEET_LENS}/${bad ? "unknown-trust" : "undeclared-trust"}:${entry.name}`,
          "risk",
          bad
            ? `\`${entry.name}\` declares unknown trust \`${bad}\``
            : `\`${entry.name}\` declares no \`trust\``,
          [`${manifestFile}: ${entry.name}${bad ? `.trust = ${bad}` : " has no trust field"}`],
          "Trust decides whether content screening applies. An unanswered entry is not a private one — publishing exposes ALL history, so a repo that went public without ever answering is exactly what a default would hide.",
          `Declare one of ${FLEET_TRUST_VALUES.map((t) => `\`${t}\``).join(", ")}.`,
        ),
      )
    }

    // The same privacy predicate the loader uses (a guarded profile IS the private answer —
    // guarded entries carry no `private: true` of their own): a tracked path on EITHER is a
    // leak. Checking only the flag let an archived guarded entry tie its alias to a real
    // directory through every check.
    if ((entry.private || entry.profile === "guarded") && entry.path) {
      findings.push(
        finding(
          `${FLEET_LENS}/private-path-leak:${entry.name}`,
          "risk",
          `private entry \`${entry.name}\` carries a \`path\` in the tracked manifest`,
          [`${manifestFile}: ${entry.name}.path = ${entry.path}`],
          "A private entry is an opaque alias by design — a tracked path ties the alias to a real directory for anyone who can read the manifest.",
          `Delete the path; map the alias in the gitignored ${localFile} instead.`,
        ),
      )
    }
  }
  for (const entry of manifest.archived) {
    if (seen.has(entry.name)) flagDuplicate(entry.name)
    seen.add(entry.name)
    checkEntryText(entry)
  }
  for (const entry of manifest.entries) {
    if (seen.has(entry.name)) flagDuplicate(entry.name)
    seen.add(entry.name)
    checkEntryText(entry)

    // Dangling resolution: a mapping that points at nothing is the manifest lying about the
    // fleet — the exact class a stale personal path or a renamed worktree produces.
    if (entry.resolvedRoot && !(await isDirectory(entry.resolvedRoot))) {
      const viaLocal = manifest.localDirs[entry.name] !== undefined
      findings.push(
        finding(
          `${FLEET_LENS}/${viaLocal ? "dangling-dir" : "dangling-path"}:${entry.name}`,
          "gap",
          `\`${entry.name}\` resolves to a directory that does not exist`,
          [`${viaLocal ? localFile : manifestFile}: ${entry.name} → ${entry.resolvedRoot}`],
          "A dangling mapping silently drops the project from every sweep — absent coverage that looks registered.",
          "Fix the mapping or retire the entry.",
        ),
      )
    }
    if (
      entry.unresolved &&
      manifest.localPresent &&
      manifest.machineProfile !== "personal" &&
      (entry.profile === "guarded" || entry.private)
    ) {
      findings.push(
        finding(
          `${FLEET_LENS}/dangling-dir:${entry.name}`,
          "gap",
          `\`${entry.name}\` has no usable directory mapping`,
          [`${localFile}: ${entry.unresolved}`],
          "An unmapped guarded entry silently drops out of every sweep on the machine that most needs it.",
          `Add a \`dirs\` mapping for \`${entry.name}\` in ${localFile}.`,
        ),
      )
    }
  }

  for (const entry of manifest.entries) {
    for (const [rel, target] of Object.entries(entry.links)) {
      if (!seen.has(target)) {
        findings.push(
          finding(
            `${FLEET_LENS}/dangling-link:${entry.name}:${target}`,
            "gap",
            `\`${entry.name}\` links \`${rel}\` → \`${target}\`, which is not a registered name`,
            [`${manifestFile}: ${entry.name}.links.${rel} = ${target}`],
            "Links are the metadata that keeps moves lossless — a dead target is a relationship claim nothing can follow.",
            "Point the link at a registered name or delete it.",
          ),
        )
      }
    }
  }

  // The orientation root is declared once, fleet-wide, and every other entry is guided by it
  // implicitly — so the only thing to verify is that the declared name actually resolves. A
  // dangling root would silently orient the whole fleet at nothing.
  if (manifest.orientation && !seen.has(manifest.orientation.root)) {
    findings.push(
      finding(
        `${FLEET_LENS}/dangling-orientation:${manifest.orientation.root}`,
        "gap",
        `\`orientation.root\` names \`${manifest.orientation.root}\`, which is not a registered name`,
        [`${manifestFile}: orientation.root = ${manifest.orientation.root}`],
        "Every entry is guided by the orientation root implicitly — if it resolves to nothing, the whole fleet's orientation is a claim nothing can follow.",
        "Point it at a registered name, or drop the block if this fleet has no orientation root.",
      ),
    )
  }

  // Orphaned local mappings: a dirs key for a name the registry no longer carries.
  for (const name of Object.keys(manifest.localDirs)) {
    if (manifest.shape === "registry" && !seen.has(name)) {
      findings.push(
        finding(
          `${FLEET_LENS}/orphan-dir:${name}`,
          "gap",
          `${localFile} maps \`${name}\`, which is not a registered name`,
          [`${localFile}: dirs.${name}`],
          "An orphaned mapping is a ghost entry — it looks covered and is swept by nothing.",
          "Register the entry or delete the mapping.",
        ),
      )
    }
  }

  // Machine identity in the tracked manifest: an absolute /Users/ path names the machine (and
  // usually the human) in a file built to be publishable.
  const rawManifest = await readText(manifest.manifestPath)
  if (rawManifest === null) {
    disclosures.push(`${manifestFile} could not be re-read for the machine-path check — skipped.`)
  } else if (MACHINE_PATH_RE.test(rawManifest)) {
    findings.push(
      finding(
        `${FLEET_LENS}/registry-machine-path:${manifestFile}`,
        "risk",
        `${manifestFile} contains an absolute /Users/ path`,
        [manifestFile],
        "The tracked manifest is publishable by construction — a home-directory path ships the machine's identity with it.",
        `Use \`~\` (expanded consumer-side) or a root-relative path; machine paths belong in ${localFile}.`,
      ),
    )
  }

  if (manifest.machineProfile === "personal") {
    const guardedCount = manifest.entries.filter((e) => e.profile === "guarded" || e.private).length
    if (guardedCount) {
      disclosures.push(
        `machineProfile "personal": ${guardedCount} guarded entr${guardedCount === 1 ? "y" : "ies"} deliberately absent on this machine — disclosed, not dangling.`,
      )
    }
  }

  return { findings, disclosures }
}

// ---------------------------------------------------------------------------------------------
// the manifest's own checks — fleet-scope, with no single repo root
// ---------------------------------------------------------------------------------------------

async function checkGuardedWallArtifacts(
  entries: FleetEntry[],
  findings: Finding[],
): Promise<void> {
  for (const entry of entries) {
    if (entry.profile !== "guarded" || !entry.resolvedRoot) continue
    for (const artifact of GUARDED_WALL_ARTIFACTS) {
      if (await pathExists(path.join(entry.resolvedRoot, artifact))) {
        findings.push(
          finding(
            `${FLEET_LENS}/guarded-artifact-in-repo:${entry.name}:${artifact}`,
            "risk",
            `guarded entry \`${entry.name}\` carries ${artifact} inside its worktree`,
            [`${entry.resolvedRoot}/${artifact}`],
            "Agent artifacts for guarded repos live outside the repo by policy — an in-repo copy is one push away from colleagues' eyes and will diverge from the manifest-side truth.",
            `Move it to the manifest's guarded/${entry.name}/ zone and leave a pointer if the harness needs one.`,
          ),
        )
      }
    }
  }
}

async function checkCoverage(
  manifest: FleetManifest,
  findings: Finding[],
  disclosures: string[],
): Promise<void> {
  if (!manifest.guardedHosts.length) {
    disclosures.push(
      "Coverage check skipped — no guardedHosts in the local manifest, so a guarded remote cannot be recognized.",
    )
    return
  }
  if (!manifest.root || !(await isDirectory(manifest.root))) {
    disclosures.push("Coverage check skipped — the fleet root is undeclared or missing.")
    return
  }
  const registered = new Set<string>()
  for (const entry of manifest.entries) {
    if (entry.resolvedRoot) registered.add(await realpathOr(entry.resolvedRoot))
  }
  // An archived entry's checkout is registered too: a record is not an unregistered
  // repository. A guarded archive carries no tracked path (that is the leak rule) — its
  // checkout is mapped in the local file like a live one, so both shapes count.
  for (const entry of manifest.archived) {
    const mapped = manifest.localDirs[entry.name]
    const dir = mapped
      ? path.resolve(manifest.dir, expandTilde(mapped))
      : entry.path
        ? path.resolve(manifest.root ?? manifest.dir, expandTilde(entry.path))
        : undefined
    if (dir) registered.add(await realpathOr(dir))
  }
  registered.add(await realpathOr(manifest.dir))

  const dirents = await fs.readdir(manifest.root, { withFileTypes: true })
  for (const d of dirents) {
    if (!d.isDirectory() || d.name.startsWith(".")) continue
    const dir = path.join(manifest.root, d.name)
    if (registered.has(await realpathOr(dir))) continue
    if (!(await pathExists(path.join(dir, ".git")))) continue
    const remotes = await git(dir, ["config", "--get-regexp", "^remote\\..*\\.url"])
    if (!remotes) continue
    const guardedRemote = manifest.guardedHosts.find((h) => remotes.includes(h))
    if (guardedRemote) {
      findings.push(
        finding(
          `${FLEET_LENS}/unregistered-guarded-remote:${d.name}`,
          "risk",
          `\`${d.name}\` under the fleet root has a guarded remote but is not registered`,
          [`${dir}: remote matches ${guardedRemote}`],
          "The manifest's checks are only as good as its census — an unregistered guarded checkout is guarded material no sweep or manifest check knows exists.",
          "Register it as a guarded entry (opaque alias + local dirs mapping) or move it out of the fleet root.",
        ),
      )
    }
  }
}

async function checkManifestRepoMachinePaths(
  manifest: FleetManifest,
  findings: Finding[],
  disclosures: string[],
): Promise<void> {
  const isRepo = (await git(manifest.dir, ["rev-parse", "--is-inside-work-tree"])) === "true"
  if (!isRepo) {
    disclosures.push(
      "Machine-path check skipped — the manifest directory is not inside a git repository.",
    )
    return
  }
  const files = await gitGrepFiles(manifest.dir, MACHINE_PATH_GREP, "regex")
  if (files === null) {
    disclosures.push(
      "Machine-path check could not run (`git grep` failed) — undetermined, not clean.",
    )
    return
  }
  for (const file of files) {
    findings.push(
      finding(
        `${FLEET_LENS}/machine-path:${file}`,
        "risk",
        `${file} (tracked in the manifest's repo) contains an absolute /Users/ path`,
        [file],
        "The manifest repo is published — a tracked home-directory path ships the machine's identity in it.",
        "Replace with `~` or a relative path; machine paths belong only in gitignored local files.",
      ),
    )
  }
}

async function checkHygieneNeedles(
  manifest: FleetManifest,
  findings: Finding[],
  disclosures: string[],
): Promise<void> {
  const publicEntries = manifest.entries.filter((e) => e.trust === "public-repo" && e.resolvedRoot)
  if (!publicEntries.length) return
  if (!manifest.localPresent) {
    disclosures.push(
      "Private-identifier check skipped — the local manifest (the identifier source) is absent on this machine.",
    )
    return
  }
  const needles = [
    ...new Set(
      [
        ...Object.values(manifest.labels),
        ...Object.values(manifest.localDirs).map((d) => path.basename(expandNeedleDir(d))),
        ...manifest.guardedHosts,
      ].filter((n) => n.length >= 3),
    ),
  ]
  if (!needles.length) {
    disclosures.push(
      "Private-identifier check skipped — the local manifest carries no identifiers.",
    )
    return
  }
  for (const entry of publicEntries) {
    const flagged = new Set<string>()
    for (const needle of needles) {
      const files = await gitGrepFiles(entry.resolvedRoot as string, needle)
      if (files === null) {
        disclosures.push(
          `Private-identifier check could not run in \`${entry.name}\` — undetermined, not clean.`,
        )
        break
      }
      for (const file of files) {
        if (flagged.has(file)) continue
        flagged.add(file)
        // The identifier stays OUT of the id and claim — a dismissed finding's ledger entry lives
        // in the public repo, and must not itself become the leak. Evidence renders locally only.
        findings.push(
          finding(
            `${FLEET_LENS}/hygiene-needle:${entry.name}:${file}`,
            "risk",
            `${file} in public-repo \`${entry.name}\` carries a private identifier from the local manifest`,
            [`${file}: contains "${needle}"`],
            "A public repo that names a private label, guarded directory, or guarded host joins the public and guarded identities for anyone who greps.",
            "Scrub the identifier from the tracked file (rewrite history if it already shipped).",
          ),
        )
      }
    }
  }
}

function expandNeedleDir(dir: string): string {
  // Basenames only — "~/projects/some-guarded-dir" needles as "some-guarded-dir".
  return dir.replace(/\/+$/, "")
}

async function checkGuardedEmails(
  manifest: FleetManifest,
  findings: Finding[],
  disclosures: string[],
): Promise<void> {
  if (!manifest.guardedHosts.length) {
    disclosures.push(
      "Guarded-email check skipped — no guardedHosts in the local manifest, so a guarded domain cannot be recognized.",
    )
    return
  }
  for (const entry of manifest.entries) {
    if (entry.profile !== "personal" || !entry.resolvedRoot) continue
    const emails = await git(entry.resolvedRoot, ["log", "-30", "--format=%ae"])
    if (emails === null) {
      // Not a repo / no commits / git absent — this check did not run. The per-repo audit only
      // discloses git absence when dated artifacts exist, so the manifest check must say so itself.
      disclosures.push(
        `Guarded-email check could not run in \`${entry.name}\` (no readable commit history) — undetermined, not clean.`,
      )
      continue
    }
    const lines = emails.split("\n").filter(Boolean)
    const matched = [
      ...new Set(lines.filter((e) => emailMatchesGuardedHosts(e, manifest.guardedHosts))),
    ]
    if (matched.length) {
      const count = lines.filter((e) => matched.includes(e)).length
      findings.push(
        finding(
          `${FLEET_LENS}/guarded-email:${entry.name}`,
          "risk",
          `recent commits on personal entry \`${entry.name}\` are authored with a guarded-host email`,
          [`${count} of the last ${lines.length} commits: ${matched.join(", ")}`],
          "A guarded email in a personal repo's history ties the two identities together permanently — and silently, since the machine's global git identity is usually the guarded one.",
          "Set the repo-local identity to the personal one and amend the unpushed commits.",
        ),
      )
    }
  }
}

/**
 * Gate drift: what a repo's hooks ARE versus what this etymd would generate for it.
 *
 * A per-repo lens cannot ask this. It can see that a hook exists, but not that a hook exists in
 * every OTHER repo and is missing here — and the missing one is the dangerous case, because a
 * gap is invisible from inside the repo that has it: a repo wired for content screening whose
 * commit-msg hook was never installed has every other gate present and nothing to notice the
 * absent one until someone compares by hand.
 *
 * Expected variation is not drift. A pnpm repo generates `pnpm typecheck` where an npm repo
 * generates `npm run typecheck`, and both are correct — so the comparison regenerates from each
 * repo's OWN facts and config rather than diffing repos against each other. What it reports is
 * a gate the pack would emit here and does not find, or a committed hook whose content no
 * longer matches what its own inputs produce.
 */
async function checkGateDrift(
  manifest: FleetManifest,
  findings: Finding[],
  disclosures: string[],
): Promise<void> {
  const { planWorkflow } = await import("../core/generate.js")
  const { scanProject } = await import("../core/scan.js")
  const { readConfig } = await import("../core/config.js")

  for (const entry of manifest.entries) {
    const root = entry.resolvedRoot
    if (!root || !(await isDirectory(root))) continue
    // Guarded repos are machine-pinned and out of the personal gate model; a fork on husky runs a
    // different hook path entirely, and `git` runs exactly one. Reporting either would be noise
    // that never resolves.
    if (entry.profile === "guarded" || entry.private) continue
    // A declared absence is a state, not a gap. Manifest findings are deliberately not
    // ledger-quietable (docs/decisions.md, D-004), which is right for leak and partition conditions — their only
    // honest resolution is fixing them — but wrong for a repo that legitimately has nothing to
    // gate, or gates itself by hand. Without honoring the declaration, a settled decision is
    // re-reported on every sweep until the whole report is ignored.
    if (entry.gates === "none") {
      disclosures.push(`${entry.name}: gates declared \`none\` — deliberately absent, not missing`)
      continue
    }

    const facts = await scanProject(root)
    if (!facts.git.isRepo) continue
    if (facts.hooks.source === "husky" || facts.hooks.source === "husky-legacy") {
      disclosures.push(
        `${entry.name}: hooks managed by ${facts.hooks.source} — gate drift not comparable against the .githooks pack`,
      )
      continue
    }

    // `explicit` rides along: the drift comparison must honor a tier the repo PINNED exactly as
    // `etymd gates` does, and derive one it did not — one reading of the key in this check and
    // the other in the generator is itself drift (the tier divergence this check used to carry).
    const { config, explicit } = await readConfig(root)
    const planned = (
      await planWorkflow(root, facts, {
        agents: false,
        gates: true,
        gateConfig: config.gates,
        gateFailOnPinned: explicit.gatesFailOn,
      })
    ).filter((f) => f.executable)

    const missing = planned.filter((f) => !f.exists).map((f) => f.path)
    // A file that DIFFERS splits two ways, and the split changes the advice. A gate etymd
    // generated and nobody touched is drift the tool can close by itself. A gate someone edited
    // is a decision, not drift — and telling its owner to "re-run `etymd gates`" points them at a
    // command that will refuse, which is the same dishonesty this sweep exists to catch, one
    // level up. Provably-edited files are disclosed instead; unstamped ones stay in the finding,
    // since "cannot prove it was touched" is not evidence that it was.
    const differing = planned.filter((f) => f.exists && f.differs)
    const stale = differing.filter((f) => f.drift !== "edited").map((f) => f.path)
    const edited = differing.filter((f) => f.drift === "edited").map((f) => f.path)
    if (edited.length) {
      disclosures.push(
        `${entry.name}: ${edited.join(", ")} edited since etymd generated ${edited.length === 1 ? "it" : "them"} — a customisation, not drift; etymd will not overwrite ${edited.length === 1 ? "it" : "them"}`,
      )
    }

    if (missing.length) {
      findings.push(
        finding(
          `${FLEET_LENS}/gate-missing:${entry.name}`,
          "gap",
          `\`${entry.name}\` is missing ${missing.length} gate${missing.length === 1 ? "" : "s"} the pack would install`,
          missing.map((m) => `${entry.name}: no ${m}`),
          "A gate absent in one repo is invisible from inside it — every commit there skips a check its siblings run.",
          "Run `etymd gates` in that repo.",
        ),
      )
    }
    if (stale.length) {
      findings.push(
        finding(
          `${FLEET_LENS}/gate-stale:${entry.name}`,
          "polish",
          `\`${entry.name}\` has ${stale.length} gate${stale.length === 1 ? "" : "s"} that differ from what its own inputs generate`,
          stale.map((s) => `${entry.name}: ${s}`),
          "An outdated hook drifts from the pack silently — the repo believes it runs checks the file no longer contains.",
          "Re-run `etymd gates` in that repo — it regenerates a gate it provably wrote and asks before touching anything else.",
        ),
      )
    }
  }
}

/**
 * The pointer contract (`checkClaudePointer`, the one definition) must hold in every resolved
 * repo, or the repo believes every agent reads a contract Claude Code never receives. A
 * CLAUDE.md that does not import AGENTS.md — or a bare CLAUDE.local.md beside the contract —
 * hides it on every version (risk); a bare AGENTS.md
 * hides it only from a Claude Code older than the fallback (gap); a version that could not be
 * established is disclosed, never counted as clean. Runs on every profile: guarded worktrees
 * are read here, never written. Not exempted by `contract.placement: "none"` — that declares
 * instruction files legitimately ABSENT, not present-but-invisible to a reader.
 */
async function checkClaudePointers(
  manifest: FleetManifest,
  findings: Finding[],
  disclosures: string[],
): Promise<void> {
  for (const entry of manifest.entries) {
    const root = entry.resolvedRoot
    if (!root || !(await isDirectory(root))) continue
    const check = await checkClaudePointer(root)
    if (check.ok) continue
    if (check.kind === "undetermined") {
      // A check that cannot run says so — undetermined, not clean.
      disclosures.push(
        `${entry.name}: ${check.detail}. Pin \`ETYMD_CLAUDE_VERSION\` (X.Y.Z, or "none") to make the check exact.`,
      )
      continue
    }
    findings.push(
      check.kind === "no-import"
        ? finding(
            `${FLEET_LENS}/claude-pointer-missing:${entry.name}`,
            "risk",
            `\`${entry.name}\` has a CLAUDE.md or CLAUDE.local.md that hides its AGENTS.md`,
            [`${entry.name}: ${check.detail}`],
            "Claude Code reads CLAUDE.md files — a CLAUDE.local.md counts — and falls back to AGENTS.md only when none does. A CLAUDE.md without the import, or a bare CLAUDE.local.md, shadows AGENTS.md, so the contract looks universal from inside the repo while Claude Code never receives it.",
            "Add a full-line `@AGENTS.md` import to that CLAUDE.md, symlink either file to the other, or delete the CLAUDE.md if AGENTS.md is the whole contract. To keep a CLAUDE.local.md and still have AGENTS.md read, set Claude Code's Project instructions to `claude-md-and-agents-md`, or carry `@AGENTS.md` from a CLAUDE.md beside it.",
          )
        : finding(
            `${FLEET_LENS}/claude-pointer-missing:${entry.name}`,
            "gap",
            `\`${entry.name}\` relies on the AGENTS.md fallback, which the installed Claude Code predates`,
            [`${entry.name}: ${check.detail}`],
            `Claude Code reads AGENTS.md on its own only from ${CLAUDE_AGENTS_FALLBACK_VERSION}; older releases load CLAUDE.md alone, so this repo's contract is invisible to them.`,
            "Update Claude Code, or create a CLAUDE.md beside AGENTS.md whose only import line is `@AGENTS.md`.",
          ),
    )
  }
}

/** All of the manifest's own checks. Each check that cannot run says so — undetermined, not clean. */
export async function collectWallFindings(
  manifest: FleetManifest,
): Promise<{ findings: Finding[]; disclosures: string[] }> {
  const findings: Finding[] = []
  const disclosures: string[] = archivedDisclosure(manifest)
  await checkGuardedWallArtifacts(manifest.entries, findings)
  await checkCoverage(manifest, findings, disclosures)
  await checkManifestRepoMachinePaths(manifest, findings, disclosures)
  await checkHygieneNeedles(manifest, findings, disclosures)
  await checkGuardedEmails(manifest, findings, disclosures)
  await checkGateDrift(manifest, findings, disclosures)
  await checkClaudePointers(manifest, findings, disclosures)
  return { findings, disclosures }
}

// ---------------------------------------------------------------------------------------------
// the sweep
// ---------------------------------------------------------------------------------------------

function stateAgeDays(facts: import("../core/types.js").ProjectFacts): number | null {
  const freshness = facts.freshness
  if (!freshness?.repoLastCommit) return null
  const stateIds = new Set(
    facts.artifacts.filter((a) => a.kind === "state" && a.exists).map((a) => a.id),
  )
  const dated = freshness.artifacts.filter((f) => stateIds.has(f.artifactId))
  if (!dated.length) return null
  const repoAt = Date.parse(freshness.repoLastCommit)
  return Math.max(
    0,
    ...dated.map((f) =>
      // A dirty artifact is treated fresh-now (the refresh is on disk, uncommitted) — the row
      // must agree with the lens, which discloses instead of flagging it.
      f.commitsSince && !f.dirty ? Math.floor((repoAt - Date.parse(f.lastCommit)) / 86_400_000) : 0,
    ),
  )
}

async function sweepEntry(
  manifest: FleetManifest,
  entry: FleetEntry,
  opts: FleetSweepOptions,
): Promise<FleetProjectSweep> {
  const project: FleetProjectSweep = {
    name: entry.name,
    profile: entry.profile,
    kind: entry.kind,
    resolvedRoot: entry.resolvedRoot,
    unresolved: entry.unresolved,
    staleAfterDays: entry.staleAfterDays ?? DEFAULT_CONFIG.state.staleAfterDays,
    stateAgeDays: null,
    counts: { risk: 0, gap: 0, polish: 0 },
    findings: [],
    disclosures: [],
    couldNotRun: [],
  }
  const root = entry.resolvedRoot
  if (!root) {
    project.disclosures.push(`not audited: ${entry.unresolved ?? "unresolved"}`)
    return project
  }
  if (!(await isDirectory(root))) {
    project.unresolved = `resolved directory does not exist: ${root}`
    project.disclosures.push(`not audited: ${project.unresolved} — \`etymd fleet check\` names it`)
    return project
  }

  let upstreamRemote: string | undefined
  if (entry.upstream) {
    const url = await git(root, ["remote", "get-url", entry.upstream])
    // A remote that is configured but never fetched has zero refs/remotes/<name>/* refs, so
    // `--not --remotes=<name>` excludes nothing — the full clock silently applies. Verify refs
    // exist, or the fork-clock disclosure would be a lie about the clock actually used.
    const refs =
      url !== null
        ? await git(root, ["for-each-ref", "--count=1", `refs/remotes/${entry.upstream}`])
        : null
    if (url !== null && refs) {
      upstreamRemote = entry.upstream
      project.disclosures.push(
        `freshness measured on fork-authored commits only (\`--not --remotes=${entry.upstream}\`)`,
      )
    } else if (url !== null) {
      project.disclosures.push(
        `upstream remote \`${entry.upstream}\` has no fetched refs — freshness measured on all commits`,
      )
    } else {
      project.disclosures.push(
        `upstream remote \`${entry.upstream}\` not found — freshness measured on all commits`,
      )
    }
  }

  const guarded = entry.profile === "guarded"
  // Persistence rules, pinned by test: a guarded WORKTREE is never written under any flag — its
  // ledger lives at the manifest's guarded/<name>/. A personal repo persists only when it already
  // opted in (.etymd exists) AND --persist-ledgers was passed; the sweep never creates .etymd.
  const optedIn = !guarded && (await pathExists(path.join(root, ETYMD_DIR)))
  const result = await runAudit(root, {
    kind: opts.kind,
    persistLedger: !guarded && opts.persistLedgers === true && optedIn,
    readOnlyRoot: guarded,
    ledgerRoot: guarded ? guardedPersistenceRoot(manifest, entry.name) : undefined,
    stateBudgets: stateBudgetsFor(entry),
    upstreamRemote,
    siblingNames: manifest.entries.filter((e) => e.name !== entry.name).map((e) => e.name),
  })

  project.findings = result.findings
  // A lens that examined nothing files no finding, so findings alone cannot show it. The sweep
  // keeps it per member — for the report's last lines and the `--fail-on` gate (D-018) — through
  // the audit's own predicate, never a second reading of `skipped`.
  project.couldNotRun = lensesThatCouldNotRun(result.reports).map(({ lens, title, reason }) => ({
    lens,
    title,
    reason,
  }))
  if (entry.contract.placement === "none") {
    // The repo-local lens can't see the registry's declaration that instruction files are
    // legitimately absent here — the fleet view honors it, or every sweep re-reports a decision.
    project.findings = project.findings.filter((f) => !f.id.endsWith("/no-contract"))
  }
  // A declared milestones file is a claim the fleet board consumes verbatim, so it is held to
  // its shape here — not existence-checked only like the other contract overrides. Absent and
  // malformed are both findings: an empty board row is a plan nobody can read.
  const milestonesFile = entry.contract.milestones
  if (milestonesFile && milestonesFile !== "none") {
    const text = await readText(path.join(root, milestonesFile))
    if (text === null) {
      project.findings.push(
        finding(
          `${FLEET_LENS}/milestones-missing:${entry.name}`,
          "gap",
          `\`${entry.name}\` declares milestones at \`${milestonesFile}\` and the file is absent`,
          [
            `${path.basename(manifest.manifestPath)}: ${entry.name}.contract.milestones = ${milestonesFile}`,
          ],
          "The fleet board rolls every project's plan up from this file; a declared file that is absent is a row the board cannot fill.",
          'Create it (heading `# Milestones`, then the standard table), or declare `milestones: "none"` if this project deliberately carries no plan.',
        ),
      )
    } else {
      const doc = parseMilestones(text)
      doc.problems.forEach((problem, i) => {
        project.findings.push(
          finding(
            `${FLEET_LENS}/milestones-shape:${entry.name}:${i + 1}`,
            "gap",
            `\`${entry.name}\` ${milestonesFile}: ${problem}`,
            [`${milestonesFile}`],
            "A milestones file the board cannot parse is a plan the fleet cannot see.",
            `Fix the table to the standard shape: \`| ${MILESTONE_COLUMNS.join(" | ")} |\`.`,
          ),
        )
      })
    }
  }
  for (const f of project.findings) project.counts[f.tier] += 1
  project.stateAgeDays = stateAgeDays(result.facts)
  // The row's denominator must be the threshold the audit ACTUALLY applied — repo config plus
  // the registry overlay — or the summary contradicts the findings it summarizes.
  project.staleAfterDays = result.config.config.state.staleAfterDays

  for (const [key, value] of Object.entries(entry.contract)) {
    // `milestones` is shape-checked above, so the "existence-checked only" note would be a lie.
    if (key === "placement" || key === "milestones" || !value) continue
    const exists = await pathExists(path.join(root, value.replace(/#.*$/, "")))
    project.disclosures.push(
      `contract override \`${key}: ${value}\` — registered, existence-checked only (${exists ? "present" : "MISSING"})`,
    )
  }
  if (entry.contract.placement === "none") {
    project.disclosures.push("contract placement \`none\` — legitimately absent, by declaration")
  }
  return project
}

/**
 * The fleet sweep: one read-only audit per resolved entry + the manifest's own checks.
 * Invariants (each pinned by test): never creates `.etymd` anywhere; never writes into a guarded
 * worktree regardless of flags or a stray `.etymd` there; unresolvable entries land in
 * `outOfScope` with a disclosure, never a silent skip.
 */
export async function sweepFleet(
  manifest: FleetManifest,
  opts: FleetSweepOptions = {},
): Promise<FleetSweepResult> {
  let entries = manifest.entries
  if (opts.only?.length) {
    const known = new Set(entries.map((e) => e.name))
    const archivedNames = new Set(manifest.archived.map((e) => e.name))
    const asked = opts.only.filter((n) => archivedNames.has(n))
    if (asked.length) {
      throw new Error(
        `--only names archived entries: ${asked.join(", ")} — an archived entry is a record and is not swept; remove \`archived\` from the manifest to sweep it`,
      )
    }
    const unknown = opts.only.filter((n) => !known.has(n))
    if (unknown.length) {
      throw new Error(
        `--only names not in the manifest: ${unknown.join(", ")} — run \`etymd fleet check\``,
      )
    }
    const wanted = new Set(opts.only)
    entries = entries.filter((e) => wanted.has(e.name))
  }
  if (opts.profile) entries = entries.filter((e) => e.profile === opts.profile)

  const projects: FleetProjectSweep[] = []
  for (const entry of entries) {
    projects.push(await sweepEntry(manifest, entry, opts))
  }

  const wall = await collectWallFindings(manifest)
  // Guarded findings are ledger-dismissible at the guarded persistence root; the sweep must honor
  // those resolutions even though it never persists (visibleFindings inside runAudit already
  // filtered per entry via ledgerRoot). Manifest findings are deliberately not quietable —
  // they name leak/partition conditions whose only honest resolution is fixing them.

  return {
    schema: FLEET_JSON_SCHEMA,
    manifest: manifest.manifestPath,
    sweptAt: new Date().toISOString(),
    projects,
    wall: wall.findings,
    wallDisclosures: wall.disclosures,
    outOfScope: projects.filter((p) => !p.resolvedRoot || p.unresolved).map((p) => p.name),
    problems: manifest.problems.map((p) => `${p.file}: ${p.detail}`),
    archived: manifest.archived.map((e) => e.name),
    recurringClasses: recurringClasses(projects),
  }
}

// ---------------------------------------------------------------------------------------------
// fleet dismiss / accept
// ---------------------------------------------------------------------------------------------

/**
 * Resolve where a named entry's findings persist, honoring the profile split: personal entries own
 * their repo's `.etymd`; guarded entries persist beside the manifest under `guarded/<name>/`,
 * and their worktree is never touched.
 */
export async function fleetLedgerTarget(
  manifest: FleetManifest,
  name: string,
): Promise<{ entry: FleetEntry; auditRoot: string; ledgerRoot: string; guarded: boolean }> {
  const entry = manifest.entries.find((e) => e.name === name)
  if (!entry && manifest.archived.some((e) => e.name === name)) {
    throw new Error(
      `\`${name}\` is archived in ${path.basename(manifest.manifestPath)} — a record, not audited; its ledger is left as it was`,
    )
  }
  if (!entry) {
    throw new Error(
      `no entry \`${name}\` in ${path.basename(manifest.manifestPath)} — registered names: ${manifest.entries
        .map((e) => e.name)
        .join(", ")}`,
    )
  }
  if (!entry.resolvedRoot) {
    throw new Error(`\`${name}\` does not resolve on this machine: ${entry.unresolved}`)
  }
  const guarded = entry.profile === "guarded"
  return {
    entry,
    auditRoot: entry.resolvedRoot,
    ledgerRoot: guarded ? guardedPersistenceRoot(manifest, name) : entry.resolvedRoot,
    guarded,
  }
}

/**
 * Make sure `id` is recorded in the entry's ledger, running one persisting single-repo audit
 * when it is not (guarded: audit read-only, ledger persisted beside the manifest). Returns false when the
 * id is still unknown after the audit.
 */
export async function ensureFindingRecorded(
  manifest: FleetManifest,
  name: string,
  id: string,
): Promise<{ ledgerRoot: string; recorded: boolean }> {
  const target = await fleetLedgerTarget(manifest, name)
  const has = async () => (await readLedger(target.ledgerRoot)).entries.some((e) => e.id === id)
  if (await has()) return { ledgerRoot: target.ledgerRoot, recorded: true }

  await runAudit(target.auditRoot, {
    persistLedger: true,
    readOnlyRoot: target.guarded,
    ledgerRoot: target.guarded ? target.ledgerRoot : undefined,
    stateBudgets: stateBudgetsFor(target.entry),
  })
  return { ledgerRoot: target.ledgerRoot, recorded: await has() }
}
