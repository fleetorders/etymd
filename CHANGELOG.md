# etymd

## 0.23.0

### Minor Changes

- e681786: `etymd audit --fix` — the audit applies the mechanical fixes it owns
  before reporting.
  
  The first (and so far only) fixable class is decisions-file id order: a
  `DECISIONS.md` whose `## D-NNN` blocks sit out of append order is
  rewritten with whole blocks moved into id order. No word and no id
  changes, only the order; each move is reported by id and by position
  before and after, and the audit then re-runs on the fixed files, so the
  report shows what remains, not what it just repaired. Duplicate ids keep
  their relative order (a stable sort — ordering never renames), and a
  non-decision `##` section sitting between D-entries makes the reorder
  refuse with the reason named rather than guess where it belongs.
  
  The id-order finding's advice changed to match: move the whole block
  into id order — previously it suggested renaming the entry, which no
  repair should do to an append-only record.
- 7927a2b: The written ledger describes its own format and names its evidence.
  
  - A repo that commits `.etymd/ledger.json` had no in-file pointer to its
    format: a fresh reader could not tell what a row asserts, what the id
    grammar or the gap tier means, or what closing a row requires. `writeLedger`
    now stamps a format object (schema version, row and id grammar, tier and
    status vocabularies, the closing rule) ahead of the entries on every write,
    refreshed rather than preserved, so the file always describes the grammar
    the current run writes.
  - A dead decision-ref finding records `checkedAgainst` — the decisions files
    actually searched — and the ledger carries the field on every entry a run
    re-observes, so the committed artefact states its own scope and refreshes it
    on re-runs. A closed entry keeps its recorded scope untouched: nothing was
    re-checked for it.

### Patch Changes

- d01f50a: A fleet manifest entry's `archived` field archives the entry only when it
  is `true` or a date string. Any other non-empty string — "false", "no",
  "0", a typo — used to archive the entry with no problem raised, hiding the
  project from every check; such a value is now reported as bad shape and
  the entry stays live.
- c642b77: When the push audit fails and the installed `etymd` is older than the generated hook, the refusal
  now names the audit options it does not list and says to upgrade. The push is refused as before.
  Run `etymd gates` to pick this up.
- 7927a2b: Ten audit-layer defects from an independent review (gate pack 45 among them).
  
  - screener: the dev-build arm fires only when the built CLI is the running
    process (realpath equality) — a tree shipping the arm's marker beside an
    executable CLI is audited, never executed
  - `audit --fix`: the decisions-file write is confined to the audit root (a
    symlink resolving outside is left alone, named) and lands atomically
    (sibling temp + rename, mode preserved) after a conditional re-read refuses
    a fix whose input changed under it
  - state-freshness: `##` headings inside fenced examples are not decisions (the
    detector and the normaliser share one fence-aware scanner); a moved block
    with no final newline is separated instead of merging into the next heading;
    a format marker between D-entries refuses the reorder (position governs
    field requirements); an unmarked decisions file is no longer filed out of
    scope — its id findings were examined and may resolve
  - gate pack 45: the shellcheck blocking pattern's path half is greedy, so an
    error or warning on a colon-bearing tracked path blocks instead of shipping
    as advice (a filename embedding a literal finding header can now only fail
    closed)
  - detect: env's own flags and `NAME=value` settings are skipped before the
    interpreter, matching the generated classifier — `env -S bash -e` counts as
    shell, so gates no longer omits the step for such repos
  - comment-context: a Markdown link destination is a reference, not a bracketed
    example — a linked record keeps its dangling-reference finding
- 1488ac3: `comment-truth` judges whether a missing path belongs to this repo from where
  the commenting file sits, not from every directory name anywhere in the tree.
  A path in a comment is this repo's when its first directory exists at the root,
  in a workspace package or their `src/` and `scripts/`, or in the commenting
  file's own directory or one above it. The old repo-wide set took nearly every
  quoted path as this repo's, because almost every repo has a `src`, `test` or
  `docs` directory somewhere, and a directory deep in an unrelated package vouched
  for a comment elsewhere.
  
  `run script` and `run scripts` are read as a stand-in only where the repo has no
  script of that literal name; a real `script` script is verified like any other,
  in comments and in the task surface alike.
  
  The disclosure for flag-adjacent paths now states the rule it applies: a path
  written right after a command-line flag is skipped, whether it is the flag's
  value or an operand after a boolean flag (`node --watch src/x.ts`). The 0.21.1
  notes described only the first case.
- 72155de: Fixes to `audit --fix` and to four checks.
  
  - `audit --fix` leaves a decisions file alone when it is not valid UTF-8, or when moving an
    entry with an unclosed code fence would hide the entries after it. A byte-order mark is kept.
  - Headings indented by up to three spaces, separated by a tab, or empty now end a decision
    block, so a section between two decisions is no longer moved with the one above it.
  - An example run of decision ids excuses only its own comment, not the whole file.
  - A script run through `busybox sh` or `env -S /bin/bash` counts as shell when hooks are set up.
  - The ledger holds a finding open only when its own file was not examined, not when another
    file's finding mentions that path.
- 47e78c6: Gate pack fixes from two independent reviews of installed packs (pack 31).
  
  - The shell classifier reads each shebang's interpreter once, as a name, and
    classifies it by family. A versioned or suffixed build (`bash5`, `zsh-5.9`)
    now lands in its family, and `env -S bash -e` reads as bash. Node, Python,
    Ruby, Perl and other non-shell interpreters no longer count as a shell
    coverage hole: the "script(s) under another interpreter" line now counts only
    shells the gate cannot check (ksh, ash, csh and the like), so it stops
    printing on every push of a repo with Node or Python tools.
  - The checker-version stamp is written only when the push actually read a
    commit. A push with nothing in range (a delete, a terminal run) used to
    baseline a shellcheck upgrade that no whole-tree read had followed.
  - A refused or interrupted push-time audit now deregisters its temporary
    worktree; it used to leave a registration pointing at a deleted directory
    behind every failed push.
  - A `CONTENT_GATE` set to something unusable refuses the push at the start of
    `pre-push` rather than after the audit, and says it is a configuration error.
    The advisory screen's own findings still never block. Every broken-override
    message now points at "an executable checker that understands 'screen'"
    rather than at etymd alone.
  - The generated `.githooks/README.md` says it is generated too, and states that
    the screens are silent no-ops where no checker is installed.
  - Hook comments now state the push-time audit's tip-only read, the existing
    branch range's reliance on the remote's commits having been gated, and the
    direction in which the linked `node_modules` can let an older tip's claim
    resolve, rather than asserting rules the code does not follow.
- d01f50a: `comment-truth` reads a missing path's nested-package frame from the
  commenting file's own position: a path found under a nested package is
  treated as written from that package only when the commenting file sits
  inside it. The old check accepted any package's copy of the path — in a
  monorepo some package always holds a file at the same relative spot, so a
  deleted root-level `src/...` path could no longer be caught anywhere. The
  wording in docs/decisions.md (D-014) and docs/limitations.md follows the
  new scope.
  
  A dangling doc reference is now read by the same word rules as the same
  mention through the path checker: a doc name introduced as an example is
  an example in both, never flagged in one and reported in the other.
  Decision references cite labels, not paths, and stay outside the rules.
  
  A run that knows no sibling repository names — a local audit, which gets
  them only from the fleet sweep — now discloses that the sibling-name skip
  could not be applied, instead of checking differently from the sweep with
  nothing said.
- 773e16e: Gate pack 37: the push audit's materialisation refuses filesystem-level
  escapes, and the ksh family's aliases are checked under the ksh dialect.
  
  - The audit worktree's blob writer refuses two escapes the lexical
    path guard cannot see, both live on a case-insensitive filesystem (the
    default APFS): two distinct git paths that name one destination (`Foo`
    and `foo`), and a symlink staged for one entry that would carry a later
    entry's directory creation or blob write through itself, outside the
    tree the gate built. Both are refused like an escaping name.
  - A clean `mksh`, `pdksh`, `oksh` or `lksh` script no longer blocks the
    push: shellcheck does not know those shebangs and answered SC1008 at
    error severity — over the gate's bar — for scripts that were clean.
    They are still checked, never excluded: staged to their own list and
    read with `--shell=ksh`, held to the same verdict bar as the rest.
- a12c358: Gate pack 38: four push-gate holes closed in the template.
  
  - A push to an explicit URL or path on an existing branch bounds its
    checked range by the destination sha alone. The old rule subtracted
    every remote's tracking refs there, so a tip an unrelated remote
    happened to hold subtracted itself out of its own push — the exact
    pushed bytes skipped the shell checker.
  - The checkout's `node_modules` is linked into the audit tree only where
    that tree has no `node_modules` entry of its own. With a committed one,
    `ln -s` wrote `node_modules/node_modules` inside it, and through a
    symlinked one the write followed it outside the audit tree. The lookup
    of the checkout root also runs scrubbed: an exported `GIT_WORK_TREE`
    answered for the wrong tree and the link silently never happened.
  - A pushed ref that resolves to no commit — a tag pointing at a blob or
    a tree — is skipped with a disclosure line instead of refusing the
    push: the audit worktree cannot stand one up, and a valid tag is not a
    failed gate. The shell checker already tolerated these silently.
  - The checker-version stamp moves only when commits were checked, so a
    deletes-only push cannot fake a re-baseline the next push then trusts.
