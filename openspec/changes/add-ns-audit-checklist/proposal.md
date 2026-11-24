# Proposal

## Problem Statement

Console 7 launches with Sourcerer's production-readiness checklist (259 items in
18 sections) as a public npm package. `nsolid-plugin checklist` pins one exact
version of it (nodesource/sourcerer#1, #12). In `ns-audit-checklist` the agent
judges each applicable item and the CLI scores the verdicts. The CLI never reads
the project's files.

Nobody has settled yet how the skill and the CLI talk to each other:

- **The calls.** Which CLI calls the skill makes, and how many. Each call starts
  a Node.js process and prints JSON the agent has to read. The audit fields of
  all 259 items come to about 65k tokens, and the whole checklist to about 264k.
  One call per item is too slow, and one call for everything is too big for one
  context.
- **The verdict.** What a verdict looks like when the skill hands it to `score`,
  and how much of it the CLI can check mechanically.
- **The saved files.** What the skill saves under `.nsolid/`, so a reviewer can
  check any verdict and a later run can redo only what changed.
- **The chat.** What the chat shows, and what stays in the saved report.

sourcerer can't write `score` until this is settled, and #15 to #21 build on it.
Five of the launch plan's open decisions change the report's shape: score shape,
conditions, pre-production gaps, regulatory scope and client-only audits. They
are still open (nodesource/sourcerer#2), so the design leaves a place for each of
them instead of guessing.

## Proposed Solution

This change is the design only (#13). Implementation is tracked by #15 to #21;
`tasks.md` maps each task to its issue.

- **A vendored CLI.** The skill runs sourcerer's module from a copy synced into
  the skill from the version `packages/core` pins. It works offline and before the
  package is published, and needs no `npx`. It runs under Node's permission
  model, which lets it touch only the run folder, so the skill needs Node.js
  22.13 or later; the rest of the plugin stays on 22.3.
- **One flow, in steps.** Start or resume a run. Profile the project. Answer the
  scope questions. Scope with `applicable`. Judge one section group at a time.
  Fetch the fields only the report needs. Run the live tier, with only the
  read-only tools the skill lists, when the `nsolid` server is connected. Then `score`, and render and save
  the report.
- **Twelve CLI calls for a first audit**, none of them per item. Items reach
  the agent in six fixed section groups of 7k to 13k tokens each. A harness with
  sub-agents judges the groups in parallel. Without them, the groups run one
  after another, and the files make both cases the same.
- **A command contract and its files.** Each command, its `--out` file, exit
  codes and error envelope. The facts file, keyed by whatever question ids the
  CLI hands out. The verdict file, where outcome, confidence, per-check results,
  evidence paths and a fail by absence are all checkable. And a run directory
  that keeps each item's hash and the audited commit, for the re-audit, and stays
  out of commits by default.
- **One scorer.** The skill never computes a score. A small helper renders
  whatever sub-scores `score` returns, so a change to the score's shape needs no
  change in the skill.
- **A list of requests for sourcerer's module.** These are what the flow needs
  from `applicable`, `score` and `changed`. They will be posted on
  nodesource/sourcerer#1.

## Rollback Plan

- **This change is design only.** Reverting it removes
  `openspec/changes/add-ns-audit-checklist/`.
- **The implementation it describes is additive.** It adds a new skill, a new CLI
  subcommand and a new dependency. Rolling it back means removing the `bundle.json`
  entry, the skill directory, the `checklist` case in `packages/core/src/cli.ts`,
  the sync's package entries, and the dependency. No existing skill or command
  changes behavior. `ns-audit-dependencies` saves its report through the shared
  `report-output.cjs` helper, with the same paths and modes. `ns-decision-records`
  keeps its vendored pack, synced from the package after #19, so it can roll back
  on its own.
- **Files already written in users' repositories stay inert.** Those are
  `.nsolid/checklist/`, the report included. Nothing else reads them.

## Affected Components

New in this repository (built by #15 to #20):

- `skills/ns-audit-checklist/`:
  - `SKILL.md`;
  - `references/applicability.md` (the signal ladder and per-pattern heuristics);
  - `render-checklist-report.cjs` (render and save; dependency-free);
  - `checklist-correlate.cjs` (deployed findings against the lockfile, #17;
    dependency-free, synced from `skill-assets/`);
  - `vendor/checklist.mjs` and `vendor/README.md` (the synced module, #20).
- `skill-assets/report-output.cjs`: the timestamp and atomic save, shared with
  `ns-audit-dependencies`, whose `audit-report-output.cjs` moves onto it.
- `packages/core/src/checklist/` and a `checklist` case in `packages/core/src/cli.ts`,
  dispatched before `parseArgs`.
- `packages/core/package.json`: the checklist package as an exact-pinned dependency.
  Before GA, its tarball is committed in `packages/core/vendor/`.
- `.gitattributes`: `vendor/checklist.mjs` marked `linguist-generated=true`.
- `packages/core/test/unit/skills/checklist-renderer.test.ts`,
  `checklist-correlate.test.ts` and contract tests for the subcommand.
- `bundle.json` (a new skill entry, with no `requiresMcp`) and the README's "What it includes" list (mention the skill; the count becomes 27).
- `packages/core/scripts/sync-shared-skill-assets.mjs` and
  `skill-assets.manifest.json`: files synced from the pinned package (#20).
- `.github/workflows/` and the pre-commit hook: run `skills:check`.
- `skills/ns-decision-records/` (its vendored pack synced from the package, #19).

Elsewhere:

- sourcerer's module and package (nodesource/sourcerer#1). It receives the
  requests in `design.md`, under "Requests to sourcerer's module".

Not touched: the other skills (beyond the two named above), the MCP configuration, and `setup`, `install`
and the auth flows.

## Success Criteria

For this design (#13):

- Bryce reviews it.
- sourcerer#1's module plan covers the requests in `design.md`, or the design is
  changed to match what the module will do.
- Each of the five open decisions has a named place in the design and a stated
  fallback.
- `openspec validate add-ns-audit-checklist --strict` passes.

For the v1 it describes (checked by #21, against the Oct 1 hand audit's
repository and its 257 verdicts):

- **No hand-audit critical fail comes back as `pass`**, unless the skill's evidence
  shows that the code changed since the audit.
- **Scope matches the hand audit.** At least 90% of the items the hand audit
  marked not applicable are excluded or asked about, and none of the hand audit's
  applicable critical items is excluded.
- **Outcomes match the hand audit.** On the items in scope in both runs, at least
  80% have the same outcome, after mapping the hand audit's fails that came only
  from checks it couldn't run to `needs-execution`. The proposed thresholds are
  for the calibration issue to confirm.
- **A first audit makes at most 15 CLI calls.** A run that hits two validation
  rounds stays under 20.
- **The chat shows exactly what the renderer prints, and nothing more.**
