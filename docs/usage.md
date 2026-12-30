# etymd — usage guide

A deeper walkthrough than the README. Every command is read-only unless it says it writes. The
writes are: the `.etymd` cache/baseline/ledger, the files you approve in `init`/`gates`, the
briefing `brief` emits, the brief `premise` writes where `.etymd/` already exists, and the
decision blocks `audit --fix` moves into id order. Probing a repo that never opted in
(`audit --no-ledger --read-only-root`) leaves zero trace.

## Global options

- `--cwd <dir>` — operate on another project directory (default: current directory).
- `-v, --version`, `-h, --help`.

## The `.etymd` directory — two lifecycles

| Path                   | Lifecycle                            | Role                                                                                                                     |
| ---------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `.etymd/cache/`        | **gitignored** (init adds the entry) | transient scan cache, re-derivable                                                                                       |
| `.etymd/baseline.json` | **committed**                        | the approved reckoning drift is measured against                                                                         |
| `.etymd/ledger.json`   | **committed**                        | the findings memory: statuses, diffs, dismissals — self-describing (`format` names the row grammar and the closing rule) |
| `.etymd/config.json`   | **committed**, optional              | audit scope (include/exclude) + context budgets, see docs/configuration.md                                               |

## `etymd audit` — the command

Verifies every instruction claim against the repo and reports through one finding schema — claim ·
evidence (file/job) · why it matters · action · effort (S/M/L) · confidence — ranked **risk → gap
→ polish**, cheapest first. The report opens with **lens coverage**: what ran, what found nothing,
what could not run and why, plus honesty disclosures (unreadable org-template CI includes;
`allow_failure` jobs counted as advisory; skipped heuristics).

Findings reconcile against the **committed ledger**: the diff shows new / still-open / resolved /
**regressed**, and a finding dismissed with a reason never resurfaces. A partial run (`--lens`,
`--truth`) never marks unexamined findings resolved. Every write stamps a `format`
self-description into the file — schema version, id grammar, tier vocabulary, and the closing
rule (a row is `done` when a re-run no longer observes its claim) — so a repo that commits the
ledger needs no beside-it README to explain it.

Flags: `--lens <id>` · `--truth` (doctor subset) · `--json` (machine-stable) · `--no-ledger`
(skip the ledger write) · `--read-only-root` (write nothing into the audited tree, not even the
scan cache where `.etymd` exists — the flag a throwaway checkout wants) ·
`--fix` (apply the mechanical fixes etymd owns: a decisions file whose `## D-NNN`
blocks landed out of append order is rewritten with whole blocks moved into id order — no word
and no id changed, each move reported; the audit then re-runs on the fixed files. A non-decision
`##` section between D-entries makes the reorder refuse and say why) ·
`--fail-on <risk|gap|polish>` (exit non-zero at/above the tier, or when a lens could not run —
the CI gate) ·
`--upstream <remote>` (this repo is a fork of that remote: freshness counts fork-authored commits
only, and a source comment last written by one of the remote's commits is not checked, because
the fork inherited it; run `git fetch <remote>` first, an unfetched remote is disclosed and
ignored).

### The lenses

**`instruction-truth`** (truth) — over AGENTS.md, CLAUDE.md, GEMINI.md, Copilot instructions,
`.cursorrules`, `.cursor/rules/*`, `.clinerules`, `.claude/skills/*/SKILL.md`:

- **Command claims**: `pnpm X` / `yarn X` / `npm run X` / `npm test` references must name a real
  script. Package-manager built-ins are ignored; workspace-filtered invocations
  (`pnpm --filter …`) are skipped and counted in the disclosure.
- **Path claims**: single-token repo-relative references must exist. Conservative by design —
  absolute paths, globs, URLs, `@scope/pkg` specs, `$param` route segments are skipped; capped
  per file; every skip class disclosed.
- **Package-manager consistency**: a file repeatedly commanding a different PM than the lockfile's
  is flagged.
- **Cross-references**: mentions of AGENTS.md / CLAUDE.md / PROJECT_CONTEXT.md / GEMINI.md must
  resolve to real files.
- **Baseline drift**: role commands (test/lint/typecheck/format/build), artifacts, and top-level
  dirs that existed at the approved baseline and are now gone; the always-loaded instruction
  footprint's growth since approval is shown too, once the baseline records it.

