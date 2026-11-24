# Tasks

Grouped by the issue that tracks each part (sub-issues of #12). References:
proposal (scope, success criteria), design (flow, contracts, requests), specs
(scenarios). Design's "Testing" says which tests cover which scenarios.

## 1. Design (#13)

- [x] Write `openspec/changes/add-ns-audit-checklist/` (proposal, design, specs, tasks).
- [x] `openspec validate add-ns-audit-checklist --strict` passes.
- [ ] Review with Bryce. Settled in the first round: the vendored copy is the
      skill's only path, and the correlation covers deployed findings only. In the
      second: the live tier calls only a listed set of tools, and the report is
      saved in the run directory.
- [x] (built in nodesource/sourcerer#4 and #5 instead) Post `design.md`'s "Requests to sourcerer's module" on nodesource/sourcerer#1,
      and update the contracts with what the module will actually do.
- [ ] As each decision in nodesource/sourcerer#2 closes, update the decisions table
      in `design.md`. #13 doesn't wait for them, because the table keeps both outcomes.
- [x] (done 2026-10-27) Update the issue text where the design settled it differently:
  - #16: regulatory scope comes from the ADR, not a question. Without one, every
    tag is undetermined and the report offers `ns-decision-records`.
  - #17: keep the "What N|Solid would additionally verify" pitches when `nsolid`
    is absent, instead of omitting the live section. The correlation covers
    deployed findings and uses `list_vulnerabilities` only: each finding already
    names the installed version, so `find_package` adds nothing.
  - #19: the pack stays vendored, synced from the pinned package, so
    `ns-decision-records` keeps working offline.
  - #20: moves ahead of #16, as the skill's only path.

## 2. The `checklist` subcommand (#15, blocked by sourcerer#1)

- [x] (#35, a devDependency until the module publishes) Add the package to `packages/core/package.json`, pinned to an exact version.
      Before the first public publish, install it from a tarball committed as
      `packages/core/vendor/<name>-<version>.tgz`, so the lockfile records its
      sha512 and a frozen install fails if the file changes.
- [x] (#41, README "Pins to bump when cutting a release") Add the pin bump to the plugin's release steps: whoever cuts a release bumps
      it when sourcerer publishes, reruns `skills:sync`, and commits both.
- [x] (#35) Dispatch `checklist` in `packages/core/src/cli.ts` before `parseArgs` and
      outside `main().catch`. `parseArgs` is strict with a fixed option set
      (cli.ts:231-248), so `--facts` would throw before the `switch`, and
      `main().catch` prints `formatPluginError`, not the module's JSON. The
      dispatch skips the credential load and the MCP bridge check, and passes
      stdout, `--out`, the stderr JSON errors and the exit codes through unchanged.
- [x] (#35) Contract tests: run the pinned package against fixture facts and verdicts:
      valid; outcome and checks in conflict; too long; a fail by absence with and
      without `searched`; a pass with no evidence; absolute, `..`, `\` and
      drive-letter paths; an invalid answer (`INVALID_FACTS`); every command
      under `--permission` with the skill's grants, and a read outside them;
      secret-shaped text; verdicts for excluded ids (`ignored`); `VERSION_MISMATCH`.
      Check each output against the package's verdict schema, and each error's exit
      code and envelope.
- [x] (#32, in `skills:check`) Make `plugin:check` fail when an `nsolid-plugin@<version>` in `skills/` doesn't
      match `packages/core`'s version. Today `ns-switch-org`'s pin is kept by hand.

## 3. Vendored copy (#20, needs #15; before #16)

- [x] (#34) Extend `sync-shared-skill-assets.mjs` with a second kind of entry: a file
      from a package `packages/core` pins, copied to a path and name in a skill,
      such as the package's single-file ESM build to
      `skills/ns-audit-checklist/vendor/checklist.mjs`. Today the script only copies
      `skill-assets/<file>` to `skills/<skill>/<file>` under the same name.
- [x] (#37) Keep the `.mjs` name: the module is ESM, like `adr-pack.mjs`.
- [x] (#34) `skills:check` fails when a vendored copy differs from the pinned package.
- [x] (#32) Run `skills:check` in CI (`.github/workflows`) and in the pre-commit hook.
      Neither runs it today.
- [x] (#37) Mark `skills/ns-audit-checklist/vendor/checklist.mjs` `linguist-generated=true`
      in `.gitattributes`, so each bump's diff collapses the build.
- [x] (#37) `skills/ns-audit-checklist/vendor/README.md`: the source package, its
      version, and how the sync refreshes it.
- [x] (#34) Tests for the new entry kind: the copy, the rename, and drift.

## 4. Source tier (#16, needs #13, #15 and #20)

- [x] (#37) `skills/ns-audit-checklist/SKILL.md`: steps 0 to 5, 7 and 8. Include the
      Node.js 22.13 check, `runs/.gitignore` before the first `--out`, resume from
      `version`'s stdout, every CLI call under `--permission` with the grants in
      design's "The flow", quoted paths, the
      section-group table, the verdict field table, the guardrails from
      `AUDIT-SKILL-SPEC.md` (judges don't open secrets), the `--out` rule, resume,
      and the verbatim-relay contract.
- [x] (#37) `references/applicability.md`: the signal ladder, the per-pattern heuristics,
      the "ask directly" carve-outs, and reading the regulatory-scope ADR.
- [x] (#31) `skill-assets/report-output.cjs`: `reportTimestamp` and an atomic save that
      takes the directory and base name. `ns-audit-dependencies`'
      `audit-report-output.cjs` hard-codes `.nsolid/assets` and `dependency-audit-`
      (lines 48-49) and loads its own renderer, so it moves onto this helper, and
      the manifest syncs it to both skills.
- [x] (#36) `render-checklist-report.cjs`: reads the run directory and renders every
      `scores` entry generically, with its `cap`. It marks regulatory tags from
      `report-items.json`, renders `correlation.json`, completes `run.json` (items,
      report path, status), saves the report in the run directory atomically
      (`0o700` and `0o600` on macOS and Linux), prints the chat summary, and
      rejects absolute, `..`, `\` and drive-letter evidence paths.
- [x] (#36) `packages/core/test/unit/skills/checklist-renderer.test.ts`: section order,
      an unknown score name, a cap, an empty live tier, the lifecycle line,
      undetermined regulatory tags, the correlation section, `run.json`'s items
      and status, and a failed save.
- [ ] Fixture repositories and a scripted run for the flow scenarios in design's
      "Testing": the CLI can't run, Node.js missing or too old, not a git
      repository, resume, the ignore file before the first run file,
      `INVALID_FACTS`, a new section, a kept answer, the call budget, two groups
      disagreeing.
- [x] (#37) Add the `bundle.json` entry (no `requiresMcp`) and the README's "What it includes" list (mention the skill; the count becomes 27).

## 5. Live tier and the correlation (#17, needs #16)

- [x] (#37) Step 6: ask for the tenant and the app, collect the calls the hooks need,
      call each distinct tool and arguments once, and set `live` on the verdicts.
- [x] (#37) List in `SKILL.md` the 30 read-only tools the hooks name (design step 6), and
      call only those: the agent can't see annotations. The `take_heap_snapshot`,
      `test_alert_channel` and `take_cpu_profile` hooks get `not-checked`, saying
      what would check them.
- [x] (#33; #37 reads the list from SKILL.md) A test checks the list against a recorded server's `tools/list`: every listed
      tool has `readOnlyHint: true`.
- [x] (#37) A tool the session doesn't offer gives `not-checked`, naming its permission
      (`list_audit_events`: `nsolid:audit-log`).
- [x] (#37) The correlation: `list_vulnerabilities` findings checked against the lockfile,
      into `correlation.json` (design's "Correlation file"). A failed listing, or an
      app that cannot be confirmed by the bounded app list or positive evidence
      from an allowed app-scoped probe, writes `error` instead of `findings`, and
      the renderer (#36) says the listing failed. Partial listings keep their
      observed findings and record `partial` with the reason; an empty partial
      listing is never reported as clean, even with an unusable reason.
- [x] (#37) `no-signal` only from a complete query against the confirmed tenant and app; anything
      less is `not-checked`, with the reason in `note`.
- [x] (#17) Move the correlation from the agent into `checklist-correlate.cjs`,
      synced into the skill. The agent saves the `list_vulnerabilities` call; the
      script runs under `--permission`, reads the nearest npm, pnpm or yarn
      lockfile up to the git root, and writes `correlation.json`. It adds the
      `no-lockfile` and `runtime` matches, skips findings the app doesn't run, and
      marks a listing that fills its limit as partial. Tested on the recorded
      findings; the renderer shows the new groups, why no lockfile was checked,
      and the skipped count.
- [x] (#17) The correlation script's read grant is `<repo>/<cdup>`, from
      `git rev-parse --show-cdup`, so it matches the script's paths through a link
      or with another drive letter case; a test runs it through a symlink. A
      script that fails twice writes `error` with `failed_step:
      checklist-correlate` and the audit goes on; the renderer has its own
      sentence for it. The saved call keeps the tenant and only the finding
      fields the script reads, and each row keeps `evidence`, a column in the
      report.
- [x] (#17) The script reads the nearest lockfile git tracks, from the list the
      agent saves with `git ls-files` and passes as `--tracked`, and names the
      untracked ones it skipped. A tracked lockfile that can't be parsed, or has
      conflict markers, fails with an error naming it. An npm workspace link
      takes its name from the link's key.
- [ ] Tests against a recorded `nsolid` server: a confirmed hook, no signal, one
      tool failing, a non-read-only hook, a tool not offered, and shared calls.
      The correlation's matches are tested on the recorded findings (#17).
- [ ] Settle `dependency-provenance-pinning`, whose hook names `ncm`, with sourcerer
      in nodesource/sourcerer#3 (design open question 2).

## 6. Re-audit (#18, needs #16)

- [x] (#38) Select what to judge again: what `changed --hashes <run.json>` reports, items
      whose evidence paths are in `git diff`, fails by absence where a file the
      diff adds matches a `searched` entry, items whose answers changed, and items
      whose evidence, or a fail by absence's `searched`, matches the previous
      run's `dirty_paths`. A dirty path counts as added for a fail by absence
      only when the file exists now. The diff and the `dirty_paths` capture
      run with `--relative` from the directory that holds `.nsolid`, for a
      monorepo package. A changed file equal to a wildcard-free `searched` entry counts
      too. A different or missing `schema_version` asks for a full audit.
- [x] (#18) Follow changes inside git submodules: diff inside each submodule whose
      pointer moved or whose checkout changed, and count every path under one
      as changed when its earlier commit isn't fetched, it isn't checked out, it
      was added or removed, or it was dirty in the previous run.
- [x] (#38) Copy the other verdicts with `carried_from`. Never carry a `live` result
      forward: query it again.
- [x] (#54) A fresh audit on request runs neither `changed` nor `checklist-reaudit.cjs`,
      and judges every item. A re-audit says, before judging, which run it builds
      on, and how many items it judges again and how many it carries.
- [x] (#36) Hand the alert rules N|Solid can host to `ns-manage-alerts`: for alerting items
      that fail, or whose live result is `no-signal`, the report offers that skill
      with the rule to create.
- [x] (#38) Tests: the selection from a fixture `run.json` and diff (a fixed fail by
      absence among them), carried verdicts, and the hand-off offer.

## 7. `ns-decision-records` vendors the package's pack (#19, needs #14 and #15)

- [x] (#39) Sync `vendor/sourcerer-decision-pack.json` from the pinned package with the
      entry kind from #20, instead of copying it by hand. The pack stays vendored,
      so the skill keeps working offline.
- [x] (#39) Update `vendor/README.md`: the pack's source is the pinned package, and the
      sync refreshes it. `adrctl.mjs` keeps its own row.
- [x] (#39) Take the audit's `decision-record` items with no ADR as proposals: the
      skill offers each one as a new ADR to write.
- [x] (#39) Tests: the synced pack matches the package, and an audit item with no ADR
      becomes a proposal.

## 8. Calibration (#21, needs #16 and #17)

- [ ] Run the skill on the Oct 1 hand audit's repository, and compare with its 257
      verdicts using the proposal's success criteria. Map the hand audit's "check
      not run" fails to `needs-execution` before comparing.
- [ ] Check the judgment scenarios there: strong and weak signals, a partly met
      item, a tool equivalent, the secret.
- [ ] Record the differences, and fix `SKILL.md` or `references/applicability.md`,
      or report content issues to sourcerer.

## 9. What two models' audits of one commit showed (#54)

- [x] (#54) Link the repository that holds the deployment config: the skill asks
      for a checkout and the paths read in it, judges cite `<name>:<path>`, `run.json`
      records its commit and dirty paths, the re-audit diffs it, and the report
      names it at its commit. What can't be read is `needs-execution`, never a fail
      by absence.
- [x] (#54) Tests: a change, an uncommitted change, a missing commit and dirty paths
      in a linked repository; a changed set of linked repositories needs a full
      audit; the report names each one without its local path.
- [x] (#54) Review: compare saved `elsewhere` locations before carrying verdicts;
      additions, removals, changed or malformed entries need a full audit, while
      reordering doesn't. Before resuming, verify every linked checkout's top
      and commit against the run's record; a mismatch starts a new run.
- [x] (#54) One inventory of services and entrypoints before judging, walked by
      every "every service" check: `inventory.json`, listed in the report. A
      re-audit whose services changed, or whose previous run has no inventory,
      needs a full audit.
- [x] (#54) Tests: the report lists the services and what was left out; the same
      services carry; a service added or removed, or a previous run without an
      inventory, needs a full audit.
- [x] (#54) A second look at every critical fail judged in the run, by a judge that
      didn't write it, before scoring: it overturns a fail only with evidence,
      saves selections, decisions and complete replacement verdicts per group,
      then combines their report fields in `second-look.json` after all groups
      finish. Resuming applies saved replacements; verdict changes invalidate
      the score, and scoring retries repeat the affected second looks. The
      summary and the report say how many held and which were overturned.
- [x] (#54) Tests: the summary line and the Second look section, a look where
      every fail held, and a run without one.