- 93b86f1: Gate pack 39: the push audit resolves its tool outside the audited tree.
  
  - The generated pre-push captures `etymd` once at hook scope, anchored to
    an absolute path, before the audit worktree is materialised. The audit
    used to resolve `etymd` through PATH with the audited tree as its
    working directory, so a tree whose content could satisfy that lookup —
    a relative PATH component naming the tree's root — supplied its own
    auditor, and a pushed tree shipping a self-clearing `etymd` audited
    itself. The auditor is now chosen by the checkout, never by the tree
    under audit.
- 7927a2b: Gate pack 40: the push audit runs on a PATH the hook chooses.
  
  The caller's PATH may carry an empty segment, `.` or a relative entry — each
  of which means the audited tree once the audit's `cd` lands — so `run_gate`'s
  `env` and the node runtime behind etymd's `/usr/bin/env` shebang could resolve
  executables from the very tree being certified. The generated pre-push now
  builds the audit's search path from trusted locations only: the resolved
  tool's directory, node's own directory when it lives elsewhere, then the
  system directories. Every entry is absolute by construction, and no pushed
  executable is ever on the audit's search path at all.
- 7927a2b: Gate pack 41: a directory whose name contains `:` cannot be one PATH entry.
  
  Pack 40 chose the audit's search path from resolved directories, but
  absoluteness is not the whole guarantee: a checkout whose own name carries the
  delimiter bakes it into the anchored auditor and node directories, and PATH
  splits such an entry in two — the relative tail resolves against the
  materialised tree, so a tree shipping that tail's `env` or `node` receives the
  very lookups the construction exists to keep off pushed bytes (CWE-426). There
  is no trusted PATH this hook could build from such a directory, so the push is
  refused naming it — an operator renames or moves the directory — rather than
  the audit running exposed. Both resolved directories are checked, the
  auditor's and node's; ordinary absolute directories are unaffected.
- 7927a2b: Gate pack 42: the push audit writes nothing into the tree it audits.
  
  `--no-ledger` spares the ledger, not the scan cache: the engine still wrote
  `.etymd/cache/facts.json` wherever a `.etymd` entry exists, and in a
  materialised tip that entry can be a tracked symlink carrying the write
  outside the tree the gate built, onto files the developer owns. The audit
  command gains `--read-only-root` (the engine's existing contract for auditing
  a tree this run does not own) and the generated pre-push passes it beside
  `--no-ledger`: the tree is throwaway, nothing legitimate is ever written into
  it. `--fix` refuses the combination aloud rather than silently skipping.
- 7927a2b: Gate pack 43: the faithful bound, the source git dir, positive tip typing.
  
  Three holes in the emitted pre-push, closed in the pack template:
  
  - The shellcheck range may be narrowed by tracking refs only where they
    describe the push destination itself: a configured remote whose single push
    URL (`--push --all`) is its fetch URL. A path/URL push and a split-URL
    remote bound by the destination sha alone — whole history where no sha can
    bound (new branch, unseen rsha) — never by every remote's refs, which twice
    zeroed the exact pushed bytes. A faithful unfetched remote still discloses
    its whole-history read.
  - The audit resolves the source git dir once with the inherited environment
    intact and passes `--git-dir` on every scrubbed call (`worktree add`,
    `ls-tree`, the per-entry `cat-files`, `show-toplevel`, both removals): the
    gate's env scrub is what erases the `GIT_DIR` a no-`.git` checkout depends
    on.
  - The audit types every tip outright (`cat-file -t`), peels tags and types the
    result: only a positively-typed blob or tree is the skip-with-disclosure;
    anything unreadable or untypable refuses the push.
- 7927a2b: Gate pack 44: pin the audit's screener probe, refuse tracked symlinks under `.etymd`.
  
  - The audit exports `CONTENT_GATE` (the screener probe's first-priority arm)
    ahead of the audit loop, defaulting to the same trusted, absolutised binary
    the audit itself runs; the pusher's own override stays theirs. Without the
    pin, the probe's dev-build arm could execute a CLI shipped inside the pushed
    tree during a certified push.
  - The materialiser refuses any tracked symlink at `.etymd` or under it: that
    is the audit engine's state root, the one path family the engine may write
    under, and a link there could carry engine writes outside the throwaway
    worktree. The invocation already runs read-only (pack 42); the refusal holds
    regardless of the running engine's vintage.
- 7927a2b: Gate pack 46: cleanup failures keep their promise, name their remedy.
  
  - The shellcheck cleanup-failure branch promised the residue could be found
    and removed, then exited into the subshell's own exit trap, which deleted
    the scratch root in the same breath; the traps are now cleared before the
    message, and the message says what actually happens: the tree stays in place
    for removal by hand.
  - The audit worktree-remove failure named the tree and git's reason but not
    the remedy: the exit trap takes the scratch directory, while a failed remove
    leaves the registration under `.git/worktrees` — `git worktree list` and
    `git worktree prune` are now said to the user, never run by the hook (a
    prune would drop other worktrees' registrations).
  - The node_modules link comment argued only the link's benefit; it now names
    the skew side too (command claims resolve against today's install) and why
    that side is accepted: rare and self-correcting at the next install,
    against command coverage lost on every push.
- 05395bd: Gate pack 47: the repo-owned seam runs scrubbed on pre-push, and every seam
  call gains a tripwire.
  
  - A `.local` seam's guard whose tests build fixture repositories could hand
    git's exported `GIT_*` names to a child git, which ignores its own `--cwd`
    and operates on the real repository instead of the scratch one — with a
    linked worktree's `GIT_DIR` it re-initialised the clone and wrote
    `core.bare=true` into the shared config, leaving every checkout refusing
    every command. The pre-push seam call now runs through the hook's own
    scrub (`run_gate`), which is emitted before the seam for that purpose; a
    push-side guard needs none of those names.
  - The commit-time seams (pre-commit, commit-msg) are deliberately NOT
    scrubbed: `git commit --only`/`-o`/`-a` point the hook at a temporary
    index through `GIT_INDEX_FILE`, and a staged-file guard must read that
    index. The generated comment now teaches the per-child idiom instead of
    the old whole-environment one: wrap the fixture-building command alone in
    `git rev-parse --local-env-vars` unsets.
  - Every seam call, in all three hooks, is wrapped in a tripwire: the
    repository's identity (core.bare, HEAD, the common config's bytes) is
    recorded before the guard runs and compared after, and any difference
    refuses the operation naming what changed and how to restore it — in the
    `--file` form that still runs once the repo reads bare.
- 2e76d03: Gate pack 50: in etymd's own repo, the push audit runs on the checkout's dev build.
  
  The audit tool resolved to `command -v etymd` alone, so the moment the template's
  audit invocation gained a flag no release carried yet (`--read-only-root`, pack 42),
  every push from this repository died on its own option string — the pre-push suite
  stood red for the whole release window, because the hook enforced the last published
  behaviour against a tree that had moved past it. The generated pre-push now carries
  the same dogfood exception the content screen has had since 0.14: keyed on the
  manifest name at generation time, emitted only into the repository that develops
  the auditor, a built CLI at `./dist/cli.js` is preferred as the audit tool and
  anchored absolute. Falling back to the installed tool is disclosed with the build
  remedy, never silent. Other repositories are untouched — the arm cannot reach them.
- 18dc5fc: Gate pack 51: the push audit's node_modules link is matched to the audited tip's
  dependency inputs.
  
  The materialised audit tree linked the pushing checkout's `node_modules` for every
  tip unconditionally, so a tip whose dependencies differ from the checkout's — a
  release branch beside a newer install, an install refreshed ahead of the commit —
  had its command claims verified against binaries its commit never declared. The
  link is now made only when the tip's dependency inputs (the manifest and the
  lockfile, read as raw blobs like every other byte of the tip) are byte-identical
  to the pushing checkout's; on the first difference the link is skipped and
  disclosed, and the tip audits as an install-less tree whose command claims
  degrade to the engine's existing "unverifiable, skipped". Coverage is lost only
  where the answer would have been about the wrong install anyway — the accepted
  skew the old comment documented is accepted no longer.
- 72155de: Gate packs 52 to 55: four fixes to the generated hooks. Regenerate with `etymd gates`.
  
  - A repo-owned guard that switches `HEAD` to another branch at the same commit is refused.
    Only the commit hash was compared, so the commit could land on the wrong branch.
  - The advice printed when a guard moved `HEAD` no longer discards uncommitted work. It
    suggested a hard reset; it now gives an `update-ref`, which leaves the index and files alone.
  - The push audit resolves each tracked symlink instead of reading its text, so a link that
    leaves the tree through another link, or through `node_modules`, refuses the push.
  - In a workspace, the checkout's `node_modules` is used for the push audit only when the
    workspace configuration and every package manifest match the pushed commit too.
- 2da4e24: Two repairs from review.
  
  The generated pre-push hook keeps the audit's own git calls from firing repository hooks on every
  Git version. The pin it used is read only from Git 2.31 on: on an older Git (2.26 checked) a hook
  in the pushed tree still ran. Run `etymd gates` to pick this up.
  
  `etymd audit --fix` no longer moves a top-level `# ` heading that sits between two decisions along
  with the decision above it. It refuses and names the heading, as it already does for a `## ` section.
- 6280094: The generated `.githooks/README.md` is now emitted in the shape markdown
  formatters leave alone (pack 30).
  
  Prettier's markdown formatter separates a trailing block-level HTML comment
  from the paragraph above it, so a consumer repo running `prettier --check .`
  over a freshly installed gate pack failed on the README the moment it was
  written — regeneration itself turned the consumer's format gate red. The
  escape a consumer naturally reaches for is worse than the failure: letting
  the formatter fix the file changes its bytes, the `etymd:generated` stamp no
  longer matches its digest, and the README is reclassified as hand-edited —
  kept forever, never refreshed again, the exact silent drift the stamp exists
  to prevent. The freeze is not hypothetical: a single format pass over an
  installed pack makes the edit, and the file stops regenerating from that
  day on.
  
  The template now carries the blank line before its stamp and keeps the final
  newline, so the file passes `prettier --check` byte-for-byte as generated,
  under the formatter generations that demand the blank line and the ones that
  do not. Existing installs regenerate normally: the old README classifies as
  stale, not edited. Repos that worked around this by ignoring `.githooks/` in
  their formatter config can drop the ignore after upgrading.
- d01f50a: Release notes now position etymd beside Claude Code's native
  `/doctor prompt-audit` (added in 2.1.283): the two audit different halves
  of an agent's instructions, and etymd stays the single source for the
  repository half on every harness.
  
  - Only the native audit sees the loaded session surface: user-level
    skills, commands and memory indexes, frontmatter conventions across
    them, model names pinned inside dated records, and the vendor plugin
    inventory. A repository checker cannot see any of that; none of it is
    keyed to a repository.
  - Only etymd sees the repository surface: source comments (stale paths,
    dead commands, dangling doc and decision references), dependency pins,
    CI-versus-local gate parity, context budgets against the committed
    baseline, the decisions record's freshness, and the task an agent is
    handed — checked the same way whichever agent reads the files.
  - The overlap is instruction-file truth: both check paths and commands
    that instruction files name. etymd checks them against the repository
    itself and remembers findings between runs; the native audit checks
    them against the loaded session, where a repository checker has no
    standing.
  
  A repository serving one harness benefits from both audits; a repository
  serving several has etymd as the only audit that follows the files rather
  than the harness.
- d33946d: Lens and fleet fixes from an independent review of 2026-11-28.
  
  - The comment lens no longer truncates a file's findings at ten: a
    still-broken command behind twelve stale paths used to vanish from the
    run, and the ledger marked it done on the next audit. All findings are
    reported; a disclosure names the flood instead of hiding evidence.
  - A workspace package no longer vouches for a root-level comment's path.
    The instruction-file monorepo rule (any package's copy satisfies any
    claim) masked source comments: a root comment naming `src/index.ts`
    passed while only `packages/shared/src/index.ts` existed. A package now
    frames only the comments written inside it, at the resolver too.
  - A capitalised "For example" marks its path an example again — the cue
    pattern had lost its case-insensitive flag, so the same words with a
    capital F turned an illustrative path into a stale-path finding.
  - A `../` path that resolves outside the repository (a root-level comment
    naming a sibling checkout) is read as quoted from elsewhere, not
    reported missing inside the repo; the same words from a nested file
    still point inside and stay checkable.
  - A date-shaped string that is no calendar date (`2026-99-99typo`,
    `2026-02-30`) no longer archives a fleet entry silently: the whole
    string must be a real date, or the entry stays live with a bad-shape
    problem.
  - An archived entry with the `guarded` profile no longer shows in `fleet board`'s
    archived note: the note now follows the rule the rows always had — guarded
    entries never appear — and the JSON and saved Markdown read the same list.
  - A working `CLAUDE.local.md` pointer no longer makes `fleet add` refuse
    registration: a local file that symlinks AGENTS.md or imports it with
    `@AGENTS.md` carries the contract exactly like a CLAUDE.md pointer.
  - The installer's shell detection counts the ksh family (`.ksh` files and
    ksh/mksh/pdksh/oksh/lksh shebangs), so a ksh-only repository no longer
    counts zero scripts and silently loses its shellcheck gate.
