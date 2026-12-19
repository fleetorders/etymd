// Programmatic surface — the deterministic core + the truth engine, usable without the CLI.
export { scanProject } from "./core/scan.js"
export { measureContext, EXTRACTION_THRESHOLD, isAlwaysAppliedCursorRule } from "./core/context.js"
export { planWorkflow } from "./core/generate.js"
export { applyFiles } from "./core/apply.js"
export {
  readCachedFacts,
  writeCachedFacts,
  readBaseline,
  writeBaseline,
  deriveProfile,
  cacheFactsPath,
  baselinePath,
  withoutMachinePath,
  baselineCarriesMachinePath,
  type Baseline,
} from "./core/facts.js"
export {
  readConfig,
  configPath,
  CONFIG_FILE,
  DEFAULT_CONFIG,
  type EtymdConfig,
  type LoadedConfig,
  type InstructionScope,
  type ContextBudgets,
  type StateBudgets,
} from "./core/config.js"
export { runAudit, LENSES, type AuditResult, type AuditOptions } from "./engine/run.js"
export {
  loadFleetManifest,
  expandTilde,
  type FleetManifest,
  type FleetEntry,
  type FleetContract,
  type FleetProfile,
  type ManifestProblem,
} from "./core/fleet.js"
export {
  sweepFleet,
  checkManifest,
  collectWallFindings,
  guardedPersistenceRoot,
  FLEET_LENS,
  FLEET_JSON_SCHEMA,
  type FleetSweepResult,
  type FleetSweepOptions,
  type FleetProjectSweep,
} from "./engine/fleet.js"
export {
  parseRubric,
  buildProposals,
  RUBRIC_CRITERIA,
  PROPOSAL_SCHEMA,
  type Rubric,
  type RubricLine,
  type RubricCriterion,
  type Proposal,
  type ProposeResult,
} from "./engine/propose.js"
export {
  rankFindings,
  type Finding,
  type Lens,
  type LensReport,
  type WorkflowProfile,
} from "./engine/finding.js"
export {
  readLedger,
  writeLedger,
  reconcileLedger,
  LEDGER_FORMAT,
  type Ledger,
  type LedgerEntry,
  type LedgerDiff,
  type LedgerFormat,
} from "./engine/ledger.js"
export { instructionTruthLens } from "./lenses/instruction-truth/lens.js"
export {
  buildTruthEnv,
  checkTextClaims,
  checkDocRefs,
  checkDecisionRefs,
  loadDecisionLedger,
  emptyCounters,
  type TruthEnv,
  type ClaimCounters,
  type ClaimText,
  type ExaminedClaim,
  type TextClaimsOptions,
  type TextClaimsResult,
  type RefsResult,
  type DecisionLedger,
  type DecisionRefsOptions,
} from "./lenses/instruction-truth/checks.js"
export {
  runPremise,
  promoteBareTokens,
  renderBrief,
  PREMISE_LENS,
  PREMISE_BRIEF_FILE,
  type PremiseResult,
  type PremiseOptions,
  type PremiseEntity,
  type PromotionContext,
  type PromotionSkips,
  type PromotedText,
} from "./engine/premise.js"
export {
  extractCommandClaims,
  extractPathClaims,
  listInstructionFiles,
  type PathClaims,
  type InstructionFileSet,
} from "./lenses/instruction-truth/claims.js"
export { contextEconomyLens, TOTAL_BUDGET_WORDS } from "./lenses/context-economy.js"
export { stateFreshnessLens, DECISIONS_FORMAT_MARKER } from "./lenses/state-freshness.js"
export {
  buildGateInventory,
  type GateInventory,
  type GateTool,
} from "./lenses/gate-integrity/inventory.js"
export { gateIntegrityLens } from "./lenses/gate-integrity/lens.js"
export { PACK_VERSION } from "./pack/version.js"
export { VERSION, NAME } from "./version.js"

export type {
  ProjectFacts,
  ContextBudget,
  ContextFile,
  DiscoveredCommands,
  DetectedArtifact,
  ArtifactFreshness,
  FreshnessFacts,
  HookFacts,
  PackageManager,
  WorkspaceKind,
} from "./core/types.js"
export type { GeneratedFile, PlanOptions } from "./core/generate.js"
export type { ApplyResult } from "./core/apply.js"