**`gate-integrity`** — the CI ↔ local gate inventory (GitLab incl. `extends`/`!reference`/local
includes/script-less jobs, GitHub workflows, husky modern + v3-legacy, lint-staged, `.githooks`),
three gap classes: **CI-only** (shift-left — `etymd gates` is the paired fix), **local-only**
(bypass — suppressed when unreadable inherited templates might run the check), **latent**
(coverage collected but no local threshold — server-side Sonar gates are named as living on the
server; commitlint installed but unwired).

**`state-freshness`** (truth) — the "this describes now" layer (`PROJECT_CONTEXT.md`,
`DECISIONS.md`, `docs/adr/`, `docs/decisions/`, `NNNN-*.md` under `docs/`), judged by git
committer dates only, never mtime:

- **Relative staleness**: a state doc is flagged only when the repo moved past it
  (`staleAfterDays`, default 30; 3x escalates to risk) — a dormant repo's old state is current,
  and a tracked file with uncommitted edits is treated fresh-now with a disclosure.
- **Char budget**: state docs over 9,500 chars (some agent harnesses truncate a loaded file near 10,000 characters).
  Override both under `state` in `.etymd/config.json`.
- **Decisions format checks** (`Scope:` presence, past `Revisit:` dates): opt in by adding the
  literal marker `<!-- decisions-format: 1 -->` anywhere in the decisions file — forward-only,
  never retroactive. Duplicate / out-of-order `D-NNN` ids are flagged with a rename action even
  without the marker. Decisions artifacts are exempt from age — old decisions are history.
- **Your own required fields**: append them to the marker —
  `<!-- decisions-format: 1 fields=Owner,Rollback -->` — and every entry must carry each one
  (`Owner:` or `**Owner:**` both count). Names may use letters, digits, spaces, `-` and `_`;
  anything else is disclosed and skipped, as is a redeclared `Scope`. Etymd holds no opinion
  about which fields are worth requiring: it checks presence of what you declared, nothing more.
  Enforcement is every-entry rather than keyword-triggered, so no entry is exempted by how its
  prose happens to read. A marker without `fields=` behaves exactly as it always has.

**`context-economy`** — the always-loaded footprint as findings: any single file ≥ 4000 words,
total ≥ 8000 words (defaults; override under `context` in `.etymd/config.json`). Only genuinely
`alwaysApply` Cursor rules count. The footprint is also recorded in the committed baseline, and
each audit discloses its move since approval — growth stays visible even while under budget,
which a static threshold alone never shows; a baseline approved by an older etymd predates the
measurement and says so.

**`comment-truth`** (truth) — the same four claim checks (command, path, doc-reference,
decision id) over comments in tracked source files, extracted per language (JS/TS, C-family,
shell/Python/Ruby-style `#`, CSS, markup, SQL) with a string-aware scanner — string content is
never read as a comment. Findings name the file and line. Comments are prose, so bare mentions are
promoted with the premise surface's stricter rules; test/fixture/vendor files and
mixed-language templates (`.vue`/`.svelte`/`.astro`) are skipped, counted, and disclosed, and
skipped files are held out of scope so the ledger never reads them as fixed.

**`pin-integrity`** (truth) — dependency pins judged by lockfile arithmetic alone: an
`overrides` / `resolutions` / `pnpm.overrides` entry whose package nothing in the lock (or any
manifest, workspace included) requests any more, and a `patchedDependencies` target the lock no
longer carries at the named version (either key direction; `pnpm-workspace.yaml` too). No
registry, no network, no tool run; unverifiable shapes (no lockfile, nested-path override keys,
range selectors — verified by name only) are disclosed, never flagged.

## `etymd premise` — is this the right task?

The task you are about to hand an agent is an instruction too. `etymd premise "<task>"` (or
`--file <path>` for a plan, an issue, a prompt; `--file -` reads stdin) checks what the task
**names** against the repo with the same rules instruction files get, then writes a **brief**
handing the agent the premises only it can verify:

1. the named things are the ones _meant_ (a file that exists can still be the wrong file);
2. the mechanism the task assumes is working (run it once);
3. the state the task assumes holds (read it).