- e44f6c9: Dependency-tree refresh: vite moves 8.3.5 → 8.4.4 under vitest, the
  in-range fix for the critical advisory against the network-exposed
  development server (vite 8.3.0–8.3.6). No direct dependency changes —
  vitest stays 4.1.11; the refresh also picks up the in-range fixes for
  esbuild (0.27.2, below the advisory window) and semver (7.8.6) in the
  same lockfile. Dev tooling only; nothing in the published artifact
  changes.

## 0.22.0

### Minor Changes

- 5799363: Fleet manifests take an `archived` field (`true` or a date) on an entry. `etymd fleet`,
  `fleet check` and `propose` skip an archived entry and say how many they skipped; its name stays
  taken, so `fleet add` and `--only` refuse it.
  
  The comment lens reads what a comment says about a missing path before flagging it. A path
  introduced as an example, placed inside a built artifact, written after a sibling repository's
  name, found under a nested package's directory, or cut by a line wrap inside a parenthesis is
  counted and disclosed, not flagged. `etymd audit --upstream <remote>` (and a fleet entry's
  `upstream` field) also leaves alone a comment last written by a commit of the fork's upstream
  remote.

## 0.21.1

### Patch Changes

- 5b84b39: `comment-truth` reads a comment from where its file sits, and stops accusing references it
  cannot judge. A path in a comment now also resolves from every directory above the commenting
  file, so a nested package that no workspace declares (`tools/site/src/build.mjs` saying
  `src/build.mjs`) is read the way its author wrote it, and a JavaScript import specifier
  resolves to its TypeScript source (`./logs.js` beside `logs.ts`). Scripts of every tracked
  `package.json` count, not only declared workspaces. Five classes are now skipped, each counted
  and named in the report: a missing path that starts at no directory name the repo carries
  (quoted from another tree); slash-joined file names (`a.ts/b.ts`, alternatives rather than a
  path, on every surface); a path that appears only as the value of a command-line flag in a
  usage line; a bare `CLAUDE.md` or `AGENTS.md` mention that may mean the reader's user-level
  file; and package-manager commands in a repo with no manifest at all. `pnpm run` named for
  itself, and `run script` with the word standing in for a name, are no longer read as script
  claims. Instruction files keep their stricter reading throughout.

## 0.21.0

### Minor Changes

- 7cbe8a5: Two new lenses run with the normal audit. `comment-truth` checks source-code comments the
  way instruction files are checked: a comment citing a command, path, doc page or decision id
  is a claim, and one whose reference died is reported with file and line — many comments
  citing one dead reference collapse into a single finding. Extraction is per language and
  string-aware, so text inside a string literal never becomes a claim; test, fixture, mock and
  vendor files are counted and disclosed as skipped, never silently dropped. `pin-integrity`
  judges dependency pins (`overrides`, `resolutions`, `patchedDependencies`) by offline
  lockfile arithmetic: an override nothing in the tree requests any more, or a patch whose
  target version the lock no longer carries, is a dead pin the manifest no longer means; a pin
  the lockfile cannot judge is disclosed, never flagged.

### Patch Changes

- 0f21ec6: The `bin` entry in package.json is written as `dist/cli.js` instead of `./dist/cli.js`, the form npm normalises it to. npm no longer warns on publish that the bin script name was cleaned.
- 9c3af51: Generated pre-push re-baselines when the shellcheck binary changes. A new checker release
  can flag scripts already sitting on the remote, and the per-commit read only re-reads what a
  commit touches — those findings waited for each script's next edit. The hook now stamps the
  checker's version inside the git dir (never the working tree, so no repo grows an untracked
  file for bookkeeping) and checks every commit of a push whole on the first push after the
  version moves, saying so in its output; the stamp is rewritten before the checks run, so an
  interrupted push cannot re-trigger the re-baseline. A commit's `.shellcheckrc` files are read
  as raw blobs into the scratch tree the checker runs in, so a config-only change is honoured
  without touching scripts.
- 61b61b3: Four refinements to the generated pre-push gate, shipped together. A new branch's push range
  is bounded by the remote actually being pushed to: commits only OTHER remotes hold were gated
  by nobody (a fetch runs no hooks), so they stay in the range and are read here, while commits
  the pushed-to remote already received drop out; a push that names a URL instead of a
  configured remote keeps the wide bound, because `--remotes=<url>` matches no refs and would
  check a fresh clone's entire history. A hand run of the hook from a terminal no longer hangs
  waiting on stdin that never arrives — the pushed refs are read only when stdin is not a
  terminal, and a terminal run says so. Scripts under interpreters outside the sh dialects
  (ksh, ash) are counted in their own bucket and announced like the zsh exclusion, instead of
  leaving the coverage accounting silently short of them. And a checked scratch tree that
  cannot be removed after the checks pass refuses the push naming the leftover directory,
  instead of exiting nonzero with no diagnosis. Regenerate existing hooks with
  `etymd gates --yes` to apply.
- cfb5139: Generated pre-push reads its discovery tallies through arithmetic before the integer tests
  consume them. POSIX permits `wc` to pad its counts with leading blanks, and a `[`
  implementation may reject a padded integer — which would turn all three gate branches false
  and silently skip the shellcheck step, the exact silent coverage shrink the pack's comments
  promise cannot happen. No mainstream shell was shown to fail (bash, dash and busybox all
  parse padded integers), so this is portability hardening that also makes the hook consistent
  with its own stripped `wc -l` read. Regenerate existing hooks with `etymd gates --yes` to
  apply.
