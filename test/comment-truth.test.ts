import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { scanProject } from "../src/core/scan.js"
import { git } from "../src/core/util.js"
import type { LensContext, LensReport } from "../src/engine/finding.js"
import { commentTruthLens } from "../src/lenses/comment-truth.js"
import { commentStyleFor, extractComments } from "../src/lenses/instruction-truth/comments.js"

const pExecFile = promisify(execFile)

let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "etymd-comments-"))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(rel: string, contents: string) {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, contents, "utf8")
}

/** git init + stage: `git ls-files` reads the index, so no commit is needed. */
async function gitStage() {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  }
  await pExecFile("git", ["init", "-q"], { cwd: dir, env })
  await pExecFile("git", ["add", "-A"], { cwd: dir, env })
}

async function runComments(): Promise<LensReport> {
  const facts = await scanProject(dir)
  const ctx: LensContext = { root: dir, facts, profile: "solo", baseline: null }
  return commentTruthLens.run(ctx)
}

describe("comment extraction", () => {
  it("extracts line and block comments with their line numbers", () => {
    const spans = extractComments(
      ["const a = 1 // first", "const b = 2", "/* block", "spanning */", "const c = 3"].join("\n"),
      commentStyleFor("x.ts") as object,
    )
    expect(spans).toEqual([
      { text: " first", line: 1 },
      { text: " block\nspanning ", line: 3 },
    ])
  })

  it("does not read string content as comments (URLs, quotes, templates)", () => {
    const source = [
      'const url = "https://x.dev/a//b"',
      "const s = 'not // a comment'",
      "const t = `multiline",
      "template // stays string`",
      "const ok = 1 // real comment",
    ].join("\n")
    const spans = extractComments(source, commentStyleFor("x.ts") as object)
    expect(spans).toEqual([{ text: " real comment", line: 5 }])
  })

  it("skips python docstrings and reads hash comments", () => {
    const spans = extractComments(
      ['"""docstring with # inside"""', "x = 1 # real", 'y = "str # not comment"'].join("\n"),
      commentStyleFor("x.py") as object,
    )
    expect(spans).toEqual([{ text: " real", line: 2 }])
  })

  it("treats -- followed by whitespace as a SQL comment, not arithmetic", () => {
    const spans = extractComments(
      ["SELECT a--b", "SELECT a -- comment"].join("\n"),
      commentStyleFor("x.sql") as object,
    )
    expect(spans).toEqual([{ text: " comment", line: 2 }])
  })

  it("gives css block comments only, and scss both styles", () => {
    expect(extractComments("a { } // not css", commentStyleFor("x.css") as object)).toEqual([])
    expect(extractComments("a { } // scss line", commentStyleFor("x.scss") as object)).toEqual([
      { text: " scss line", line: 1 },
    ])
  })

  it("does not read a JS regex literal's pattern as a block comment", () => {
    // `/^\\/*/` contains `\\/*` — a scanner without regex awareness opened a block comment there
    // and swallowed the code after it, manufacturing claims from live code.
    const source = [
      'const p = s.replace(/^\\/*/, "")',
      'const q = r.replace(/a[/]\\//, "x")',
      "const ok = 1 // real comment",
    ].join("\n")
    const spans = extractComments(source, commentStyleFor("x.ts") as object)
    expect(spans).toEqual([{ text: " real comment", line: 3 }])
  })

  it("keeps JS division as division — no phantom comments, none lost", () => {
    const source = [
      "const a = total / count",
      "const b = half /2",
      "// comment",
      "const c = a / b",
    ].join("\n")
    const spans = extractComments(source, commentStyleFor("x.ts") as object)
    expect(spans).toEqual([{ text: " comment", line: 3 }])
  })

  it("reads shell # comments only at the start of a word", () => {
    // `${f#prefix}` strips a prefix — it is parameter expansion, not a comment, and reading it
    // as one turned path-shaped pattern text into findings.
    const source = [
      "f=${f#src/app/legacy/}",
      "n=$#",
      "echo hi # real comment",
      "echo a#b",
      "echo a;# also a comment — new word after the metacharacter",
    ].join("\n")
    const spans = extractComments(source, commentStyleFor("x.sh") as object)
    expect(spans).toEqual([
      { text: " real comment", line: 3 },
      { text: " also a comment — new word after the metacharacter", line: 5 },
    ])
  })

  it("keeps YAML mid-word # (URL fragments) out of comments", () => {
    const spans = extractComments(
      "url: http://x.dev/a#frag\nkey: v # comment\n",
      commentStyleFor("x.yml") as object,
    )
    expect(spans).toEqual([{ text: " comment", line: 2 }])
  })

  it("maps Dockerfile and lockfile basenames", () => {
    expect(commentStyleFor("deploy/Dockerfile")).toBeTruthy()
    expect(commentStyleFor("pnpm-lock.yaml")).toBeNull()
    expect(commentStyleFor("README.md")).toBeNull()
  })
})

