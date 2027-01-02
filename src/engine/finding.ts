// The one Finding schema every analysis surface reports through. doctor and audit both speak
// this shape so the ledger, ranking, and JSON output stay machine-stable across lenses.

export type FindingTier = "risk" | "gap" | "polish"
export type Effort = "S" | "M" | "L"
export type Confidence = "high" | "medium" | "low"

export interface Finding {
  /** Stable across runs: `<lens>/<slug>` — the ledger keys on this. */
  id: string
  lens: string
  tier: FindingTier
  /**
   * Whether this finding is an objective truth (the repo is lying) or an improvement opinion
   * (something worth doing). Lives ON THE FINDING, not the lens: a lens can emit both kinds —
   * gate-integrity is an improvement lens, but "hooks-not-wired" is an objective truth a `doctor`
   * run must not skip. Defaulted from the lens kind when a finding does not set its own.
   */
  kind?: LensKind
  /** One sentence: what is wrong / missing. */
  claim: string
  /** File paths, job names, or metrics that ground the claim. Never empty. */
  evidence: string[]
  /** The records the claim was verified against — for a dead decision ref, the decisions
   *  files actually searched. Carried into the ledger so the artefact names its own scope:
   *  the claim is about this repo's record and nothing wider. */
  checkedAgainst?: string[]
  /** The concrete cost of NOT acting. */
  why: string
  /** What to do about it (may name a etymd command as the fix). */
  action?: string
  effort: Effort
  confidence: Confidence
}

export type LensKind = "truth" | "improvement"

export type LensStatus = "ran" | "skipped"

export interface LensReport {
  lens: string
  version: string
  title: string
  kind: LensKind
  status: LensStatus
  /** Honest coverage: why the lens could not run, or what it could not see. */
  reason?: string
  /** Partial-visibility disclosures (e.g. "3 CI jobs inherited from an unseen template"). */
  disclosures: string[]
  findings: Finding[]
  /**
   * Files this run deliberately did not examine (config exclusions). Their absence from
   * `findings` means "unexamined", never "fixed" — the ledger must not resolve them.
   */
  outOfScope?: string[]
}

export interface LensContext {
  root: string
  facts: import("../core/types.js").ProjectFacts
  profile: WorkflowProfile
  /** The committed, approved reckoning — what truth lenses measure drift against. */
  baseline: import("../core/facts.js").Baseline | null
  /** The repo's optional `.etymd/config.json` (scope + budgets); defaults when absent. */
  config?: import("../core/config.js").LoadedConfig
  /**
   * The remote this repository forks, when the caller declared one. Lines whose last commit is
   * reachable from it were written upstream — the fork inherited them and does not answer for them.
   */
  upstreamRemote?: string
  /**
   * Names of the other repositories audited alongside this one (a fleet sweep). A path a comment
   * writes directly after one of these names is that repository's path, not this one's.
   */
  siblingNames?: string[]
}

/** Solo vs team changes what counts as a gap (state docs and session archives are solo ritual). */
export type WorkflowProfile = "solo" | "team"

export interface Lens {
  id: string
  version: string
  title: string
  kind: LensKind
  run(ctx: LensContext): Promise<LensReport>
}

const TIER_ORDER: Record<FindingTier, number> = { risk: 0, gap: 1, polish: 2 }
const EFFORT_ORDER: Record<Effort, number> = { S: 0, M: 1, L: 2 }

/**
 * Validate a `--fail-on` tier at the edge. A typo must fail loudly — an unknown tier silently
 * comparing as "never" would disable the CI gate while looking armed.
 */
export function parseFailOnTier(value: string): FindingTier {
  if (value === "risk" || value === "gap" || value === "polish") return value
  throw new Error(`--fail-on must be risk|gap|polish, got \`${value}\``)
}

/** True when any finding sits at or above the tier — the shared `--fail-on` gate predicate. */
export function meetsFailOn(findings: Finding[], failOn: FindingTier): boolean {
  const threshold = TIER_ORDER[failOn]
  return findings.some((f) => TIER_ORDER[f.tier] <= threshold)
}

/** The lenses that could not run — a `skipped` report IS that, in the engine's own words.
 *
 * Every other way a lens comes back short is a `ran` report that says what it could not see (no
 * lockfile, a truncated listing). `skipped` is reserved for a lens that examined NOTHING because
 * what it needed could not be had — a listing that failed, a read that threw — so its absence
 * from `findings` means "unexamined", and a gate that reads findings alone passes over it:
 * "no findings" is exactly what an unchecked tree looks like. */
export function lensesThatCouldNotRun(reports: LensReport[]): LensReport[] {
  return reports.filter((r) => r.status === "skipped")
}

/** Canonical ranking: severity first, then cheapest wins inside a tier. */
export function rankFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || EFFORT_ORDER[a.effort] - EFFORT_ORDER[b.effort],
  )
}