- ce8cb64: Generated shell-script discovery now classifies a shebang whose interpreter name is followed
  by a tab or a carriage return. `#!/bin/sh<TAB>-e` and CRLF-committed first lines previously
  matched no bucket — not shellchecked, not excluded, not disclosed — so such scripts shipped
  with no checker ever reading them. They now land in the checked set; a CRLF-committed script
  is read and blocks on shellcheck's own SC1017 verdict instead of passing silently. Regenerate
  existing hooks with `etymd gates --yes` to apply the correction.
- a5b4e5e: The pre-push audit worktree is now a tree git can enumerate, with binaries to check
  commands against.
  
  `worktree add --no-checkout` leaves the worktree's index empty, so inside the
  materialised tree `git ls-files` listed nothing while every file sat on disk: the
  comment lens answered "could not run" and the shell-script count was zero — the
  audit passed silently without ever running them. `read-tree` now fills the index
  from the pushed commit directly — no checkout runs, no filter, the raw-blob rule
  holds.
  
  And the audit tree had no `node_modules`, so every command claim matching no package
  script was skipped as "unverifiable — node_modules is not installed"; a pushed
  `npm run nope` in AGENTS.md passed the gate that exists to catch it. Installed
  binaries belong to the checkout, not the commit, so the checkout's `node_modules`
  is linked into the audit tree — best effort, and a committed `node_modules` path
  stays the commit's.
  
  Regenerate existing hooks with `etymd gates --yes`.
- 61e9faa: The release tooling moves to @changesets/cli 3.0.3. The 2.x line pulled in braces, which carries
  a denial-of-service advisory (GHSA-vfj7-8cjw-p6xm) with no patched release; 3.x no longer depends
  on it. It is a development-only dependency, so nothing changes for anyone installing etymd.
- bdbea9a: A Claude Code version that cannot be read is disclosed, never silently clean. The version probe
  behind `claude-pointer-missing` is three-state: ENOENT still means "no Claude Code" (a pass — no
  reader to warn about), but a timeout, a broken shim, versionless output, or an
  `ETYMD_CLAUDE_VERSION` pin that is not `X.Y.Z` is reported as undetermined — the sweep prints a
  disclosure, `fleet add` prints a note naming the pin to set. Previously any probe failure read as
  "no Claude Code", and a typo'd pin (`latest`, `2.1.x`) reached the version comparison as `NaN`,
  which compares as current — both shapes silently disabled the old-reader check. `init` also
  scaffolds the `CLAUDE.md` pointer only where the local reader needs one (a Claude Code older
  than 2.1.277, or an undetermined one): on a current install AGENTS.md alone is the shape this
  package's own repo wears, and init says why it skipped.
- 7a24fb8: The comment scanner no longer reads code as comment text in two common shapes.
  
  In the JS family, a regex literal containing `/*` — `p.replace(/^\/*/, "")` is the
  shape that fired — opened a block comment at the escaped slash and swallowed the code
  after it, up to the next `*/`. Everything swallowed was read as one comment, so string
  content inside it became path and command claims; a regex literal after an
  expression-start token (`(`, `,`, `=`, a keyword like `return`) is now skipped whole,
  escapes and character classes honored, and division after an expression is left as
  division. Fixing this made the scanner see comments it had been blind to: a regex
  literal's backticks previously desynced its string pairing and swallowed every comment
  after it — in this repo, a sixty-line span of source documentation. Reading them is
  correct; a few doc comments whose backticked examples are claim-shaped were reworded
  so the tool does not flag its own grammar explanations as dead commands.
  
  In shell (and YAML, ini, Dockerfile), `#` now opens a comment only at the start of a
  word: `${f#src/…}` is parameter expansion, not a comment, and reading it as one turned
  pattern text into path findings. Languages where `#` comments start anywhere (Python,
  Ruby, Perl, GraphQL, TOML, make) keep the old rule.
  
  Separately, an empty `git ls-files` answer is no longer read as a git failure: zero
  tracked files is "checked nothing", not "could not run" — a freshly materialised tree
  can honestly have none.
- 13e5dd2: Source files past the comment-truth lens's 2000-file cap are now held out of scope, like any
  other unexamined file. They were left out of both the findings and the out-of-scope set, so the
  ledger could record a tracked finding inside one as fixed when nobody had looked.
- 2537e17: The comment-truth lens now discloses every skip class its shared checks can reach:
  workspace-filtered command mentions, path claims sitting beside the URL they are fetched
  from, doc mentions named only to say they deliberately do not exist, and slash tokens
  carrying a namespace label (`app:src/x.ts` shape). All four were counted by the same checks
  the instruction-file lens runs and silently dropped from the comment report — a skip class
  that is counted and never named is a silent coverage hole.
- c440134: `etymd gates` no longer reads a hook's comment lines as the repo running a command.
  The generated pre-push hook carries a comment about padded `wc` output that reads
  "an integer test on a padded read" — the derivation matched the bare word `test`,
  so the second `etymd gates --yes` in any repo wired `run_gate npm run test` into the
  hook, every regeneration rewrote it, and the full test suite landed in every push.
  Comment lines are now stripped before the test: the wired step (`run_gate … test`)
  and a hand-written `npm test` line are code and still count.
- 030bbcb: A fleet manifest's asserted Claude Code version is parsed strictly — a `X.Y.Z` triple plus
  an optional prerelease suffix — and judged as given, instead of running the lenient triple
  extraction meant for pins and probe output. `2.1.277-rc1` used to trim to `2.1.277` and read
  as current; glued garbage passed as a version. Now a prerelease of the fallback reads old,
  and a string that is not a version establishes nothing and reads as undetermined — the
  fail-closed answer that kind exists for. Pins and probe output keep their lenient
  extraction.
- 1f7f679: The gate inventory now reads checks run through a wrapper function — a shell function that
  forwards its positional parameters to the package manager (`run() { pnpm "$1"; }; run lint`),
  an ordinary way to write a hook. Calls whose script name is a variable are counted and lower
  the ci-only finding's confidence instead of asserting a gap this tool cannot see through.
  The package-manager invocation scan also no longer leaks across newlines: a `pnpm "$1"` whose
  arguments follow on later lines can no longer swallow unrelated tokens and hide a real gap.
- 77cbec8: The pin-integrity lens no longer accuses pins when the lockfile cannot be parsed. A
  `pnpm-lock.yaml` or `package-lock.json` that fails to parse used to index as empty, so every
  override and patch looked dead; the lens now discloses the lockfile as unparsable and judges
  nothing, as it does when no lockfile exists.
- 7a2f839: Generated pre-push hooks run `etymd audit` at the TIP OF EACH PUSHED REF, materialised as a
  detached worktree of that commit, instead of auditing the checkout the push happens to run
  from — which was wrong in both directions: a clean branch was refused for a gap living only
  in the pushing checkout's working tree, and a branch carrying a gap shipped because that
  checkout happened to be clean. The worktree is populated from the commit's raw blobs, so a
  repo whose checkout filters fail is still auditable. The audit runs scrubbed of git's exported
  names so it stands in the materialised worktree, a push carrying no commits (deletes only) audits nothing and
  says so, and a tip that cannot be materialised refuses the push rather than certifying bytes
  the gate did not read. Regenerate existing hooks with `etymd gates --yes`.
- c58af7e: Three pre-push gate defects fixed (pack 26).
  
  The audit worktree is now populated entry by entry from git's object store
  (`git cat-file blob`) instead of `git archive | tar`. `git archive` runs working-tree
  conversion: a repo with a required checkout filter killed the archive mid-stream, the
  pipeline read tar's status instead, and the audit then ran over an EMPTY tree — certifying
  bytes the gate never read (on GNU tar the same death refused every push). A non-required
  filter was worse: the audit silently read CONVERTED bytes. Raw blobs run no filter at all;
  symlinks are re-linked, the exec bit is kept, a tip whose entries cannot be written refuses
  the push.
  
  The existing-branch push range now subtracts remote-tracking refs (`rev-list <local> --not
  <remote-sha> --remotes…`) like the new-branch case always did. A branch that merged the
  upstream dragged every upstream commit into its push range, and each was re-checked at its
  own tree — where later fixes do not exist — so a branch whose tip was clean was refused over
  warnings a later commit had already fixed.
  
  The checker-version stamp is written only after the checks pass. It was written before, so
  a push the upgraded checker refused still consumed the whole-surface re-baseline; the retry
  then read only touched paths and the re-baseline never completed.
  
  Pack 25 is retired-unused on this line (a parallel branch stamped it; a number means one
  pack, ever). Regenerate existing hooks with `etymd gates --yes`.
- e05892d: The build tooling's source-map-js dependency moves to 1.2.2, the fix for a
  denial-of-service advisory (GHSA-68fv-2mgg-jv7q) in parsing indexed source-map
  sections. It is a build-time dependency reached through tsup and postcss, so
  nothing changes for anyone installing etymd.
- ee0f805: The test runner's vite dependency moves to 8.3.5, the fix for three launch-editor advisories
  (GHSA-587h-7wmj-h5pm, GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw) affecting 8.2.0 through 8.2.2. It
  is reached only through vitest, a development dependency, so nothing changes for anyone installing
  etymd.