describe("comment-truth lens", () => {
  it("reports a deleted decision, a renamed script, and a moved path — one finding each, with file and line", async () => {
    await write(
      "package.json",
      JSON.stringify({ name: "shape-demo", scripts: { "build:new": "node nothing" } }),
    )
    await write("DECISIONS.md", "# Decisions\n\n## D-001 Keep it small\n\nBody.\n")
    await write(
      "src/app.ts",
      [
        "// See src/legacy/config.ts for the old wiring.",
        "// Per D-002 the runner changed.",
        "// Rebuild with npm run build:old.",
      ].join("\n"),
    )
    // An installed tree (node_modules present) is what makes an unknown command checkable.
    await write("node_modules/.gitkeep", "")
    await gitStage()

    const report = await runComments()
    const claims = report.findings.map((f) => `${f.tier} ${f.claim}`).sort()
    expect(claims).toEqual([
      "gap src/app.ts:1 references `src/legacy/config.ts` — it does not exist in the repo",
      "gap src/app.ts:2 cites D-002 — no such entry exists in DECISIONS.md",
      "risk src/app.ts:3 tells agents to run `build:old` — no such script exists",
    ])
    // The dead-ref finding carries the searched decisions files as a field, so the ledger
    // entry states its scope instead of leaving the reader to guess it.
    const deadRef = report.findings.find((f) => f.id.includes("dead-decision-ref"))
    expect(deadRef?.checkedAgainst).toEqual(["DECISIONS.md"])
  })

  it("does not flag an illustrative id run in a comment, while a genuine dead citation still fires", async () => {
    // The real case: a comment explaining a duplicate-order repair cites "(D-001, D-002,
    // D-001)" — wrapped across two comment lines — as the SHAPE it fixed. The ids are an
    // example sequence, chosen precisely because the record starts at D-003; a citation never
    // cites one ruling twice in one breath. The same-line form and the wrapped form must both
    // read as examples, while D-004 beside them is a real citation of a missing entry.
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    await write(
      "DECISIONS.md",
      "# Decisions\n\n## D-001 Keep it small\n\n## D-003 Use the runner\n",
    )
    await write(
      "src/app.ts",
      [
        "// A descending DUPLICATE (D-001, D-002,",
        "// D-001) reported the collision but never the disorder.",
        "// A same-line example reads the same: (D-009, D-008, D-009).",
        "// Per D-004 the runner changed.",
      ].join("\n"),
    )
    await gitStage()

    const report = await runComments()
    const deadRefs = report.findings.filter((f) => f.id.includes("dead-decision-ref"))
    expect(deadRefs.map((f) => f.claim)).toEqual([
      "src/app.ts:4 cites D-004 — no such entry exists in DECISIONS.md",
    ])
    expect(report.disclosures.some((d) => /illustrative run/.test(d))).toBe(true)
  })

  it("PINNED: an illustrative run silences only its own comment — a genuine dead citation elsewhere still fires", async () => {
    // The failure being fixed: illustrative ids were pooled across the whole file, so an
    // example sequence in one comment silenced a REAL citation of the same number in
    // another — the dead reference vanished from the report though nobody touched it, and
    // the ledger read it as fixed. The sets are per logical comment now.
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    await write("DECISIONS.md", "# Decisions\n\n## D-001 Keep it small\n")
    await write(
      "src/app.ts",
      [
        "// The wrapped example shape we repaired: (D-002, D-003,",
        "// D-002) never cites a ruling twice in one breath.",
        "",
        "// Per D-002 the runner changed.",
      ].join("\n"),
    )
    await gitStage()

    const report = await runComments()
    const deadRefs = report.findings.filter((f) => f.id.includes("dead-decision-ref"))
    expect(deadRefs.map((f) => f.claim)).toEqual([
      "src/app.ts:4 cites D-002 — no such entry exists in DECISIONS.md",
    ])
  })

  it("reports nothing for a repo whose comments are all true", async () => {
    await write(
      "package.json",
      JSON.stringify({ name: "shape-demo", scripts: { "build:new": "node nothing" } }),
    )
    await write(
      "DECISIONS.md",
      "# Decisions\n\n## D-001 Keep it small\n\n## D-002 Use the runner\n",
    )
    await write(
      "src/app.ts",
      [
        "// See src/live/config.ts for the wiring.",
        "// Per D-001 we keep it small.",
        "// Rebuild with npm run build:new.",
        'const url = "https://cdn.example.com/x";',
        "// The input/output/ phrase and example.com/foo.ts stay prose.",
        "// A bare pnpm build mention is a phrase, not an invocation.",
        "// Fetched from https://cdn.example.com/dump — see src/dump.ts.",
        "// No CLAUDE.md exists here.",
        "// The app:src/x.ts token belongs to another scope.",
      ].join("\n"),
    )
    await write("src/live/config.ts", "export const config = 1\n")
    await write("node_modules/.gitkeep", "")
    await gitStage()

    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.some((d) => /bare `pnpm X`/.test(d))).toBe(true)
    expect(report.disclosures.some((d) => /slash-joined phrase/.test(d))).toBe(true)
    expect(report.disclosures.some((d) => /host name/.test(d))).toBe(true)
    // The skip classes the shared checks reach in comments are disclosed here too, never
    // silently dropped — each line below names one the instruction lens already discloses.
    expect(report.disclosures.some((d) => /beside the URL they are fetched from/.test(d))).toBe(
      true,
    )
    expect(
      report.disclosures.some((d) => /only to say it deliberately does not exist/.test(d)),
    ).toBe(true)
    expect(report.disclosures.some((d) => /namespace label/.test(d))).toBe(true)
  })

  it("collapses many comments citing one dead decision into one finding with example lines", async () => {
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    await write("DECISIONS.md", "# Decisions\n\n## D-001 Keep it small\n")
    await write(
      "src/app.ts",
      ["// D-009 first", "// D-009 second", "// D-009 third", "// D-009 fourth"].join("\n"),
    )
    await gitStage()

    const report = await runComments()
    expect(report.findings.length).toBe(1)
    expect(report.findings[0]?.claim).toContain("src/app.ts:1 cites D-009")
    // The first three occurrences are evidence; the fourth is summarized by the count below.
    expect(report.findings[0]?.evidence.length).toBeLessThanOrEqual(3)
  })

  it("skips test, fixture, and vendor files — counted, disclosed, out of scope", async () => {
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    await write("test/helper.spec.ts", "// See src/never/existed.ts\n")
    await write("src/app.test.ts", "// See src/also/missing.ts\n")
    await write("vendor/lib.ts", "// See src/vendor/missing.ts\n")
    await write("src/real.ts", "// Clean comment.\n")
    await gitStage()

    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.some((d) => /3 test\/fixture\/vendor file/.test(d))).toBe(true)
    expect(report.outOfScope).toEqual(["src/app.test.ts", "test/helper.spec.ts", "vendor/lib.ts"])
  })

  it("resolves a comment's relative path against the file's own directory — per file, not per claim string", async () => {
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    // `tables/sizes.json` resolves only through the claiming file's directory (the TruthEnv
    // fromDir contract instruction files already enjoy) — it exists beside docs/guide.ts and
    // nowhere any other base reaches.
    await write("docs/guide.ts", "// The table lives in tables/sizes.json.\n")
    await write("docs/tables/sizes.json", "{}\n")
    // The SAME claim string from a directory that does not carry it: a real finding, whose
    // probe must not inherit the answer the docs/ probe cached for the identical string. Its
    // own `tables/` (holding another file) keeps the claim rooted where that comment sits —
    // without it the path would start at no directory there, a skip rather than a finding.
    await write("other/none.ts", "// The table lives in tables/sizes.json.\n")
    await write("other/tables/widths.json", "{}\n")
    await gitStage()

    const report = await runComments()
    expect(report.findings.length).toBe(1)
    expect(report.findings[0]?.claim).toContain("other/none.ts:1 references `tables/sizes.json`")
    expect(report.findings[0]?.claim).not.toContain("docs/guide.ts")
  })

  it("discloses and holds out of scope a tracked file that cannot be read", async () => {
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    await write("src/app.ts", "// Clean comment.\n")
    await write("src/broken.ts", "// See src/legacy/config.ts\n")
    await gitStage()
    // A tracked file whose disk shape defeats readFile (here: a directory replaced it) is a
    // coverage loss the report must own — counted, disclosed, out of scope — never a silent skip.
    await fs.rm(path.join(dir, "src/broken.ts"))
    await fs.mkdir(path.join(dir, "src/broken.ts"))

    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.outOfScope).toContain("src/broken.ts")
    expect(report.disclosures.some((d) => /could not be read/.test(d))).toBe(true)
  })

  it("holds out of scope the files past the scan cap", async () => {
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    // 2000 empty files fill the cap; git lists paths sorted, so src/zz.ts is the one left over.
    await Promise.all(
      Array.from({ length: 2000 }, (_, i) => write(`src/f${String(i).padStart(4, "0")}.ts`, "")),
    )
    await write("src/zz.ts", "// See src/legacy/config.ts\n")
    await gitStage()

    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.outOfScope).toContain("src/zz.ts")
    expect(report.disclosures.some((d) => /truncated at 2000/.test(d))).toBe(true)
  })

  it("skips comments entirely when the repo is not git-tracked", async () => {
    await write("package.json", JSON.stringify({ name: "shape-demo" }))
    await write("src/app.ts", "// See src/gone/config.ts\n")

    const report = await runComments()
    expect(report.status).toBe("skipped")
    expect(report.findings).toEqual([])
  })
})