What counts as a claim in prose — precision over recall, as everywhere else: a path with a
directory and a recognized extension (`src/legacy/foo.test.ts`); a directory written with a
trailing slash whose first segment exists here (`src/legacy/`); a script in the `run` form
(`npm run lint`, `pnpm run build` …) or the `npm test` / `npm start` shorthands; well-known docs
(`AGENTS.md`); `D-NNN` decision ids. Anything you backtick is read exactly as an instruction file
would be. A bare `pnpm X` in a sentence, a scheme-less URL (`github.com/…`), a slash-joined phrase
(`input/output/`) and a bare file name (`config.ts`) are prose — each class is counted and
disclosed, never flagged; backtick one to have it checked.

A task routinely quotes other people's trees, so for the task surface a path is only accused of
missing when it is plausibly repo-relative: the mention carries no namespace prefix (`app:`,
`lib:`, a short name for another repo — another repo's tree, skipped and disclosed), and the path's first
segment starts where a directory of this repo does. A path that starts elsewhere is outside this
repo — reported as unverifiable, never as a missing file here.

Tiers: a missing path the task is _about_ is **risk** (the task would solve the wrong problem
precisely), a dead script is **risk**, a dead doc or decision reference is **gap**.

Writes: `.etymd/premise-brief.md`, only where `.etymd/` already exists; otherwise the brief is
printed and nothing is written. The file is left untracked, like `brief.md` — commit it or ignore
it as you prefer. No ledger — task findings are not remembered between runs.

Flags: `--file <path>` (`-` = stdin) · `--json` (schema `premise/1`) · `--no-brief` ·
`--fail-on <tier>`.

## `etymd init` — onboarding

Reckon → confirm the workflow profile (solo/team, detected from recent commit authors) → scaffold
a minimal AGENTS.md **only if none exists**, with its `CLAUDE.md` pointer **only where the local
reader needs one** (Claude Code before 2.1.277 loads only `CLAUDE.md`; later versions read
`AGENTS.md` themselves, and a machine with no Claude Code has no reader to serve — on both the
pointer is skipped and init says so) → offer local gates **only if no hook
system exists** → write the **committed baseline** + gitignore the cache. Never overwrites
anything. `-y` accepts defaults.

The scaffold contains only what the scan can assert truthfully (stack, Done=, commands, an
advisory map with its re-verify command) plus clearly marked slots — `etymd brief` hands your
in-repo agent a grounded briefing to complete the semantic layer, and `etymd audit` then holds
the result to account.

## The rest

- **`etymd doctor`** — alias for `audit --truth`.
- **`etymd context`** — the per-file economy view of the same data the lens uses.
- **`etymd gates`** — tracked `.githooks/` + `core.hooksPath`; the pre-push gate is built from
  your own detected check commands, and a writing command (`--write`/`--fix`/codegen) can never
  enter it. Warns before taking over from husky/custom hooks; never silently replaces a
  hand-edited hook.
- **`etymd scan`** — the deterministic reckoning (package manager, workspace, script
  classification, hooks incl. husky v3, CI, instruction artifacts, layout). `--json`.
- **`etymd brief`** — writes `.etymd/brief.md` (or `--human` for onboarding people).
- **`etymd approve`** — the non-interactive baseline refresh: re-reckon and restamp
  `.etymd/baseline.json` after intentional structural changes, without the `init` dialogue.
- **`etymd ledger`** — print the findings memory: every tracked finding with its status
  (open / accepted / done / dismissed / regressed) and first/last-seen history.
- **`etymd dismiss <id> --reason <text>`** — record that a finding is noise or a deliberate
  choice; it stays out of reports unless it regresses. The reason is kept in the ledger.
- **`etymd accept <id>`** — acknowledge a finding as accepted reality (e.g. a known trade-off);
  visible in the ledger, out of the report.

## `etymd fleet` — the truth guard across your repositories

One manifest, `registry.json`, registers every repo you work in (format in
[the fleet manifest](https://github.com/fleetorders/etymd/blob/main/docs/fleet.md); design in
[the design record](https://github.com/fleetorders/etymd/blob/main/docs/decisions.md), D-004).
The registry and fleet `--json` schemas may still change before 1.0. The sweep runs a read-only
audit per resolved entry and checks the manifest itself plus its own entries.

```bash
cd ~/projects/my-fleet-hub            # the dir holding registry.json …
etymd fleet                            # … or: etymd fleet --manifest path/to/registry.json
```

The report is one line per project — `name · state-age/staleAfterDays · open counts by tier ·
Δ vs last sweep` — with detail blocks only for new or risk findings. The delta baseline lives in
`last.fleet.json` beside the manifest (local-only: gitignore `*.fleet.json`); a filtered sweep
(`--only`, `--profile`, `--truth`) reports but never moves the baseline.

Flags: `--only <names…>` · `--profile <personal|guarded>` · `--truth` · `--persist-ledgers` ·
`--json` (schema `fleet-experimental-0.2`) · `--fail-on <tier>`. `--manifest` is required unless
the cwd holds `registry.json` — deliberately no env var and no global pointer.

With `--fail-on <tier>` the sweep exits non-zero when a finding sits at or above the tier, and also
when any member repository has a lens that could not run (D-018): a lens that examined nothing
files no finding, so findings alone cannot show it. The report's last lines name the member, the
lens and the reason, and `--json` carries them per project as `couldNotRun`. A sweep without the
flag keeps exiting 0.

Walkthrough of the pieces:

- **`etymd fleet check`** — validates the manifest pair only, no lenses, non-zero exit on any
  finding: parse errors, dangling path/dir mappings (a renamed worktree leaves a ghost entry
  that looks covered and is swept by nothing — this catches it), duplicate names, a private
  entry leaking a `path`, dead link targets, absolute `/Users/` paths in the tracked file.
- **`etymd fleet dismiss <name> <id> --reason "…"` / `etymd fleet accept <name> <id>`** — the
  one-command loop that keeps a fleet report green AND honest. Personal entries resolve into
  that repo's `.etymd`; guarded entries into `<manifest-dir>/guarded/<name>/.etymd/` (created there if
  missing — the guarded worktree is never touched). If the id is not yet recorded, a persisting
  single-repo audit runs internally first.
- **Persistence rules** (each pinned by test): the sweep never creates `.etymd` anywhere;
  `--persist-ledgers` applies only to personal entries that already opted in; guarded worktrees
  take zero writes under every flag combination; and after a sweep, zero guarded-resolved content
  exists under the manifest repo's tracked paths.
- **Fork freshness**: an entry with `"upstream": "origin"` is dated on fork-authored commits
  only (`HEAD --not --remotes=origin`) — merged upstream traffic cannot make the fork's state
  look stale, and a pure mirror reads as dormant. A missing remote falls back to the full clock
  with a disclosure. The same field keeps the comment lens off comments the fork inherited: a
  comment last written by a commit of that remote is counted and skipped.
- **Sibling names**: in a comment, a path written directly after another entry's name
  (`other-repo src/data/x.json`) is read as that repository's path, not this one's.
- **Archived entries** (`"archived": "<date>"`) are skipped by every fleet command, with the
  count disclosed. See [fleet.md](fleet.md).
- **Findings on the manifest's own entries** (lens id `fleet-manifest`): guarded contract files inside a guarded
  worktree; unregistered guarded-remote checkouts under the fleet root; tracked `/Users/` paths in
  the manifest's own repo; private identifiers in `trust: "public-repo"` entries; guarded-host commit
  emails on personal entries; and repos whose `AGENTS.md` Claude Code cannot see (`claude-pointer-missing`: a risk when
  a `CLAUDE.md` exists without importing `@AGENTS.md` or a `CLAUDE.local.md` sits beside the
  contract (the reader counts the local file as a `CLAUDE.md`, so the fallback does not fire),
  since Claude Code then reads only those files and `etymd fleet add` refuses the repo; a gap when there is no `CLAUDE.md` and the installed
  Claude Code predates the 2.1.277 `AGENTS.md` fallback; `ETYMD_CLAUDE_VERSION` pins the version
  checked, `none` for a machine without Claude Code — pin it wherever a sweep must not depend on
  the machine, CI above all, because a box with no readable `claude` counts as no reader and
  passes bare `AGENTS.md` repos. A probe that fails some other way — timeout, broken shim, and
  on Windows npm's `claude.cmd`, which Node will not launch without a shell — and a pin that is
  not `X.Y.Z` are both disclosed as undetermined, never silently clean). These are not ledger-quietable; the only honest resolution
  is fixing them. Every check that cannot run says so.

## CI recipe

```yaml
- run: npx etymd audit --json --fail-on risk
```

Commit `.etymd/baseline.json` + `.etymd/ledger.json`; keep `.etymd/cache/` ignored. Refresh the
baseline with `etymd approve` after intentional structural changes.