- 40fc5bd: Two gate fixes (pack 28). A screen override (`CONTENT_GATE`, `COMMIT_MSG_GATE`) naming a
  missing or non-executable checker now refuses the commit or push, with a line naming the
  path and the two ways out (point it at an executable etymd, or unset it). Since pack 23 the
  door announced the misconfiguration on stderr and opened; a hook that passes shows its stderr
  to nobody in a GUI client, so a typo in the one variable set to tighten the gate turned it
  off unseen. With the override unset nothing changes: the door uses the `etymd` on PATH, and a
  machine with none skips the screen silently, as before.

  The pre-push whole-tree trigger (a commit touching the gate, its classifier or a
  `.shellcheckrc` is checked whole, deletions included) is asked of git by pathspec instead of
  reading the NUL-delimited touched list as lines. A tracked path holding a newline split into
  two records, and a name ending in `pre-push` just before the newline forced the whole-tree
  read for a file that was not the gate. The call clears `GIT_LITERAL_PATHSPECS` so an exported
  literal mode cannot read the glob as a plain path and take the narrow path in silence.

  Upgrading etymd does not rewrite hooks already installed. Regenerate them with
  `etymd gates --yes`; `etymd gates` lists any hook it keeps because it was edited by hand.

## 0.20.0

### Minor Changes

- 3e72375: The content screen no longer reads the older `.artifact-check-allow` file name. When only that file exists, the screen prints a hint to rename it to `.etymd-screen-allow`; until then its records exempt nothing.

### Patch Changes

- 2ad9453: `docs/decisions.md` is recognised as a decision record, so `D-NNN` citations resolve against it. A decisions-format marker counts only on a line of its own; one mentioned in prose or inline code no longer opts a file into format checks.
- 68b13b6: Repository shape: the design record lives in `docs/decisions.md`, the README is split into reference pages under `docs/`, one CI workflow, plain comments and messages, a condensed changelog. The generated shell-discovery script's header comment changed, so `etymd gates` reports it stale once and regenerates it.

## 0.19.5

### Patch Changes

- 43ca987: The generated pre-push hook and the premise disclosures use neutral wording: the
  namespace-prefix examples read `app:` and `lib:`, and the hook comment no longer describes one
  machine's setup.
- 9473bfd: `etymd gates --ci` is removed. The option only printed a note that an AI-review CI job
  would ship in a later release; it never ran a check, and nothing else changes with it.

## 0.19.4

### Patch Changes

- 5ceccec: Generated pre-push hooks honour a repo's `.shellcheckrc` again; since 0.19.3 its
  settings were silently ignored, because only scripts were read into the check's scratch tree.
  Every `.shellcheckrc` in the pushed commit is now read in as a raw blob, and when one turns
  `external-sources` on, the files the scripts source (a `.` or `source` argument, or a `source=`
  directive, followed through nested helpers) are read in too; nothing is checked out, so an
  unrelated file's checkout filter can never refuse the push. Regenerate existing hooks with
  `etymd gates --yes`.

## 0.19.3

### Patch Changes

- bcd629d: Generated pre-push hooks read each pushed commit's scripts as raw blobs from git
  instead of checking the commit out; a checkout applied `.gitattributes` line-ending conversion,
  so under `eol=crlf` a script's shebang line ended in a carriage return and the script silently
  left the checked set. One `git grep` pass now finds the changed files with a `#!` line, which
  makes a whole-tree check faster than before; symlink entries are a disclosed skip, since a
  link's target is checked under its own path. The classifier refuses the old call shape, so a
  hand-edited pre-push kept across a regeneration stops the push and says to run `etymd gates`;
  regenerate existing hooks with `etymd gates --yes`.

## 0.19.2

### Patch Changes

- b46bbb9: Generated pre-push hooks check only the shell scripts each pushed commit changes,
  instead of every script in every pushed commit's tree; a commit that changes the gate itself,
  its classifier or a `.shellcheckrc` (deletions included) is still checked whole, as is the
  commit that installs the gate, and a commit with no shell script says so. Pointer checks no
  longer accept an `@AGENTS.md` import inside a fenced code block, an unreadable Claude Code
  version counts as too old instead of passing, and `init` warns when a `CLAUDE.md` or
  `.claude/CLAUDE.md` hides `AGENTS.md`. Regenerate existing hooks with `etymd gates --yes` to
  apply the change.

## 0.19.1

### Patch Changes

- 51ecbc9: Generated pre-push hooks shellcheck every commit in the pushed range, each materialised
  from git's object store instead of read from the working tree. A push whose tip is clean but
  whose earlier commits carry a broken script is now refused; a push that creates a branch checks
  every commit no remote already has; and a commit that cannot be materialised refuses the push
  rather than passing as unread. Regenerate existing hooks with `etymd gates --yes` to apply the
  correction.

## 0.19.0

### Minor Changes

- 29c7b31: The Claude Code pointer check follows Claude Code 2.1.277, which reads `AGENTS.md` when
  a directory has no `CLAUDE.md`: a repo with `AGENTS.md` alone now passes and `fleet add`
  registers it, and the finding (`claude-pointer-missing`, tier gap) appears only when the
  installed Claude Code is older than 2.1.277, where `fleet add` prints a note instead of
  refusing. A `CLAUDE.md` that exists without importing `@AGENTS.md` stays a risk and a refusal,
  because Claude Code reads that file instead on every version. The version is read from
  `claude --version`; `ETYMD_CLAUDE_VERSION` pins it, and `none` means no Claude Code on the
  machine.

### Patch Changes

- 3dd2683: Dependency advisories cleared inside the declared ranges: `vitest` 4.1.10 → 4.1.11
  closes GHSA-82fw-gwwq-j7x9, and `js-yaml` 4.1.1 → 4.3.2 with its transitive 3.15.1 → 3.15.2
  closes GHSA-2883-xcg3-v3hh; both are dev-only, so the published build is byte-identical. One
  advisory stays open deliberately: GHSA-g7r4-m6w7-qqqr (low: `esbuild` allows an arbitrary file
  read when its development server runs on Windows) is fixed in esbuild 0.28.1, while `tsup` 8.5.1
  declares `esbuild: ^0.27.0`, so no in-range version carries the fix; it clears once tsup widens
  its range.

- 7d4e81f: `core.hooksPath` is read the way git reads it: a repo-relative path, an absolute path
  and a `~` path can all name one directory, and the directory is the fact. An absolute path to
  the tracked `.githooks/` now scans as `githooks` (wired) instead of `custom`, and the hooks are
  read from the directory git actually runs; the old literal comparison could also join an
  absolute path onto the repo root and report a working pre-push gate as absent. The fact is
  recorded repo-relative whenever the directory sits inside the worktree, so a committed baseline
  never carries a machine path; a hooks directory outside the repo stays absolute and is disclosed
  as `custom`.

## 0.18.0

### Minor Changes

- 41b91f6: Generated pre-push hooks preserve long filenames, whitespace, quotes and leading
  hyphens during shell-script discovery and checking, and a name carrying shell metacharacters
  reaches the scan as data, never as code. Discovery fails closed instead of reporting success
  with incomplete coverage: failed enumeration blocks, and a tracked regular file that exists but
  cannot be read blocks, naming the file; tracked paths with nothing readable behind them
  (submodule entries, dangling symlinks, files deleted from the worktree while still tracked) are
  counted and disclosed as skipped, so a submodule can no longer wedge every push. Shebang reads
  are bounded to the first 4 KiB of the first line, so a large binary cannot be copied into the
  scratch file on every push; regenerate existing hooks with `etymd gates --yes` to apply the
  correction.
- 4a92435: The shebang classifier ships as a tracked, shebanged helper beside the hook
  (`.githooks/discover-shell-scripts.sh`), so the scan it implements finds and checks it too: the
  gate covers its own classifier.

## 0.17.0

### Minor Changes

- The content screen's allow file accepts a `generated <path-regex>` record: a path declared as
  regenerated data is still read and still screened, but vocabulary-class patterns drop for it,
  while secret-class patterns and the machine-path check stay. The exempted paths are named in the
  output, so a clean run never reads as fully screened. Provenance (reason, date, author) is
  required.

### Patch Changes

- 2bceef1: The `etymd fleet` gate-drift check now derives the pre-push audit tier the same way
  `etymd gates` does. In a repo where no risk-tier rule can fire (no package manifest, no state
  doc) the generator lowers the audit line to `--fail-on gap`, but the drift comparison planned
  with the raw config tier (`risk`), so every repo of that shape carried a permanent `gate-stale`
  finding that the action it named could not clear. The derivation now lives in `planWorkflow`
  itself, where the hook is built, so the drift check, `etymd init` and the programmatic surface
  generate identical bytes; a tier the repo pinned in config is still never lowered.
- 7221fea: The content screen's machine-path rule now fires only at a path boundary (line start,
  whitespace, a quote, `=`, `(`, `[` or `:`), so a home path inside a longer token or a URL, such
  as a test fixture's temp root or a docs URL with a home segment, no longer prints the same
  advisory line on every push. A bare `/Users/<name>/…` or `/home/<name>/…` still hits.

## 0.16.0

### Minor Changes

- dc77a1f: `contract.milestones` and `etymd fleet board`: a project declares its plan in
  `MILESTONES.md` (`# Milestones`, then the header row
  `| id | milestone | goal | status | next | effort | depends-on |`), and the sweep files a gap
  when a declared file is absent or off-shape; `fleet add` registers the file when present.
  `fleet board --initiatives <file> --out <file>` renders every project's rows plus a ranked
  initiatives table and totals, deterministic, with `profile: "guarded"` entries excluded and
  exit 1 on holes.