describe("offline by construction", () => {
  it("keeps the whole engine free of network calls (the product is a gate that needs no key)", async () => {
    const collect = async (p: string): Promise<string[]> => {
      const entries = await fs.readdir(p, { withFileTypes: true })
      const out: string[] = []
      for (const entry of entries) {
        const full = path.join(p, entry.name)
        if (entry.isDirectory()) out.push(...(await collect(full)))
        else if (entry.name.endsWith(".ts")) out.push(full)
      }
      return out
    }
    const files = await collect(fileURLToPath(new URL("../src", import.meta.url)))
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const text = await fs.readFile(file, "utf8")
      // A regex literal in the extractor's own patterns spells fetch(?:es|ed)? — the
      // lookahead refuses that group opener; a real call opens its argument list.
      expect(text, `${file} must not fetch`).not.toMatch(/\bfetch\s*\((?!\?)/)
      expect(text, `${file} must not open sockets`).not.toMatch(/from\s+["']node:https?["']/)
    }
  })
})

describe("comments written from where their file sits", () => {
  const ids = (report: LensReport) => report.findings.map((f) => f.id)

  it("resolves a path from the nested package the commenting file belongs to", async () => {
    await write("tools/site/src/build.mjs", "// Usage: node src/build.mjs\nexport {}\n")
    await write("tools/site/src/gone.mjs", "// see src/missing.mjs for the rest\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual([
      "comment-truth/stale-path:tools/site/src/gone.mjs:src/missing.mjs",
    ])
  })

  it("reads a JavaScript import specifier as its TypeScript source", async () => {
    await write("src/logs.ts", "export {}\n")
    await write("src/index.ts", "// re-exports ./logs.js and ./absent.js\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/index.ts:./absent.js"])
  })

  it("skips a path that starts at no directory of this repo, and says so", async () => {
    await write(
      "src/a.ts",
      "// mirrors upstream platform/ios/export.h; ours is src/b.ts\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:src/b.ts"])
    expect(report.disclosures.join("\n")).toMatch(
      /1 missing path\(s\) in comments start at no directory/,
    )
  })

  it("reads slash-joined file names as alternatives, not a path", async () => {
    await write("src/a.ts", "// nothing in order.ts/order.data.ts changes\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/slash-joined file name/)
  })

  it("skips a path given only as a flag's value in a usage line", async () => {
    await write("src/out/.keep", "")
    await write(
      "src/tool.mjs",
      "// node src/tool.mjs --from src/out/2.json [--raw=src/out/raw.json]\n// then read src/out/3.json\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/tool.mjs:src/out/3.json"])
  })

  it("does not accuse a bare CLAUDE.md mention that may be the user-level file", async () => {
    await write("scripts/sync.sh", "#!/bin/sh\n# writes the pinned rules into CLAUDE.md\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/user-level file/)
  })

  it("accepts a script of a nested package that no workspace declares", async () => {
    await write("package.json", JSON.stringify({ name: "app", scripts: { build: "x" } }))
    await write("node_modules/.keep", "")
    await write("server/package.json", JSON.stringify({ name: "server", scripts: { dev: "x" } }))
    await write("server/smoke.mjs", "// `pnpm dev` first, then `pnpm run nope`\nexport {}\n")
    await write(".gitignore", "node_modules\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-command:server/smoke.mjs:nope"])
  })

  it("leaves package-manager mentions alone in a repo with no manifest", async () => {
    await write("guard.sh", "#!/bin/sh\n# `yarn playwright test` counts as a runner here\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/no package manifest/)
  })

  it("does not read `pnpm run` or a stand-in word as a script name", async () => {
    await write("package.json", JSON.stringify({ name: "app", scripts: { build: "x" } }))
    await write("node_modules/.keep", "")
    await write(".gitignore", "node_modules\n")
    await write(
      "src/a.ts",
      "// never install as a side effect of `pnpm run`; `pnpm run script --` is empty\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
  })
})

describe("review follow-ups on the skip rules", () => {
  const ids = (report: LensReport) => report.findings.map((f) => f.id)

  it("keeps a missing file under a real dotted directory a finding", async () => {
    await write("src/config.d/base.json", "{}\n")
    await write("src/a.ts", "// reads src/config.d/missing.json at boot\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:src/config.d/missing.json"])
  })

  it("judges a flag value by whole path tokens, not by a longer path's tail", async () => {
    await write("src/out/.keep", "")
    await write("backup/src/out/.keep", "")
    await write(
      "src/tool.mjs",
      "// node src/tool.mjs --from src/out/2.json --raw backup/src/out/2.json\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
  })
})

describe("review follow-ups, round two (2026-11-23)", () => {
  const ids = (report: LensReport) => report.findings.map((f) => f.id)

  it("reads a flag opening a quoted span as a flag value, not a bare path", async () => {
    await write(
      "src/tool.mjs",
      "// pass --out src/out/2.json, i.e. `--out src/out/2.json`, to override\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/right after a command-line flag/)
  })

  it("keeps a missing file under a dotted directory of a nested package a finding", async () => {
    await write("tools/site/config.d/base.json", "{}\n")
    await write("tools/site/src/a.ts", "// reads config.d/missing.json at boot\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual([
      "comment-truth/stale-path:tools/site/src/a.ts:config.d/missing.json",
    ])
  })

  it("reads a dotted FILE prefix as alternatives — nothing is inside a file", async () => {
    await write("src/a.ts", "export {}\n")
    await write("src/notes.ts", "// see src/a.ts/b.ts for the shape\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/list of alternatives/)
  })

  it("does not let a fixture manifest's scripts satisfy a production comment", async () => {
    await write("package.json", JSON.stringify({ name: "app", scripts: { build: "x" } }))
    await write("node_modules/.keep", "")
    await write(".gitignore", "node_modules\n")
    await write(
      "test/fixtures/package.json",
      JSON.stringify({ name: "fx", scripts: { "old-lint": "x" } }),
    )
    await write("src/a.ts", "// run `npm run old-lint` after the sweep\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-command:src/a.ts:old-lint"])
  })

  it("does not accuse a bare GEMINI.md mention that may be the user-level file", async () => {
    await write(
      "scripts/sync.sh",
      "#!/bin/sh\n# mirrors the rules the agent reads from GEMINI.md\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/user-level file/)
  })

  it("keeps a finding when the same path also appears bare beside its flag use", async () => {
    await write(
      "src/tool.mjs",
      "// node src/tool.mjs --from src/out/2.json; src/out/2.json holds the map\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/tool.mjs:src/out/2.json"])
  })

  it("keeps an explicitly relative reference a finding even when its directory is gone", async () => {
    await write("src/a.ts", "// moved from ./legacy/helper.ts\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:./legacy/helper.ts"])
  })

  it("still checks `pnpm run test` against the manifest — a builtin-named script is a claim", async () => {
    await write("package.json", JSON.stringify({ name: "app", scripts: { build: "x" } }))
    await write("node_modules/.keep", "")
    await write(".gitignore", "node_modules\n")
    await write("src/a.ts", "// `pnpm run test` is the gate\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-command:src/a.ts:test"])
  })
})