- b3fb81a: The manifest's second profile is now `guarded` (manifests written by 0.15 or earlier
  carry a different value for it), with every derived name following: `guardedHosts` in the local file, `--profile guarded`, the
  `guarded/<name>/` persistence zone beside the manifest, and the checks on the manifest's own
  entries. There is no alias for the old value: a manifest still carrying it fails `fleet check`
  and names the entry. The feature is a second workspace for entries the tool must not write
  into; its entries stay alias-only and machine-pinned.
- 79af085: `etymd propose` scores the sweep's improvement findings and recurring classes against
  a rubric file of `criterion: <weight>` labeled lines (criteria: severity, economy, confidence,
  breadth; an unknown criterion is refused quoting the line) and emits deterministic, read-only
  `proposal/1` records carrying the score, the fired rubric lines, and an implications block
  (projects, files, gates, reversibility) extracted from finding evidence. Entries with
  `profile: "guarded"` are excluded from the output entirely. Options: `--manifest` (fresh
  read-only sweep) or `--from <fleet.json>` (stored sweep), plus `--json`.

## 0.15.0

### Minor Changes

- 6f40a7d: `etymd premise "<task>"` treats the task you hand an agent as an instruction too.
  Every path, script, well-known doc and decision id the task names is verified against the repo,
  and a missing thing the task is about ranks as risk; a brief hands the agent the premises only
  it can verify. Flags: `--file <path>` (`-` reads stdin), `--json` (schema `premise/1`),
  `--no-brief`, `--fail-on <tier>`; zero trace in a repo that never opted in, and no ledger.
  Prose is read with stricter rules than a code span (a script needs the `run` form, a directory
  claim needs a first segment that exists, a host name is a URL), and every class left as prose
  is disclosed.

## 0.14.0

The generated hooks move from v8 to v12 (`PACK_VERSION`); run `etymd gates` to regenerate every
generated hook and script. Versions 9, 10 and 11 were claimed by work that was reworked before
release and stay retired, so a version cited in a baseline always means exactly one release.

### Minor Changes

- 3056213: Three fixes to the generated gates and the onboarding flow:

  - zsh shebangs are excluded from the shellcheck scan, since shellcheck cannot parse zsh (SC1071
    is a parser-level error no inline directive silences); the hook prints the exclusion (count +
    reason) at run time instead of going quiet about coverage.
  - `~/` home paths are no longer repo file references, so prose like "global rules in
    `~/.claude/CLAUDE.md` apply on top" no longer demands a repo file that was never meant to
    exist; home-path mentions of well-known docs are skipped and disclosed like absolute tokens,
    and one ordinary mention still makes the doc a live claim.
  - `init` no longer scaffolds `AGENTS.md` unasked: the scaffold is opt-in via `--with-agents`,
    and interactive runs still ask first.

- aab88c5: A content gate that cannot run is now caught, and says why. The hooks resolve their
  checker at run time, from outside the repo, so whether the gate will actually run is the one
  thing reading the hook cannot tell you; when the resolved checker did not understand `screen`,
  the commit hook failed closed on that program's own bare error, while the push hook, advisory
  by design, skipped its whole-tree pass in silence. Two changes:

  - After a failed screen, and only then, the hook asks the checker whether it understands
    `screen` at all; if it does not, it prints a line naming the version floor (`screen` needs
    etymd 0.11+) and the override, instead of leaving the checker's unexplained "unknown command"
    as the last word. A screener reporting a real finding is left to speak for itself.
  - `etymd audit` and `etymd doctor` now check reachability: gate integrity resolves the screen
    runner exactly as the hook would and reports a risk-tier finding when a checker resolves but
    cannot screen. No checker installed stays the designed no-op, disclosed and never a finding.

- 6536081: Generated hooks no longer guess at the content screener by path. The old resolution
  included a bare `[ -x ./dist/cli.js ]` check ahead of the `etymd` on PATH, so any repo that
  builds its own binary there had the hook invoke that binary as the screener: it does not know
  `screen`, so the commit hook failed closed on every commit while the push hook skipped its
  whole-tree pass in silence. Resolution is now `CONTENT_GATE`, then the `etymd` on PATH; the
  dev-build arm remains for the repo that develops the screener itself, decided at generation
  time from the manifest name and emitted nowhere else; regenerate with `etymd gates`, and a repo
  needing a different runner for one invocation still has `CONTENT_GATE`.

- 0c0bcc6: Generated pre-push steps run scrubbed of git's exported `GIT_*` environment. Git
  exports `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and more to every hook it runs, and a
  child `git` that inherits them ignores its cwd, so a test suite that builds fixture
  repositories by shelling out to `git` could operate on the real repository while the same suite
  outside a hook was harmless. Every gate step now runs through a `run_gate()` helper that strips
  each exported `GIT_*` name found in the environment, not a fixed list; the audit and shellcheck
  steps stay unscrubbed, and the `.local` companion note documents the wrap so a hand-written
  guard can scrub the same way; existing hooks pick this up on the next `etymd gates` run.

### Patch Changes

- 1cae71b: Context economy counts a file once when two instruction names are the same file.
  `AGENTS.md` symlinked to `CLAUDE.md` used to be measured under both names, doubling the
  reported always-loaded footprint and firing the heavy-file finding twice for one file.
  Candidates resolving to the same inode (symlink or hardlink) are now counted once and reported
  under every name they answer to, in `etymd audit` and `etymd context` alike, with the merge
  stated in the lens disclosures.

## 0.13.0

### Minor Changes

- 9b45d54: The content screen's machine-path check now also skips on upstream-owned files. The
  upstream-ownership exemption already skipped vocabulary-class patterns on files byte-identical
  to public upstream, but the absolute-home-path check still fired on them, so a fork syncing a
  container-based project kept blocking on generic container paths (`/home/<user>/...`) that are
  already public upstream and never name the local machine. The machine-path check is now skipped
  for upstream-owned files exactly like vocabulary-class patterns; secret-class patterns stay
  absolute on every file, and the machine-path check still fires on all other files unchanged.

## 0.12.0

### Minor Changes

- 060c50b: Forks can exempt upstream-owned files from vocabulary-class patterns, so a sync that
  stages hundreds of upstream files is not blocked by patterns matching ordinary wording in
  upstream's own already-public docs.

  - **Pattern classes.** A `# class: vocabulary` directive in the pattern file marks the patterns
    beneath it as vocabulary; everything else stays `secret`. Files with no directive are
    unchanged: every pattern absolute.
  - **Upstream ownership by blob identity.** With `--upstream <remote>` or
    `git config etymd.upstream <remote>`, a staged or tree file whose content matches any blob at
    the tips of `refs/remotes/<remote>/*` is upstream-owned, and its vocabulary-class patterns
    are skipped; secret-class patterns and the machine-path check stay absolute everywhere.
    Matching is by blob sha across all upstream refs, so a file copied verbatim to a different
    path is still recognised, and a file the fork modifies is screened in full.
  - **Fails closed and loud.** If the upstream ref cannot be read (a rebuild dropped the remote),
    nothing is exempted and a one-line notice says so; the config signal persists, so the fork
    still knows it is a fork.

## 0.11.0

### Minor Changes

- 1193d71: Content screen: allow-file entries carry provenance, and the environment bypasses are
  gone.

  - Repo-level exceptions now live in `.etymd-screen-allow` (the previous `.artifact-check-allow`
    is still honoured) as records of labeled lines: `pattern`, `reason`, `date`, `author`. The
    pattern is the rest of its line, verbatim, and may contain any character, `|` included.
  - An entry naming the repo itself needs no provenance (a bare `^widget$` line is a complete
    record); anything else missing a field is reported and does not apply.
  - The environment bypasses `CONTENT_GATE_PREPUSH` and `ARTIFACT_CHECK_SKIP` are removed; the
    allow file is the one bypass path left, and every entry in it says who exempted what, when,
    and why.
  - Generated hooks now resolve their screener in a defined order: an explicit `CONTENT_GATE`,
    then the repo's own `./dist/cli.js` when it builds one, then the `etymd` on PATH. Run
    `etymd gates` to pick up the v8 generated hooks.

### Patch Changes

- 652a353: Dependency advisories, 2026-08 batch: vitest 2.1.8 → 4.1.10, @changesets/cli
  2.27.11 → 2.31.1, tsup 8.3.5 → 8.5.1, plus in-range transitive fixes (js-yaml, nanoid,
  postcss, tmp); all 260 tests pass on vitest 4 unchanged. One low stays open: esbuild
  0.27.3–0.28.0 allows an arbitrary file read when its development server runs on Windows,
  reached only through tsup (which pins `^0.27.0`); it clears once a tsup release carries esbuild
  0.28.
- 9521732: A clean `etymd screen` run now reports itself, with the file count. A clean run used
  to print nothing, so from inside a hook, where the exit code is the only other signal,
  "silent" and "never looked" were indistinguishable. Every run now prints its summary line
  (scope, files scanned, binary skipped) and a clean run says so; hooks gain one line per
  successful commit, and a silent screen remains possible only where the screener is absent,
  which the tool already reports as inert rather than clean.

## 0.10.0

### Minor Changes

- 2efbd34: `etymd gates` can now check the commit subject against Conventional Commits, at the
  commit-msg hook the content screen already used; run `etymd gates` to pick up the v7 generated
  hooks. The check is off unless you ask for it: set `gates.commitFormat: true` in
  `.etymd/config.json`; anything else, including leaving the key out, writes exactly the hook you
  got before, since this is the one generated check that needs nothing installed and would
  therefore run for everyone who clones your repo. Where it is on, it is a format check, not a
  taste check: an over-long subject is advice and never blocks, and the subjects git writes for
  you (merge, revert, fixup, squash, amend) are exempt.

### Patch Changes

- 5104394: The content screen recognises a repo's own name however the pattern spells it. The
  self-name exemption compared a pattern's raw source to the repo's directory name, so
  word-anchored patterns like `\bwidget\b` never matched and the exemption silently stopped
  applying: the repo began reporting its own `package.json`, its own contract titles and its own
  storage keys as leaks. A pattern is now exempt when the single string it matches is one of the
  names the repo can prove is its own (the union of the directory, the `name` in `package.json`
  with the npm scope stripped, and the basename of the `origin` remote), with word anchors
  accepted; any pattern that can match more than one string (a class, a quantifier, an
  alternation) is never exempt, and where no name can be read, every pattern stays active.

## 0.9.1

### Patch Changes

- 91ddb97: The content screen skips binary files, and says how many were skipped. Short patterns
  match inside compressed bytes by accident and surface as a "line" of mojibake, so every pattern
  added to a file raised the false-positive rate across every repo that holds assets. Files whose
  first 8KB contain a NUL byte are now skipped rather than screened, and the count is reported in
  the summary header (`· N binary skipped`), so "no findings" can never quietly mean "the bytes
  were never looked at".

## 0.9.0

### Minor Changes

- 35dbeab: State documents are checked for truth, not only for age: the instruction-truth lens
  runs its command-claim and path-claim checks over detected state docs and resolves their
  `D-NNN` decision references against the repo's decisions file, so a citation of an entry that
  was never written is a gap finding. References naming another record ("peer D-050") and
  citations against directory decision conventions are skipped and disclosed, never accused.
  Script claims are also now checkable in repos with no package manifest at all, where nothing
  could ever satisfy them.

## 0.8.0

### Minor Changes

- bad1380: `etymd gates` no longer writes a gate that cannot fail. It derives whether any
  risk-tier finding is reachable in the repo (a package manifest to contradict, a state document
  to fall behind); where none is, the generated hook drops to `--fail-on gap`, and the output
  says so and why. A `failOn` recorded in `.etymd/config.json` is never adjusted, and `gates` now
  states which tier it wrote and where that tier came from; the config key was previously
  unmentioned anywhere in its output.
- e873664: Declared-field checks are forward-only from the marker's position, not from the file.
  A decisions file that declares required entry fields mid-life no longer demands them from
  entries appended above the marker; the built-in `Scope:` check shares the same gate, while
  `Revisit:` keeps whole-file reach, since it fires only where the entry already wrote a date
  down. Entries exempt by position are counted and named in the lens disclosures.

## 0.7.0

### Minor Changes

- d27d635: Decisions records can require fields of their own. A decisions file that already opts
  into per-entry format checks with a marker can append field names to it,
  `<!-- decisions-format: 1 fields=Owner,Rollback -->`, and every entry after the marker must
  carry each one; `Owner:` and `**Owner:**` both count. Declarable names are letters, digits,
  spaces, `-` and `_`; a name that cannot be used as a field, a marker version this build does
  not know, and a redeclared `Scope` are each disclosed in the lens report. A marker without
  `fields=` behaves exactly as before, pre-marker entries stay untouched, and the declaration
  lives on the marker so a repo can keep two decision records with different obligations.

## 0.6.0

### Minor Changes

- 47c5032: Local gates: the tool now reads and rewrites what it generated, instead of guessing
  about it.

  - `gate-integrity` follows the `<hook>.local` include: each generated hook opens by sourcing a
    sibling companion (`.githooks/<hook>.local`), a file etymd never reads, writes or
    regenerates, so a check placed there previously ran on every push while being reported as
    enforced only in CI. The lens now resolves the companion for `pre-commit`, `pre-push` and
    `commit-msg`, counts what it enforces, and reports a present-but-not-executable companion as
    inert, named, with the `chmod +x` that would make it run.
  - A stale generated hook is no longer indistinguishable from a hand-edited one. Generated shell
    files carry a stamp as their last line whose digest covers the file minus that line: a file
    that still hashes to its own stamp is byte-for-byte what etymd wrote and is regenerated
    freely, while any edit breaks the match and the file is kept. The plan tags a stale file
    `[stale]` and says it is regenerating, and says why it is keeping the others; a hook
    generated before the stamp existed is kept, now with the reason and the way out stated, and
    one regeneration makes it provable from then on.
  - Provenance applies to everything etymd generates, not just hooks. The `AGENTS.md` scaffold is
    stamped too, in an HTML comment; its stamp replaces the bare `<!-- etymd pack vN -->` line,
    carrying the same version plus the provenance. `.etymd/config.json` stays excluded, since it
    holds the user's recorded decisions and is merged into rather than generated.
  - New finding `gate-integrity/companion-not-executable` (tier `gap`): a `<hook>.local` that a
    hook calls, that exists, and that provably lacks the execute bit, so the check inside is
    skipped silently on every run. The action names both halves of the fix, since `chmod +x`
    alone does not survive a fresh clone; "not executable" is trusted only where the hook beside
    it has the bit, and where that cannot be established the checks are counted and the
    uncertainty is disclosed.
  - The `etymd fleet` sweep no longer reports a provably hand-edited gate as drift under one
    finding whose action, "re-run `etymd gates`", does not work for a hand-edited hook; it
    discloses it as a customisation, while stale and unstamped gates stay in the finding, since
    being unable to prove a file was touched is not evidence that it was.
  - `PACK_VERSION` moves to 6: the generated files change meaning.

### Patch Changes

- `yaml` moves from 2.7.0 to 2.9.0, clearing GHSA-48c2-rrv3-qjmp (stack overflow on deeply
  nested collections) from the dependency tree of everyone who installs etymd. The lens that
  parses CI files already wrapped every `YAML.parse` so that a hostile deeply nested
  `.gitlab-ci.yml` was caught and disclosed as a parse error rather than crashing, so the bump is
  about not shipping a known-vulnerable dependency.

## 0.5.0

### Minor Changes

- e265713: `fleet add --profile guarded` now records the alias-to-directory mapping too, not just
  the entry. An entry with `profile: "guarded"` in the tracked manifest is deliberately
  alias-only (no path, no remote), so it resolves to nothing on its own, and registering only
  that half left a dangling entry that `fleet check` reported immediately. The mapping is written
  `~`-relative (so the local manifest stays portable between machines), merged into the existing
  document (so hand-maintained entries survive), and written before the tracked entry;
  registration refuses if the local manifest is not gitignored, and refuses rather than overwrite
  mappings when the file exists but is not valid JSON.
- e8ed2ba: `fleet add` no longer records a remote URL in the manifest. Nothing in the tool ever
  read the field back, and a raw remote URL carries the host and the internal group path where
  `path` carries a bare directory name, so removing the field retires that disclosure class
  outright. Existing entries that already carry a remote are left alone.

## 0.4.2

### Patch Changes

- 88492b5: Fix: `fleet add --profile guarded` was silently ignored, registering such repos as
  personal; the personal branch records `path` and the raw `remote`, writing the host and its
  internal group structure into a manifest that is tracked and pushed. The CLI now reads the
  merged option view, so the flag works in any position. `fleet add` also refuses outright when
  the target's remote matches a host declared in `guardedHosts` while the profile is not
  `guarded`: the manifest already knows which hosts belong to entries the tool must not write
  into, so the tool has every fact needed to prevent the mistake without anyone remembering a
  flag.

## 0.4.1

### Patch Changes

- 821f144: Fix: the shell gate now actually prints the sub-warning findings it documented. The
  generated hook previously ran only `shellcheck -S warning` and discarded everything below that
  bar. It now runs a second, non-blocking pass after the blocking one; the result is captured
  into a variable and explicitly tolerated with `|| true`, so it has no path to the exit code,
  and the blocking bar is unchanged; generated hooks v5.

## 0.4.0

### Minor Changes

- 59c506d: Gate the shell surface: `etymd gates` now installs a shellcheck step in repos that
  have one. The scan counts tracked files a shell executes (`facts.shell.scripts`), by extension
  and by shebang, and the generated pre-push gains a shellcheck step when that count is non-zero;
  the install summary lists the step too. Scripts are re-discovered inside the hook at push time,
  by shebang over tracked files, never baked in as a list; a missing shellcheck binary is a loud
  skip that names the install command, never a quiet pass; and the blocking bar is severity
  `warning`, with style and info printed as advice; generated hooks v4.

## 0.3.2

### Patch Changes

- A truth finding from any lens now reaches a `doctor` run: `doctor` filters to truth-only, and
  it used to filter at the lens level, so `gate-integrity` was skipped entirely and its
  `hooks-not-wired` finding (tier: risk, "tracked hooks exist but never run") was invisible in
  the one view meant to catch it. `kind` now lives on the Finding, defaulting to the lens kind
  when a finding does not set its own, and the `--truth` filter operates at the finding level
  after every lens has run, so nothing objective is invisible. Also in this release: CI proves
  the publish tarball's exact manifest on every push (packagers ignore `.gitignore`, so a stray
  local file can ship while every git-scoped check stays green), and the generated hook
  companions (`.githooks/<hook>.local`) ship in this repo as a worked example of the
  resolve-by-name convention.