describe("review follow-ups, round three (2026-11-24)", () => {
  const ids = (report: LensReport) => report.findings.map((f) => f.id)

  it("roots a comment's paths per file — a directory deep in an unrelated subtree vouches for nothing", async () => {
    // The outside-repo set took every directory name at any depth, repo-wide: an `ios/` inside
    // a mobile package made `ios/Bridge.swift` quoted in `server/` read as this repo's.
    await write("packages/mobile/ios/App.swift", "// app\n")
    await write("server/a.ts", "// mirrors ios/Bridge.swift upstream\nexport {}\n")
    await write("packages/mobile/src/b.ts", "// the native half is ios/Bridge.swift\nexport {}\n")
    await gitStage()
    const report = await runComments()
    // From inside the mobile package `ios/` is where the comment's paths resolve: a finding.
    expect(ids(report)).toEqual([
      "comment-truth/stale-path:packages/mobile/src/b.ts:ios/Bridge.swift",
    ])
    expect(report.disclosures.join("\n")).toMatch(
      /1 missing path\(s\) in comments start at no directory/,
    )
  })

  it("verifies a script literally named `script` instead of reading the word as a stand-in", async () => {
    await write(
      "package.json",
      JSON.stringify({ name: "app", scripts: { script: "x", build: "x" } }),
    )
    await write("node_modules/.keep", "")
    await write(".gitignore", "node_modules\n")
    await write(
      "src/a.ts",
      "// `pnpm run script` regenerates it, then `pnpm run nope`\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-command:src/a.ts:nope"])
  })

  it("survives a nested manifest that is not valid JSON", async () => {
    await write("package.json", JSON.stringify({ name: "app", scripts: { build: "x" } }))
    await write("node_modules/.keep", "")
    await write(".gitignore", "node_modules\n")
    await write("server/package.json", "{ not json\n")
    await write("src/a.ts", "// `npm run nope` first\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.status).toBe("ran")
    expect(ids(report)).toEqual(["comment-truth/stale-command:src/a.ts:nope"])
  })
})