## 0.3.1

### Patch Changes

- Regeneration keeps what a repo already had, and a manifest can declare that a repo has no
  gates.

  - Preservation moved into the generator: `etymd gates` kept a test step an existing hook
    already ran, but every other caller did not, including the `etymd fleet` gate-drift check,
    which compared each repo against a hook missing checks the repo really runs and reported
    permanent false drift.
  - `gates: "none"` in a fleet manifest declares that generated gates are deliberately absent,
    for a prose repo with nothing mechanically checkable or one that gates itself by hand; the
    absence is disclosed rather than hidden, and an undeclared absence still reports.
  - A hand-written `.etymd/config.json` no longer crashes the generator: setting only
    `gates.failOn` used to throw.
  - The publish gate points at the committed script: `prepublishOnly` resolving a bare
    `artifact-check` from `PATH` meant the hook guarding what actually ships was silently absent
    for every clone but one.

## 0.3.0

### Minor Changes

- Content screening, a registration gate, and gates that can be regenerated without loss.

  - **`etymd screen`** offers four scopes for the four ways content leaves a repository:
    `--staged` (a commit), `--message` (the message, which the staged scan cannot see), `--tree`
    (everything tracked), and `--dir` (an unpacked build artifact; `npm` and `vsce` ignore
    `.gitignore`, so a local file can ship to users while every git-scoped check passes). It
    ships no patterns: you supply a pattern file, and without one the command is inert and says
    so, rather than reporting clean for a check it did not run. A repository naming itself is
    exempt, and a repo-level allow file covers lines that cannot carry an inline marker.
  - **`etymd gates`** generates all four hooks, including a `commit-msg` hook and a publish-time
    screen wired to the key the project's publish route actually runs (`vsce` ignores
    `prepublishOnly`). Generated hooks resolve the screener at run time and no-op when it is
    absent, so the same file is safe to commit to a public repository.
  - **Your own checks live beside the generated ones.** Each hook calls `.githooks/<hook>.local`
    if it exists, a file etymd never reads, writes, or regenerates; regeneration no longer forces
    a choice between accepting the generated hooks and keeping your own guards, and it will not
    drop a test step an existing hook already ran.
  - **Setup is one keystroke.** `gates` shows a plan with every derivation stated and asks once;
    `customize` reaches each choice. Answers record to `.etymd/config.json`, where
    `gates._why.<field>` can carry the reason a value is what it is, dropped automatically when
    the value it explains changes.
  - **`etymd fleet add`** registers a project, prompting for what no scan can derive and
    refusing to write an incomplete entry. Manifests listing several repositories gain a
    mandatory `trust` level on entries other than `profile: "guarded"` (absence is a finding,
    never a silent default), a manifest-level `orientation.root` replacing per-entry links, and a
    gate-drift check that reports a repository missing a gate its siblings install.

## 0.2.2

### Patch Changes

- 7bc6cf5: Gate integrity: scripts are detected regardless of how the package manager is
  invoked. Script expansion used to guess the script name positionally, which only held for
  `npm run x`, `yarn x` and `pnpm x`; shapes like `pnpm run typecheck`, `pnpm -s typecheck` or
  `pnpm --filter @scope/pkg test` expanded to nothing, so a pre-push hook running
  `pnpm run typecheck` reported as having no typecheck at all. Expansion now scans the
  invocation's tokens for a name that is a known script: package-manager built-ins are excluded,
  so `npm ci` is never read as running a `ci` script; `test` and `start` stay recognised as the
  shortcuts they are; `exec`/`dlx` end the scan, since what follows is a binary; and `npx` is
  only scanned for `run-s`/`run-p`/`npm-run-all`.

## 0.2.1

### Patch Changes

- 983c0e5: `etymd fleet` sweep: recurring classes, and `placement: "none"` honored.

  - The sweep report groups open findings by their class prefix and lists every class present in
    two or more projects, worst tier first; `--json` gains a `recurringClasses` array (schema
    still EXPERIMENTAL through 0.2.x).
  - A registry entry declaring `placement: "none"`, its contract files legitimately absent, no
    longer gets the absence re-reported every sweep; a standalone `etymd audit` in such a repo
    still reports it, correctly, since no declaration is in scope there. Tier counts summarize
    the filtered list.

## 0.2.0

### Minor Changes

- a336902: Fleet mode: the truth guard across your repositories (the registry and
  `fleet --json` schemas are EXPERIMENTAL through 0.2.x).

  - New `state-freshness` truth lens: state and decisions artifacts are dated by git committer
    dates only, never mtime; staleness is relative, so a dormant repo's old state is current; a
    state character budget measured against the size at which some agent harnesses truncate a
    loaded file; marker-gated decisions format checks (`Scope:`, duplicate or out-of-order
    `D-NNN` ids, past `Revisit:` dates reported as due review debt); ADR conventions
    (`docs/adr/`, `docs/decisions/`, `NNNN-*.md`) recognized natively.
  - New `etymd fleet` command family. The sweep runs a read-only audit per registered repo
    (`--manifest` required unless the cwd holds `registry.json`; no env var, no global pointer)
    and renders one line per project with a delta against `last.fleet.json`, with detail only
    for new or risk findings. `fleet check` validates the manifest pair alone (dangling
    mappings, duplicate names, privacy leaks, machine paths). `fleet dismiss` and `fleet accept`
    resolve a project's finding from any cwd.
  - The manifest loader resolves both the registry pair (`registry.json` plus gitignored
    `registry.local.json`) and the older two-file manifest format (`sources.json` plus
    `sources.local.json`); entries with `profile: "guarded"` are opaque aliases resolved only
    through the local file, and every resolution failure is disclosed, never silently skipped.
  - Persistence invariants: the sweep never creates `.etymd` anywhere; `--persist-ledgers` only
    persists into personal repos that already opted in; worktrees of entries the tool must not
    write into take zero writes under every flag combination, their findings persisting (and
    staying dismissible) at `<manifestDir>/guarded/<name>/.etymd/`; and no content resolved from
    those entries ever lands under the manifest repo's tracked paths.
  - Findings on the manifest's own entries (lens id `fleet-manifest`): contract files of entries
    the tool must not write into found inside their worktree; checkouts under the manifest root
    whose remotes belong to such entries but which are not registered; tracked `/Users/` paths
    in the manifest's own repo; private identifiers inside `trust: "public-repo"` entries; commit
    emails from hosts listed in `guardedHosts` on personal entries.
  - Fork-aware freshness: entries with `upstream` are dated on fork-authored commits only
    (`HEAD --not --remotes=<upstream>`), with a disclosed fallback when the remote is absent.

## 0.1.0

First public release.

The truth guard for agent instruction files: **keep your agent instructions true**. (An earlier
prototype, under the package's former name, was a broader workflow installer.)

- `etymd audit`: verify every instruction claim against the actual repo, through three lenses.
  - **instruction-truth**: command claims vs `package.json` scripts, path claims vs the tree,
    package-manager consistency, cross-reference integrity, and drift vs the committed baseline,
    over AGENTS.md, CLAUDE.md, GEMINI.md, Copilot instructions, Cursor rules, and skills.
  - **gate-integrity**: the CI ↔ local gate inventory (GitLab incl. `!reference`, includes and
    script-less jobs; GitHub; husky modern and v3; lint-staged) with honesty rules: advisory jobs
    are never gates, unseen templates are disclosed, server-side thresholds are named as such.
  - **context-economy**: the always-loaded footprint in words and tokens, plus extraction
    candidates.
  - Ranked findings (risk → gap → polish) with evidence; a committed ledger (resolved, regressed,
    dismissed-never-resurfaces); lens-coverage reporting; `--fail-on <tier>` for CI.
- **Excluding a file never resolves its tracked findings.** A finding missing from a scoped run
  is absent because nobody looked, not because it was fixed: the ledger holds those entries open
  and the diff reports them as held rather than folding them into "N resolved".
- **`init` baselines the repo it leaves behind**: it re-scans after writing its scaffold, so
  deleting the scaffold later registers as drift.
- **The committed baseline carries no machine path**: the scan root is elided on write, and a
  baseline written by an older etymd is detected and disclosed with the fix: `etymd approve`.
- **`.etymd/config.json`** (optional, committed): `instructions.include` and
  `instructions.exclude` globs scope which instruction files are audited, and
  `context.perFileWords` / `context.totalWords` set the economy budgets per repo. Excluded files
  are counted and named in the disclosures, and malformed config is disclosed, so narrowing an
  audit can never quietly buy a clean report.
- `etymd init`: approve the committed baseline, gitignore the cache, scaffold a minimal
  `AGENTS.md` only where none exists; never overwrites.
- `etymd doctor`: alias for `audit --truth`. `etymd context`: the per-file always-loaded
  footprint view. `etymd gates`: local git-hook gates built from the repo's own check commands
  (writers can never enter the gate). `etymd scan`: the deterministic detectors. `etymd brief`:
  the agent briefing for the semantic layer.
- Zero-trace guarantee: read-only probes of foreign repos write nothing.