describe("what a comment says about a missing path", () => {
  const ids = (report: LensReport) => report.findings.map((f) => f.id)
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  }
  const gitRun = (...args: string[]) => pExecFile("git", args, { cwd: dir, env: gitEnv })

  async function runWith(extra: Partial<LensContext>): Promise<LensReport> {
    const facts = await scanProject(dir)
    return commentTruthLens.run({ root: dir, facts, profile: "solo", baseline: null, ...extra })
  }

  it("skips a path introduced as an example, and says so", async () => {
    await write("docs/readme.md", "# docs\n")
    await write("src/a.ts", "// paints a path like docs/notes/ in bold\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/1 missing path\(s\) in comments are introduced/)
  })

  it("keeps the finding when one mention of the path is a plain reference", async () => {
    await write("docs/readme.md", "# docs\n")
    await write(
      "src/a.ts",
      "// a path like docs/notes/ is bold; docs/notes/ is also read at boot\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:docs/notes"])
  })

  it("skips a path the comment places inside a built artifact", async () => {
    await write("content/source.json", "{}\n")
    await write("tools/export.mjs", "// reads content/build.json back out of the APK\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/inside a built artifact/)
  })

  it("skips a path that follows a sibling repository's name, only when the name is a sibling", async () => {
    await write(
      "src/a.ts",
      "// the header copies (other-repo src/data/dev.json) by hand\nexport {}\n",
    )
    await gitStage()
    expect(ids(await runComments())).toEqual([
      "comment-truth/stale-path:src/a.ts:src/data/dev.json",
    ])
    const report = await runWith({ siblingNames: ["other-repo"] })
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/follow the name of another repository/)
  })

  it("skips a slash-ended phrase cut by a line wrap inside an open parenthesis", async () => {
    await write("cart/index.ts", "export {}\n")
    await write(
      "src/seo.ts",
      "// private routes (cart/checkout/order/\n// account) stay out of the index\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/cut by a line wrap/)
  })

  it("flags a root script's stale path though a nested package holds a file at the same relative spot", async () => {
    await write("src/keep.ts", "export {}\n")
    await write("packages/agent/package.json", JSON.stringify({ name: "agent" }))
    await write("packages/agent/src/index.ts", "export {}\n")
    await write("tools/run.ts", "// the entry point is src/index.ts, deleted long ago\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:tools/run.ts:src/index.ts"])
    expect(report.disclosures.join("\n")).not.toMatch(/nested package/)
  })

  it("reads a root script's package-relative paths as quoted from elsewhere — its file sits in no package", async () => {
    await write("packages/agent/package.json", JSON.stringify({ name: "agent" }))
    await write("packages/agent/src/tools/voice.ts", "export {}\n")
    await write(
      "scripts/run.ts",
      "// builds src/tools/voice.ts, then src/tools/absent.ts\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/start at no directory/)
    expect(report.disclosures.join("\n")).not.toMatch(/nested package/)
  })

  it("clears a doc reference introduced as an example, like the same mention through the path checker", async () => {
    // The doc-refs checker flags the same missing mention the path checker does; the word
    // rules must read both the same way, or "a file like DECISIONS.md" drops in one and
    // flags in the other.
    await write("src/a.ts", "// a file like DECISIONS.md records the rulings\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/introduced as examples/)
  })

  it("says when no sibling names are known, so the sibling skip could not apply", async () => {
    await write("src/a.ts", "// see src/gone.ts for the rest\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.disclosures.join("\n")).toMatch(/sibling-name skip could not be applied/)
    const swept = await runWith({ siblingNames: ["sibling-repo"] })
    expect(swept.disclosures.join("\n")).not.toMatch(/sibling-name skip could not be applied/)
  })

  it("leaves a comment the upstream remote wrote to upstream, and checks the fork's own", async () => {
    await write("src/a.ts", "// see src/gone.ts for the rest\nexport {}\n")
    await gitStage()
    await gitRun("commit", "-q", "-m", "upstream work")
    await gitRun("update-ref", "refs/remotes/upstream/main", "HEAD")
    await write("src/b.ts", "// see src/lost.ts for the rest\nexport {}\n")
    await gitRun("add", "-A")
    await gitRun("commit", "-q", "-m", "fork work")
    const report = await runWith({ upstreamRemote: "upstream" })
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/b.ts:src/lost.ts"])
    expect(report.disclosures.join("\n")).toMatch(/upstream remote `upstream`/)
  })

  it("says so when the named upstream remote has no fetched refs, and checks everything", async () => {
    await write("src/a.ts", "// see src/gone.ts for the rest\nexport {}\n")
    await gitStage()
    const report = await runWith({ upstreamRemote: "upstream" })
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:src/gone.ts"])
    expect(report.disclosures.join("\n")).toMatch(/has no fetched refs/)
  })
})

describe("the comment skip rules read what the words say", () => {
  const ids = (report: LensReport) => report.findings.map((f) => f.id)

  it("flags a plain reference that only 'looks like' or is 'said'", async () => {
    // "the loader looks like src/gone.ts used to" was skipped as an example: bare like/say
    // cleared ordinary prose.
    await write("src/a.ts", "// the loader looks like src/gone.ts used to\nexport {}\n")
    await write("src/b.ts", "// do what the docs say src/lost.md holds\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual([
      "comment-truth/stale-path:src/a.ts:src/gone.ts",
      "comment-truth/stale-path:src/b.ts:src/lost.md",
    ])
  })

  it("flags a real reference after an everyday 'image' word", async () => {
    await write("assets/keep.txt", "x\n")
    await write("src/a.ts", "// the sprite in the image assets/hero.png is traced\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:assets/hero.png"])
  })

  it("reads a bare bracket enumeration as examples", async () => {
    await write("src/a.ts", "// a longer path (`src/out/2.json`) is that path's text\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/introduced as examples/)
  })

  it("reads a paired-dash list as examples", async () => {
    await write(
      "src/a.ts",
      "// promote prose — `src/x.ts`, `src/design/` — into spans\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(report.findings).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/introduced as examples/)
  })

  it("counts a skip only for claims that never became findings", async () => {
    // docs/notes is named as an example in one comment and plainly in another: the finding
    // stands, and the skip disclosure must not also claim it was "skipped, not flagged".
    await write("docs/readme.md", "# d\n")
    await write(
      "src/a.ts",
      "// a path like docs/notes/ is bold\n// docs/notes/ is also read at boot\nexport {}\n",
    )
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:docs/notes"])
    expect(report.disclosures.join("\n")).not.toMatch(/introduced as examples/)
  })

  it("reports the one stale path among twelve examples", async () => {
    // The shared findings cap fired before the context filter, so the examples spent it and
    // the stale path was truncated away; the cap now lands after the skips.
    await write("docs/readme.md", "# d\n")
    const examples = Array.from({ length: 12 }, (_, i) => `docs/e${i}/`).join(", ")
    await write("src/a.ts", `// paths like ${examples} and docs/truly-gone.md too\nexport {}\n`)
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/a.ts:docs/truly-gone.md"])
    expect(report.disclosures.join("\n")).toMatch(/12 missing path\(s\) in comments are introduced/)
  })

  it("keeps every finding past the per-file flood — the ledger must not read truncation as repair", async () => {
    // The per-file cap once dropped findings silently: a still-broken command behind twelve
    // stale paths vanished from the run, and the ledger marked it done on the next audit —
    // an unfixed risk read as resolved. All findings now flow onward, and the disclosure
    // names the flood instead of hiding evidence.
    await write("package.json", JSON.stringify({ name: "flood", scripts: { build: "node x" } }))
    await write("docs/readme.md", "# d\n")
    const paths = Array.from({ length: 12 }, (_, i) => `docs/g${i}.md`).join(" and ")
    await write("src/a.ts", `// stale ${paths}\n// Rebuild with npm run build:old.\nexport {}\n`)
    await write("node_modules/.gitkeep", "")
    await gitStage()
    const report = await runComments()
    expect(ids(report).filter((id) => id.includes("stale-path"))).toHaveLength(12)
    expect(ids(report)).toContain("comment-truth/stale-command:src/a.ts:build:old")
    expect(report.disclosures.join("\n")).toMatch(
      /13 findings survived the comment-context skips — all reported, none truncated/,
    )
    expect(report.disclosures.join("\n")).not.toMatch(/— truncated\./)
  })

  it("a capitalised For example still marks its path an example", async () => {
    // The example-cue pattern lost its case-insensitive flag at a rewrite: the same words
    // with a capital F turned an illustrative path into a stale-path finding.
    await write("docs/readme.md", "# d\n")
    await write("src/a.ts", "// For example, docs/shape.md is dropped at load\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/introduced as examples/)
  })

  it("a parent-relative path that leaves the repository is quoted from elsewhere, not stale here", async () => {
    // A `../` claim in a root-level file names something outside this tree: the old rule
    // called every dot-relative claim "about this tree by construction", so a path that
    // lives in no repository of the reader was reported missing INSIDE this one.
    await write("run.ts", "// see ../elsewhere/guide.md for the outside docs\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual([])
    expect(report.disclosures.join("\n")).toMatch(/quoted from another tree/)
  })

  it("a parent-relative path from a nested file stays this repo's to lose", async () => {
    // The control: from src/ the same words point at the repo root's own parent-relative
    // target — inside the tree, so its absence is a real stale path, not a quote from
    // elsewhere.
    await write("src/b.ts", "// see ../elsewhere/guide.md\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/b.ts:../elsewhere/guide.md"])
  })

  it("a workspace's copy does not vouch for a root comment's path", async () => {
    // The instruction-file monorepo rule (any package's copy satisfies any claim) masked
    // source comments: a root-level `src/index.ts` passed while only
    // packages/shared/src/index.ts existed. A package frames only the comments written
    // inside it — at the resolver too, or the frame rule in the skips is unreachable.
    await write("package.json", JSON.stringify({ name: "r", workspaces: ["packages/*"] }))
    await write("packages/shared/package.json", JSON.stringify({ name: "@r/shared" }))
    await write("packages/shared/src/index.ts", "export {}\n")
    await write("packages/shared/cli.ts", "// calls src/index.ts at boot\nexport {}\n")
    await write("tools/run.ts", "// loads src/index.ts at boot\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:tools/run.ts:src/index.ts"])
  })

  it("does not call a wrap cut where no next comment line exists", async () => {
    // The disclosure said "the phrase continues on the next line" about a comment that had no
    // next line: the wrap skip needs the continuation to exist.
    await write("cart/index.ts", "export {}\n")
    await write("src/seo.ts", "// private routes (cart/checkout/order/\nexport {}\n")
    await gitStage()
    const report = await runComments()
    expect(ids(report)).toEqual(["comment-truth/stale-path:src/seo.ts:cart/checkout/order"])
    expect(report.disclosures.join("\n")).not.toMatch(/cut by a line wrap/)
  })
})

describe("enumeration", () => {
  it("examines a tree whose index listing overruns the default cap on a child's output", async () => {
    // The defect this pins: the shared git helper ran under Node's default 1 MiB cap, so a tree
    // of some fifteen thousand files had its `git ls-files` killed, and this lens answered "git
    // ls-files failed" on every large repository while the small fixtures stayed green. The
    // paths are long so the listing crosses the cap with few files, which keeps the test quick.
    const deep = path.join(dir, "src", "d".repeat(200), "e".repeat(200))
    await fs.mkdir(deep, { recursive: true })
    for (let i = 0; i < 1800; i++) {
      await fs.writeFile(path.join(deep, "f".repeat(200) + i + ".ts"), "const x = 1\n", "utf8")
    }
    await gitStage()
    const listed = await git(dir, ["ls-files", "-z"])
    expect(listed?.split("\0").filter(Boolean)).toHaveLength(1800)
    const report = await runComments()
    expect(report.status).not.toBe("skipped")
  })
})
