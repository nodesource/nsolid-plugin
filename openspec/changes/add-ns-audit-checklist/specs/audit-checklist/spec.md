# Production-readiness audit (delta)

## ADDED Requirements

### Requirement: The CLI is the only source of checklist content

`ns-audit-checklist` SHALL take every item, question, scope decision and score from
the checklist module vendored in the skill at the plugin's pinned version, and
SHALL NOT use checklist text or scoring rules from memory.

#### Scenario: The vendored CLI starts a run

- **GIVEN** `<skill-dir>/vendor/checklist.mjs` exists
- **WHEN** the skill starts an audit
- **THEN** it runs `node --permission --allow-fs-read="<skill-dir>/vendor/checklist.mjs" --allow-fs-read="<runs-dir>" --allow-fs-write="<runs-dir>" "<skill-dir>/vendor/checklist.mjs" version --out <run-dir>/version.json`
- **AND** it records `checklist_version`, `schema_version` and `scoring_model` in `run.json`

#### Scenario: Node.js is missing or too old

- **GIVEN** `node --version` fails, or prints a version below 22.13
- **WHEN** the skill starts an audit
- **THEN** it stops before reading the project, and says the audit needs Node.js 22.13 or later on the PATH
- **AND** it doesn't suggest reinstalling the plugin

#### Scenario: The CLI can't run

- **GIVEN** Node.js 22.13 or later, and `<skill-dir>/vendor/checklist.mjs` is missing or exits with an error on `version`
- **WHEN** the skill starts an audit
- **THEN** it stops before reading the project
- **AND** it says the checklist couldn't load, and that reinstalling the plugin fixes it
- **AND** it saves no report and states no score

#### Scenario: Not a git repository

- **GIVEN** the directory isn't a git repository, or has no commit yet
- **WHEN** the skill starts an audit
- **THEN** it stops before reading the project, and says the audit needs a git repository with at least one commit

#### Scenario: The CLI can't read the project

- **GIVEN** any `checklist` command in the flow
- **WHEN** the skill runs it
- **THEN** it runs under `--permission`, with read access to `vendor/checklist.mjs` and read and write access to `.nsolid/checklist/runs/` only
- **AND** a read of any other path fails with `ERR_ACCESS_DENIED`, and the skill stops and shows the error, without rerunning the command unrestricted

#### Scenario: Output reaches the run directory through `--out`

- **GIVEN** any `checklist` command in the flow
- **WHEN** the skill runs it
- **THEN** it passes `--out <run-dir>/<file>`, and never redirects stdout into a file
- **AND** the file is written atomically, with mode `0o600` on macOS and Linux

### Requirement: The CLI never receives code

The skill SHALL pass the CLI only the facts, verdicts and run files, and SHALL keep
code, secrets and long excerpts out of them.

#### Scenario: A verdict about a hard-coded secret

- **GIVEN** a judge finds a credential in `src/config.ts`
- **WHEN** it writes the verdict
- **THEN** the evidence names the path and lines
- **AND** neither `note` nor `summary` contains the credential's value or a code block

#### Scenario: A secret-shaped value reaches a verdict

- **GIVEN** a verdict whose `note` holds a private-key header or a token in a common format
- **WHEN** the skill submits it to `score`
- **THEN** `score` returns `INVALID_RESULTS` naming the id and field

#### Scenario: An evidence note is too long

- **GIVEN** a verdict whose `note` is longer than 200 characters
- **WHEN** the skill submits it to `score`
- **THEN** `score` returns `INVALID_RESULTS` naming the id and field

#### Scenario: An evidence path leaves the repository

- **GIVEN** a verdict whose evidence `path` or `searched` entry starts with `/`, holds a `\` or a drive letter such as `C:`, or contains a `..` segment
- **WHEN** the skill submits it to `score`, on any OS
- **THEN** `score` returns `INVALID_RESULTS` naming the id and field, and the skill judges that item again

### Requirement: The scope questions are answered in a valid facts file

The skill SHALL answer every question with a value `score` and `applicable`
accept, and SHALL stop when its facts file is rejected twice.

#### Scenario: The facts file is rejected

- **GIVEN** `facts.json` holds an answer of `maybe`
- **WHEN** the skill runs step 3
- **THEN** `applicable` returns `INVALID_FACTS` (exit 1) naming the question
- **AND** the skill fixes the named answers and runs step 3 once more
- **AND** if that fails too, it stops, lists the errors, and saves no report

### Requirement: Scope comes only from facts, biased toward inclusion

The skill SHALL answer each scope question `yes`, `no` or `unknown` with a source
and evidence. It SHALL answer `no` only on a strong, specific signal, and SHALL
keep `unknown` items in scope.

#### Scenario: A strong signal excludes a pattern

- **GIVEN** no workspace `package.json` lists a GraphQL server or client, and no `.graphql` file is tracked
- **WHEN** the skill answers the GraphQL question
- **THEN** the answer is `no`, with source `dependency` and that evidence
- **AND** `scope.json` lists the gated items as excluded, with that question and answer

#### Scenario: A weak signal keeps items in scope

- **GIVEN** a `tenant_id` column appears in a migration
- **WHEN** the skill answers the multi-tenancy question, which has `ask: true`
- **THEN** it asks the user, mentioning the column as a hint
- **AND** without an answer the question stays `unknown`, and the report lists multi-tenancy as "kept in scope, unconfirmed"

#### Scenario: A judge settles an unknown question

- **GIVEN** a question was `unknown` at scoping, and a judge finds a strong signal that it is `no`
- **WHEN** the judge writes its group file
- **THEN** it records the answer in `facts_updates`, not as a `not-applicable` verdict
- **AND** the skill merges the update and runs `applicable` again
- **AND** `score` leaves the now-excluded items' verdicts out of the score and lists them in `ignored`

#### Scenario: Two groups settle a question differently

- **GIVEN** one group's `facts_updates` answers a question `no`, and another's answers it `yes`
- **WHEN** the skill merges the updates
- **THEN** the question stays `unknown`, its items stay in scope, and the report lists both answers with their evidence

#### Scenario: A kept answer is reused

- **GIVEN** `.nsolid/checklist/applicability.yaml` holds an answer from an earlier run
- **WHEN** no new signal contradicts it
- **THEN** the skill reuses it with source `previous-run`, without asking again

#### Scenario: A kept answer is contradicted

- **GIVEN** `applicability.yaml` says GraphQL is `no`, and a GraphQL server dependency has since appeared
- **WHEN** the skill answers the scope questions
- **THEN** it asks again or answers from the new signal, and updates `applicability.yaml`

#### Scenario: No regulatory-scope ADR

- **GIVEN** the repository has no regulatory-scope ADR
- **WHEN** the renderer writes the report
- **THEN** every regulatory tag is shown as undetermined, and the report offers `ns-decision-records` to record the scope

### Requirement: Items are judged in fixed section groups

The skill SHALL load items with one `applicable --section` call per group of the
fixed table in `SKILL.md`, SHALL write each group's verdicts as one file, and
SHALL judge any section the table doesn't name as a group of its own.

#### Scenario: A first audit stays within the call budget

- **GIVEN** a repository with no earlier run, and no validation errors
- **WHEN** the skill completes an audit
- **THEN** it has made at most 15 `checklist` calls, and none of them for a single item

#### Scenario: A run is interrupted

- **GIVEN** `verdicts/code.json` and `verdicts/security.json` exist, and the other groups' files don't
- **WHEN** the audit resumes in the same run directory
- **THEN** the skill judges only the groups without a verdict file

#### Scenario: A new audit finds an unfinished run

- **GIVEN** the newest run's `run.json` has `status: "in-progress"`, the same `checklist_version` and the same commit as now, a tree that was clean then and is now, and every recorded linked checkout is still at its saved path and commit
- **WHEN** the skill starts an audit
- **THEN** it compares the version with what `version` prints on stdout, without `--out`, so nothing in that run is overwritten
- **AND** it resumes that run at the first step whose file is missing
- **AND** if the version, primary commit or any linked checkout's commit differ, the audited tree or a linked checkout is dirty, or a linked checkout, path or commit is missing, it starts a new run and says the unfinished one was left as it was

#### Scenario: New content adds a section

- **GIVEN** `scope.json` lists a section the group table doesn't name
- **WHEN** the skill judges
- **THEN** that section is judged as its own group, and its items get verdicts

### Requirement: Verdicts follow the contract

Each verdict SHALL carry an outcome from `pass`, `partial`, `fail`, `needs-execution`
and `self-attested`. Pass, partial and fail SHALL carry a confidence. A pass or a
partial SHALL cite at least one evidence path, and a fail SHALL cite one or list where it searched. Each
verdict SHALL carry one check result per item check, consistent with the outcome.

#### Scenario: A partly met item

- **GIVEN** one of an item's checks passes and another fails
- **WHEN** the judge writes the verdict
- **THEN** the outcome is `partial`, and the summary says which part falls short
- **AND** the score counts it for half its weight, and the report lists a critical one apart from the critical gaps
- **AND** a security control missing from any service is a `fail`, not a `partial`

#### Scenario: A fail by absence

- **GIVEN** an item requires an incident runbook, and the repository has none
- **WHEN** the judge writes the verdict
- **THEN** the outcome is `fail`, `evidence` is empty, and `searched` lists the paths and globs it looked in
- **AND** `score` accepts it

#### Scenario: A pass with no evidence

- **GIVEN** a verdict with outcome `pass` and an empty `evidence`
- **WHEN** the skill submits it to `score`
- **THEN** `score` returns `INVALID_RESULTS` for that id

#### Scenario: A check that needs running

- **GIVEN** an item's checks pass on reading, except one that can only be decided by running something
- **WHEN** the judge writes the verdict
- **THEN** the outcome is `needs-execution`, with an `action` naming its kind and command
- **AND** the outcome is never `pass`, however likely the check is to pass

#### Scenario: Outcome and checks disagree

- **GIVEN** a verdict with outcome `pass` and a check result `fail`
- **WHEN** the skill submits it to `score`
- **THEN** `score` returns `INVALID_RESULTS` for that id
- **AND** the skill judges that item again and resubmits, for at most two rounds in all

#### Scenario: Validation keeps failing

- **GIVEN** `score` still returns `INVALID_RESULTS` after two resubmits
- **WHEN** the skill would resubmit again
- **THEN** it stops, lists the errors, and saves no report

#### Scenario: A tool equivalent

- **GIVEN** a check names ESLint's `no-sync`, and the repository enforces the same rule with Biome
- **WHEN** the judge accepts the equivalent
- **THEN** the verdict carries `equivalent` with the named tool, the tool used, and what the equivalent misses

### Requirement: The live tier reads N|Solid, and only when it is connected

The skill SHALL query the `nsolid` MCP server only when it is connected and the
tenant and app are known. It SHALL make one call per distinct tool and arguments, shared across
items, and SHALL NOT report an item as live-confirmed unless a query returned real
data in this run.

#### Scenario: N|Solid isn't connected

- **GIVEN** the `nsolid` server isn't connected
- **WHEN** the skill reaches the live tier
- **THEN** it still runs `applicable --nsolid-verifiable`, for the report's N|Solid section
- **AND** it makes no MCP call, sets no `live.status: confirmed`, and the summary says the live tier didn't run

#### Scenario: A server with the same name failed

- **GIVEN** the session lists the plugin's bundled `nsolid` server as failed, and another server named `nsolid` offers the `mcp__nsolid__…` tools
- **WHEN** the skill decides whether N|Solid is connected
- **THEN** it treats N|Solid as connected, because the tools are available or `list_apps` answers
- **AND** it asks for the tenant and app

#### Scenario: The tenant is asked with the app

- **GIVEN** the `nsolid` server is connected
- **WHEN** the skill asks which N|Solid app runs this service
- **THEN** it asks for the tenant too, passes both to every call, and keeps both in `run.json` and `applicability.yaml`

#### Scenario: Calls are shared across items

- **GIVEN** 18 hooks name `list_alert_rules` for the same tenant and app, and 8 hooks name `query_metric` with different metrics
- **WHEN** the skill runs the live tier
- **THEN** it calls `list_alert_rules` once, and `query_metric` once per distinct metric and window

#### Scenario: The session doesn't offer a tool

- **GIVEN** a hook names `list_audit_events`, and the session signed in with OAuth, which never offers it
- **WHEN** the skill runs the live tier
- **THEN** the item gets `live.status: not-checked`, naming the `nsolid:audit-log` permission it needs

#### Scenario: A hook confirms

- **GIVEN** N|Solid is connected, the tenant and app are known, and `list_alert_rules` returns a rule an item's hook requires
- **WHEN** the skill runs the live tier
- **THEN** that item's verdict gets `live.status: confirmed`, with the tool and `observed_at`

#### Scenario: A hook finds no signal

- **GIVEN** N|Solid is connected, the named app is confirmed, and a hook's query against that tenant and app comes back empty with complete coverage and no truncation, partial-coverage or cut notice
- **WHEN** the skill runs the live tier
- **THEN** the item gets `live.status: no-signal`, which the report shows as a finding

#### Scenario: A confirmation would rule out omitted results

- **GIVEN** a hook requires an exhaustive claim, such as exactly one Node.js version over the last day, but its evidence covers only part of that scope
- **WHEN** the skill assigns the live verdict
- **THEN** the item gets `live.status: not-checked`, with the coverage gap, rather than `confirmed`

#### Scenario: A bounded app list omits the named app

- **GIVEN** N|Solid is connected, and a truncated or cut `list_apps` doesn't show the app the user named
- **WHEN** the skill runs the live tier
- **THEN** it confirms the app with app-scoped `find_agents`, or positive evidence for that exact app from an app-scoped call an allowed hook already makes, and any matching agent confirms it even when that page fills its limit
- **AND** the omission alone is never treated as proof that the app is absent
- **AND** eligible read-only hook calls can run as confirmation probes before assigning live verdicts, and their results are reused
- **AND** an empty app-scoped response alone never confirms the app

#### Scenario: The named app can't be confirmed

- **GIVEN** N|Solid is connected, `list_apps` doesn't show the app the user named, and no allowed app-scoped call confirms it, or the confirming tool is unavailable or fails
- **WHEN** the skill runs the live tier
- **THEN** every hook gets `live.status: not-checked`, with a note saying the app wasn't confirmed, and none gets `no-signal`
- **AND** `correlation.json` records that as its `error`

#### Scenario: The known app has an empty name

- **GIVEN** the selected app has an empty name, which these MCP app filters cannot safely scope
- **WHEN** the skill runs the live tier
- **THEN** its probes and hooks are `not-checked`, `correlation.json` records the scope error, and the check is handed off to the Console
- **AND** it never sends empty app filters or substitutes tenant-wide results

#### Scenario: One tool fails

- **GIVEN** one MCP tool returns an error
- **WHEN** the skill runs the live tier
- **THEN** that tool's items get `live.status: not-checked` with the error, and the other tools' items are unaffected

#### Scenario: Deployed findings meet the lockfile

- **GIVEN** `list_vulnerabilities` reports a finding for a package the app has installed
- **WHEN** the skill saves the call and runs `checklist-correlate.cjs`
- **THEN** each installed copy the finding names is marked `same-version`, `other-version` or `not-in-lockfile` against the lockfile
- **AND** the report says that lockfile packages the app doesn't load weren't checked, and points to `ns-audit-dependencies`

#### Scenario: The vulnerability listing fails

- **GIVEN** N|Solid is connected, and `list_vulnerabilities` returns an error
- **WHEN** the skill writes `correlation.json`
- **THEN** the file has `error` in place of `findings`, and `failed_step` is `list_vulnerabilities`
- **AND** the report says the listing failed and why, and says neither that N|Solid wasn't connected nor that no findings were returned

#### Scenario: The correlation script fails

- **GIVEN** `checklist-correlate.cjs` exits 1 twice, before and after the skill fixes what its error names
- **WHEN** the skill writes `correlation.json` with `error` (the script's error) and `failed_step: checklist-correlate`
- **THEN** the audit goes on to score and render, instead of stopping without a report
- **AND** the report says the correlation script couldn't check the listed findings against the lockfile, and why, in a sentence distinct from a failed listing's

#### Scenario: The vulnerability listing is partial

- **GIVEN** the app-scoped `list_vulnerabilities`, called with an explicit `limit` of at most 200, fills its limit or carries a cut notice
- **WHEN** the skill saves the call, with every complete finding and any cut notice's reason as `partial`, and runs `checklist-correlate.cjs`
- **THEN** `correlation.json` keeps every observed finding and records the reason in `partial`, and the script adds `filled its limit of <limit>` itself
- **AND** the report shows the observed findings and the reason, and never says that no deployed findings were returned, even when the partial list is empty

#### Scenario: A partial marker has no usable reason

- **GIVEN** `correlation.json` has a `partial` property other than `false`, with a blank or non-string reason
- **WHEN** the report is rendered
- **THEN** the listing remains partial, with `reason not recorded`, and an empty finding list is never presented as clean

### Requirement: A script correlates deployed findings with the lockfile

The skill SHALL check deployed findings against the lockfile by running
`checklist-correlate.cjs` on the saved `list_vulnerabilities` call, never by hand.
It SHALL read the nearest npm, pnpm or yarn lockfile that git tracks, from the
audited directory up to the git root, and SHALL fail, naming it, when it can't
be parsed. It SHALL correlate only the findings the app runs, and each row SHALL
keep the finding's `evidence`.

#### Scenario: Installed-only findings

- **GIVEN** a finding's `evidence` is `installed`: N|Solid saw the package installed, not loaded
- **WHEN** the script correlates the saved call
- **THEN** the finding keeps its rows, each with `evidence`
- **AND** the report shows `evidence` as a column of the correlation table

#### Scenario: The repository has no lockfile

- **GIVEN** no lockfile is found from the audited directory up to the git root
- **WHEN** the script correlates the saved call
- **THEN** `lockfile` is `null`, and each installed package is `no-lockfile`
- **AND** the report says no lockfile was found, so no deployed package was checked against one

#### Scenario: The lockfile can't be parsed

- **GIVEN** the nearest tracked lockfile can't be read or parsed, or holds git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`)
- **WHEN** the script correlates the saved call
- **THEN** it exits 1 with an error naming the lockfile, and writes no `correlation.json`
- **AND** the agent doesn't edit the lockfile: it writes `correlation.json` with the error and `"failed_step": "checklist-correlate"`

#### Scenario: The lockfile isn't one the script reads

- **GIVEN** the nearest tracked lockfile lists no package, or is in a format the script doesn't read, such as `bun.lockb`
- **WHEN** the script correlates the saved call
- **THEN** `lockfile` names it, `lockfile_error` says why it wasn't read, and each installed package is `no-lockfile`
- **AND** the script doesn't fail, and the report names the lockfile with the reason

#### Scenario: An npm workspace link

- **GIVEN** a `package-lock.json` entry `node_modules/<name>` has `link: true` and `resolved` pointing at a workspace folder with another name, whose entry doesn't repeat `<name>`
- **WHEN** the script reads the lockfile
- **THEN** it lists `<name>` at the version in the folder's entry

#### Scenario: A Node.js runtime advisory

- **GIVEN** a finding is a Node.js core advisory or the line's end of life, for the package `node`
- **WHEN** the script correlates the saved call
- **THEN** its row is `runtime`, not checked against the lockfile, and the report shows it in a group of its own

#### Scenario: A finding the app doesn't run

- **GIVEN** the saved listing holds a resolved finding, a finding for another app, or one naming no installed package
- **WHEN** the script correlates the saved call
- **THEN** that finding gets no row, and `skipped` lists it with its reason
- **AND** the report counts the skipped findings by reason

#### Scenario: A package of a monorepo

- **GIVEN** the audit covers one package, and the workspace's lockfile is at the git root
- **WHEN** the script correlates the saved call
- **THEN** it checks the findings against the root's lockfile, and `lockfile` is its path from the package, such as `../../pnpm-lock.yaml`

#### Scenario: A lockfile above the git root

- **GIVEN** the audited repository has no lockfile, and a directory above its git root has one
- **WHEN** the script correlates the saved call
- **THEN** it reads no lockfile, and each installed package is `no-lockfile`

#### Scenario: A stray untracked lockfile

- **GIVEN** the audit covers one package, which holds an untracked `package-lock.json`, and the workspace's tracked `pnpm-lock.yaml` is at the git root
- **WHEN** the skill saves what `git ls-files` prints in `<repo>` for the lockfile names as `tracked-lockfiles.txt`, and passes it to the script as `--tracked`
- **THEN** the script skips the package's lockfile and reads the root's, and `untracked_lockfiles` names the skipped one
- **AND** when no lockfile is tracked, it reads none, each installed package is `no-lockfile`, and the report names the untracked lockfiles it skipped

#### Scenario: Two tracked lockfiles in one directory

- **GIVEN** the nearest directory with a tracked lockfile holds two, such as `package-lock.json` and `yarn.lock`
- **WHEN** the script correlates the saved call
- **THEN** it reads the one `packageManager` in that directory's `package.json` names, or else the first of `npm-shrinkwrap.json`, `package-lock.json`, `pnpm-lock.yaml` and `yarn.lock`

### Requirement: The correlation script's read grant is written like its paths

The script SHALL run under Node's permission model, with read access to the
repository and write access to the run folder only. The read grant SHALL be
written as `<repo>/<cdup>`, where `<cdup>` is what `git rev-parse --show-cdup`
prints in `<repo>`, so it matches the script's paths as written.

#### Scenario: The script runs under the permission model

- **GIVEN** the skill runs `checklist-correlate.cjs` with `--permission`, read access to `<repo>/<cdup>` and write access to the run folder
- **WHEN** the script correlates the saved call
- **THEN** it writes `correlation.json` in the run folder and prints a one-line summary
- **AND** it starts no process and writes nothing outside the run folder

#### Scenario: The repository is reached through a link

- **GIVEN** `<repo>` is written through a symlink or junction, so git's resolved top level is written another way
- **WHEN** the skill grants read access to `<repo>/<cdup>` and runs the script
- **THEN** every path the script reads is inside the grant, and the lockfile search stops at that same root
- **AND** a grant of the resolved top level would deny the script's reads

### Requirement: The saved vulnerability call keeps what the script reads

The skill SHALL save the `list_vulnerabilities` call with the tenant in its
`input`, and SHALL keep for each finding only the fields the script reads:
`advisory`, `app`, `evidence`, `kind`, `packages`, `severity` and `state`.

#### Scenario: Saving the call

- **GIVEN** `list_vulnerabilities` returns the app's findings
- **WHEN** the skill saves the call as `vulnerabilities.json`
- **THEN** `input` holds the tenant and the app, and each finding holds only the fields the script reads
- **AND** the script's `correlation.json`, and so the report, names the tenant

### Requirement: The live tier calls only listed read-only tools

The skill SHALL call only the tools on `SKILL.md`'s list of read-only tools. The
agent can't see tool annotations, so a test SHALL check that every listed tool is
annotated `readOnlyHint: true` in a recorded server's `tools/list`.

#### Scenario: A hook needs a tool that acts

- **GIVEN** a hook asks for two `take_heap_snapshot` captures, for `test_alert_channel`, or for `take_cpu_profile`
- **WHEN** the skill runs the live tier
- **THEN** it doesn't call the tool, because it isn't on the skill's list, and the item gets `live.status: not-checked` with a note saying what would check it

#### Scenario: The read-only list drifts from the server

- **GIVEN** a recorded `nsolid` server's `tools/list`
- **WHEN** the tool list test runs
- **THEN** it fails if a tool on `SKILL.md`'s list is missing or isn't annotated `readOnlyHint: true`

### Requirement: The skill never computes a score

Every percentage, cap, status and critical-gap list SHALL come from `score`. The
renderer SHALL print each entry of `scores` with its denominator and its cap,
whatever its name.

#### Scenario: The score shape changes

- **GIVEN** a package version whose `score` returns sub-scores with different names
- **WHEN** the renderer prints the summary
- **THEN** each sub-score prints as `<label>: <percent>% (<passed>/<scored> scored…)` with no change to the skill

#### Scenario: A capped score

- **GIVEN** a `scores` entry with `cap: 49`
- **WHEN** the renderer prints it
- **THEN** the line ends its denominator with `capped at 49%`, a number taken from `score.json`

### Requirement: The report is saved and relayed verbatim

The renderer SHALL save the report to `checklist-audit-<stamp>.md` in the run
directory, atomically, with `0o600` files in `0o700` directories on macOS and
Linux, and SHALL print the chat summary. The skill SHALL return that summary
verbatim.

#### Scenario: A completed audit

- **GIVEN** `score.json` exists in the run directory
- **WHEN** the skill runs the renderer
- **THEN** the report is saved, and `run.json` records its path, the items and `status: "complete"`
- **AND** the chat response is exactly the renderer's stdout: status, sub-scores, scope, the lifecycle line when not deployed, critical gaps, and the report's absolute path

#### Scenario: The report can't be saved

- **GIVEN** the renderer fails to write the report
- **WHEN** the skill handles the failure
- **THEN** it says the audit is incomplete, and doesn't paste a reconstructed report

### Requirement: Run files stay out of commits by default

The skill SHALL write `.nsolid/checklist/runs/.gitignore` containing `*` when it is
missing, before the first `--out` of a run, and SHALL NOT edit the team's own
`.gitignore`. The report SHALL be saved inside the run directory, so the same
file covers it.

#### Scenario: A first audit in a repository

- **GIVEN** `.nsolid/checklist/runs/.gitignore` doesn't exist
- **WHEN** the skill starts a run
- **THEN** it writes that file with `*` before it runs `version --out`, so no run file exists before the ignore file
- **AND** the report is saved in the run directory, which that file covers
- **AND** `.nsolid/checklist/applicability.yaml` stays outside it, so the team can commit its answers

### Requirement: A run keeps what a re-audit needs

`run.json` SHALL record the run's status, the checklist version, schema version,
plugin version and scoring model, the N|Solid tenant and app when known, the
audited commit, whether there were dirty paths and which, each linked
repository's name, checkout, paths read, commit and dirty paths, and each
in-scope item's hash and outcome.

#### Scenario: A completed run

- **GIVEN** an audit completes on commit `abc123` with a clean tree
- **WHEN** the renderer completes `run.json`
- **THEN** it holds `abc123`, `dirty: false`, `dirty_paths: []`, `schema_version`, and a `hash` for every id in `scope.json`, written from `scope.json` and the verdicts

#### Scenario: A fail by absence is fixed

- **GIVEN** an earlier run failed an item by absence with `searched: ["runbooks/**"]`, and `git diff --name-only <commit>` adds `runbooks/payments.md`
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item, although the verdict has no evidence path and the item's hash is unchanged

#### Scenario: A fix judged uncommitted is reverted

- **GIVEN** an earlier run passed an item on `src/app.js` while the tree was dirty, with `dirty_paths: ["src/app.js"]`, and the change has since been reverted, so `git diff <commit>` is empty
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item, and a previous dirty run without `dirty_paths` stops the re-audit and asks for a full audit

#### Scenario: A runbook deleted uncommitted is restored

- **GIVEN** an earlier run failed an item by absence with `searched: ["runbooks/**"]` while `runbooks/payments.md` was deleted uncommitted, with `dirty_paths: ["runbooks/payments.md"]`, and the runbook has since been restored, so `git diff <commit>` is empty
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item as `absence-resolved`; when the runbook is still gone, it selects the item as `files-changed`

#### Scenario: A runbook deleted inside a dirty submodule is restored

- **GIVEN** an earlier run failed an item by absence with `searched: ["vendor/lib/docs/**"]` while `vendor/lib/docs/payments.md` was deleted uncommitted inside the submodule `vendor/lib`, with `dirty_paths: ["vendor/lib"]`, and the runbook has since been restored, so neither commit moved and the diff is empty
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item as `absence-resolved`, because the files checked out now under a submodule that was dirty count as added, in the submodules nested in it too
- **AND** the same holds for a submodule inside a linked repository, searched as `infra:vendor/lib/docs/**`
- **AND** when that submodule isn't checked out now, every item with evidence under `vendor/lib/` is selected

#### Scenario: A change no verdict cites

- **GIVEN** an earlier run passed an item on evidence `src/app.js`, and a later commit, or an uncommitted change, adds `src/routes.js`
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects every item, each the change doesn't touch directly as `files-changed`, and carries nothing
- **AND** a change under `.nsolid/checklist/`, the audit's own files, selects nothing

#### Scenario: A service in a monorepo package

- **GIVEN** `.nsolid` sits in `svc/` of a monorepo, an earlier run passed an item on evidence `src/a.js`, and a later commit changed `svc/src/a.js`
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item, because the diff runs with `--relative` from `svc/`, and a change outside `svc/` selects nothing

#### Scenario: Evidence inside a git submodule

- **GIVEN** an earlier run passed an item on evidence `vendor/lib/src/limits.js`, where `vendor/lib` is a submodule, and a later commit inside it changed that file and moved the pointer
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item, because it also diffs inside the submodule from the commit the audited tree pointed at
- **AND** when that commit isn't in the submodule's checkout, it selects every item with evidence under `vendor/lib/`

#### Scenario: An earlier schema version

- **GIVEN** the previous run's `schema_version` differs from the new run's `version.json`, or isn't recorded
- **WHEN** the re-audit starts
- **THEN** it stops and asks for a full audit, before carrying any verdict

### Requirement: A re-audit says what it reuses, and a fresh audit reuses nothing

Before judging, a re-audit SHALL tell the user which run it builds on, how many items it judges again and how many it carries. When the user asks for a fresh audit, the skill SHALL judge every item and carry nothing.

#### Scenario: A re-audit starts

- **GIVEN** a complete run on commit `abc123`, and a new audit with no request for a fresh one
- **WHEN** `checklist-reaudit.cjs` has written `reaudit.json`
- **THEN** before step 4 the skill names that run and `abc123`, how many ids `rejudge` and `carry` hold, and that a fresh audit judges every item again

#### Scenario: Nothing changed

- **GIVEN** a complete run on `HEAD`, a clean tree and an unchanged checklist
- **WHEN** a new audit starts as a re-audit
- **THEN** `rejudge` is empty, and the skill says no item needs judging again since that run

#### Scenario: A change touches no item's evidence

- **GIVEN** a complete run, and a commit since that only edits a file no verdict cites
- **WHEN** a new audit starts as a re-audit
- **THEN** `rejudge` is empty, and the skill says no item needs judging again, not that nothing changed

#### Scenario: The user asks for a fresh audit

- **GIVEN** a complete run on `HEAD`
- **WHEN** the user asks to audit again from scratch
- **THEN** the skill starts a new run, runs neither `changed` nor `checklist-reaudit.cjs`, and judges every in-scope item
- **AND** the new run has no `changed.json`, `reaudit.json` or `verdicts/carried.json`, and the earlier run is left as it was

#### Scenario: A fresh audit finds an unfinished run

- **GIVEN** an unfinished run on `HEAD` with the same checklist version
- **WHEN** the user asks for a fresh audit
- **THEN** the skill starts a new run instead of resuming it, and says the unfinished one was left as it was

#### Scenario: A fresh audit finished after an unfinished run

- **GIVEN** an unfinished run R1 on `HEAD`, and a fresh run R2 that started after it and is complete
- **WHEN** the user asks for an audit, not a fresh one
- **THEN** the skill doesn't resume R1, because R2 is the newest run
- **AND** it builds a re-audit on R2, and R1 is left as it was

### Requirement: Deployment config in another repository is read, or named where it lives

When the audited repository's deployment config lives in another repository, the skill SHALL read the paths there that belong to the service, and cite them as `<name>:<path>`. A check whose artifact's location the user confirmed in step 2, recorded under `elsewhere` or `linked`, SHALL be judged `needs-execution` when that location can't be read, naming where it lives. A claim in the repository's docs alone SHALL leave a missing artifact as a fail by absence, citing the doc and the search paths.

#### Scenario: The deployment config is in another repository

- **GIVEN** the repository's docs say its manifests live in another repository, and the user gives a checkout at `../infra` with the paths `clusters/*/api/**`
- **WHEN** the skill answers the scope questions
- **THEN** `profile.json` and `run.json` link `infra` with that checkout and those paths, `run.json` adds its commit and dirty paths, and `applicability.yaml` keeps only its `name` and `include` for later runs
- **AND** a judge that finds resource limits in its `clusters/prod/api/values.yaml` cites `infra:clusters/prod/api/values.yaml`

#### Scenario: The deployment config can't be read

- **GIVEN** the user confirmed in step 2 that the NetworkPolicies live in a cluster and no checkout is available, recorded in `profile.json`'s `elsewhere`
- **WHEN** a judge finds no NetworkPolicy in the repository
- **THEN** it judges the check `needs-execution` with a `live-request` action that reads them from the cluster, names where they live, and doesn't fail the item by absence

#### Scenario: Only the docs claim an artifact lives elsewhere

- **GIVEN** the docs say the on-call rotation is run outside the repository, the user has not confirmed its location, and the audit finds no rotation
- **WHEN** a judge evaluates the on-call check
- **THEN** the item stays a fail by absence, with the doc cited and the search paths recorded

#### Scenario: A teammate reuses the linked repository's scope

- **GIVEN** `applicability.yaml` keeps `infra` and its `include` paths, but no prior run on this machine supplies its checkout path
- **WHEN** the next audit answers the scope questions
- **THEN** it asks for the checkout, keeps that path only in the ignored run files, and removes any legacy `path` from `applicability.yaml`

#### Scenario: A linked evidence path appears in the report

- **GIVEN** a verdict cites `infra:clusters/prod/api/values.yaml` and `src/server.ts`
- **WHEN** the renderer writes the report
- **THEN** it renders the linked evidence as inline code and the audited repository's own evidence as a relative link

#### Scenario: A linked repository changed since the previous run

- **GIVEN** a previous run read `infra` at commit `def456` and passed an item on `infra:clusters/prod/api/values.yaml`, and that file changed since
- **WHEN** the re-audit selects what to judge again
- **THEN** it selects that item
- **AND** when `def456` isn't in the checkout, it selects every item with evidence in `infra`

#### Scenario: The linked repositories changed

- **GIVEN** the previous run read no other repository and this one reads `infra`, or both read it in different paths
- **WHEN** the re-audit starts
- **THEN** it stops and asks for a full audit, before carrying any verdict

#### Scenario: The report names each commit

- **GIVEN** a run that read `infra` at commit `def456`
- **WHEN** the renderer writes the report
- **THEN** its provenance line names the audited commit and `infra` at `def456`, without the checkout's local path

#### Scenario: The user-confirmed elsewhere locations changed

- **GIVEN** an earlier run failed an artifact by absence, and the new run's `profile.json` adds its user-confirmed external location under `elsewhere`
- **WHEN** the re-audit compares the runs
- **THEN** it requires a full audit before writing `reaudit.json` or `verdicts/carried.json`
- **AND** removing a location or changing its `what` or `where` also requires a full audit; reordering the same locations does not
- **AND** an older run without a profile or `elsewhere` counts as having no locations, while malformed locations require a full audit

#### Scenario: A linked repository changed while a run was interrupted

- **GIVEN** an unfinished run recorded `infra` at commit A and judged some groups, and that checkout now has commit B while the primary repository's HEAD is unchanged
- **WHEN** the skill considers resuming the run
- **THEN** it checks the linked checkout's top and HEAD against the saved path and commit, starts a new run, and leaves the unfinished run and its verdicts as they are
- **AND** a missing checkout or a linked entry without its path or commit also requires a new run

#### Scenario: Every linked checkout still matches an unfinished run

- **GIVEN** the unfinished run's primary HEAD and checklist version still match, and every linked checkout's top and HEAD match its saved path and commit
- **WHEN** the skill considers resuming the run
- **THEN** it resumes at the first incomplete step without replacing the recorded linked commits

#### Scenario: A linked checkout changed without a commit while a run was interrupted

- **GIVEN** an unfinished run recorded `infra` clean at commit A, and `clusters/prod/api/values.yaml` there now changes `replicas: 2` to `replicas: 0` without a commit
- **WHEN** the skill considers resuming the run
- **THEN** the top and HEAD still match, but `git status` shows a modified file, so it starts a new run and leaves the unfinished one as it was
- **AND** a linked checkout that was already dirty when the run recorded it also starts a new run, since its content can't be verified

#### Scenario: A linked include path stays inside the service

- **GIVEN** `infra` is linked with `clusters/*/api/**`, and holds `clusters/prod/api/values.yaml` and `clusters/prod/other-service/api/values.yaml`
- **WHEN** a judge lists the linked paths
- **THEN** it runs `git -C <path> ls-files -- ':(glob)clusters/*/api/**'`, which lists only `clusters/prod/api/values.yaml`

#### Scenario: A fail by absence cites the doc that says where the artifact lives

- **GIVEN** a previous run failed the network-policy item by absence, citing `README.md` and searching `infra:clusters/prod/**/networkpolicy*.yaml`
- **WHEN** a matching NetworkPolicy is committed in `infra`, and the re-audit runs
- **THEN** it judges the item again for `absence-resolved`, even though the verdict cites a doc

### Requirement: Every service means every service in one inventory

Before judging, the skill SHALL list the services the repository builds and runs in `inventory.json`, and every check about every service SHALL walk that list. It SHALL start from the last complete run's inventory and change only the services and `excluded` entries the changed paths touch, and the `deploy` mappings the next requirement adds or drops. It SHALL list them afresh when there's no earlier inventory, its commit isn't in the checkout, that run's dirty state is unknown, or the user asks.

#### Scenario: The inventory is built before judging

- **GIVEN** a monorepo with a TypeScript `apps/api`, a JavaScript `apps/profiling-ingress` and an operators' CLI in `apps/ctl`
- **WHEN** the skill profiles the project
- **THEN** `inventory.json` lists `api` and `profiling-ingress` with their entrypoints, and lists `apps/ctl` under `excluded` with its reason
- **AND** each service's `deploy` lists the files that deploy it, such as `deploy/api.yaml` in this repository or `infra:clusters/prod/api.yaml` in a linked one

#### Scenario: A run starts from the last inventory

- **GIVEN** the newest complete run's inventory lists `api` with `deploy: ["deploy/api.yaml", "charts/api/values.yaml"]`, and since that run's commit only `apps/ingest` and its Dockerfile were added
- **WHEN** a new run profiles the project
- **THEN** its `inventory.json` adds `ingest` and keeps `api` exactly as it was, so the re-audit stops and asks for a full audit, naming `ingest` as the added service
- **AND** `excluded` gets the same treatment, adding or dropping only the entries that the changed paths touch
- **AND** on an unchanged commit, here and in each linked checkout, with no `dirty_paths` in either run and unchanged linked scopes, no path changed, so the inventory is the same as the last one and the re-audit carries what still holds
- **AND** the inventory is listed afresh when there is no earlier inventory, its commit isn't in the checkout, that run's dirty state is unknown, or the user asks
- **AND** before judging, in a fresh audit too, the skill says the inventory was copied from that run, and that asking to "list the inventory afresh" rebuilds it

#### Scenario: A check about every service

- **GIVEN** an inventory of 13 services, two of which register no crash handlers
- **WHEN** a judge checks that every service handles crashes
- **THEN** it fails the check, and its note names the two services
- **AND** every judge, with any model, counts the same 13

#### Scenario: The report lists the services

- **GIVEN** a run with an inventory
- **WHEN** the renderer writes the report
- **THEN** it lists the services audited, and what wasn't counted as a service, with the reason
- **AND** when step 1 copied the inventory, it names the run it came from, `inventory_from` in `run.json`, and says that asking to list the inventory afresh rebuilds it

#### Scenario: The services changed since the previous run

- **GIVEN** the previous run's inventory lists `apps/api` and `apps/worker`, and this run's lists `apps/api` and `apps/ingest`
- **WHEN** the re-audit starts
- **THEN** it stops and asks for a full audit, naming the service added and the one removed
- **AND** a previous run without an inventory needs a full audit too

#### Scenario: A second service shares a listed path

- **GIVEN** the previous run's inventory lists `api` at `.` with `src/app.js`, and this run's adds `worker` at `.` with `src/worker.js`
- **WHEN** the re-audit starts
- **THEN** it stops and asks for a full audit, naming `.` with `src/worker.js` as added, before carrying any verdict

#### Scenario: A service gains an entrypoint

- **GIVEN** the previous run's inventory lists `api` at `.` with `src/app.js`, and this run's lists it with `src/app.js` and `src/worker.js`
- **WHEN** the re-audit starts
- **THEN** it stops and asks for a full audit
- **AND** renaming a service, or listing its entrypoints in another order, carries as before

#### Scenario: A service is mapped to another deployment config

- **GIVEN** the previous run's inventory maps `api` to `deploy/old.yaml`, a pass on resource limits cites that file, and this run's maps `api` to `deploy/new.yaml`
- **AND** both files are tracked, and neither changed since the previous run
- **WHEN** the re-audit starts
- **THEN** it stops and asks for a full audit, naming the service with each mapping, before carrying any verdict
- **AND** so does a service with another `image` or `kind`, while the same `deploy` paths in another order carry as before

#### Scenario: This run has no inventory

- **GIVEN** a previous run with an inventory, and a resumed run without `inventory.json`
- **WHEN** the re-audit starts
- **THEN** it carries nothing, and says to write `inventory.json` as step 1 says and run the re-audit again

### Requirement: A copied inventory is updated from every change since its run

When a run copies the last inventory, the changed paths SHALL be, in each checkout, the changes since the commit that run recorded there, that run's `dirty_paths` there and the uncommitted changes now. Before judging, the skill SHALL drop each copied `deploy` path no linked `include` covers now, map from every included path a service step 1 added or changed and every path a new `include` lists, and rebuild a linked repository's mappings when its recorded commit isn't in its checkout.

#### Scenario: A file dirty in the last run was restored since

- **GIVEN** the newest complete run recorded commit `abc123` with `apps/ingest/Dockerfile` deleted and not committed, so its `dirty_paths` lists that file and its inventory has no `ingest`
- **AND** the file was restored since, so neither `git diff` against `abc123` nor `git status` shows it
- **WHEN** a new run profiles the project, in a fresh audit too
- **THEN** `apps/ingest/Dockerfile` counts as changed, since that run's `dirty_paths` lists it, and the inventory adds `ingest`
- **AND** a linked repository's recorded `dirty_paths` count the same way

#### Scenario: The audit root is a package

- **GIVEN** `.nsolid` is in `packages/api` of a monorepo, and since the last run's commit `packages/api/src/main.ts` and `packages/web/Dockerfile` changed
- **WHEN** a new run lists the changed paths
- **THEN** it runs `git diff --relative --name-status <commit> -- .` in `packages/api`, which prints only `src/main.ts`, relative to `packages/api` as the inventory's paths are
- **AND** each linked checkout is diffed from its own top, within its `include` paths

#### Scenario: A linked include path is narrowed

- **GIVEN** the last run read `infra` with `clusters/*/api/**` and mapped `api` to `infra:clusters/prod/api/values.yaml` and `infra:clusters/staging/api/values.yaml`
- **AND** the user now confirms `clusters/prod/api/**` alone, and neither checkout changed
- **WHEN** step 2 confirms the linked repositories
- **THEN** `api`'s `deploy` drops `infra:clusters/staging/api/values.yaml` before any judge runs, so the full audit the re-audit asks for judges the current mappings
- **AND** for an `include` the last run didn't have, the skill reads every path it lists and maps what deploys a service, before judging

#### Scenario: A service was added since the last run

- **GIVEN** the last run's inventory has no `ingest`, and `infra` is linked with `clusters/*/**` and already holds `clusters/prod/ingest/deployment.yaml`
- **AND** since that run only `apps/ingest` and its Dockerfile were added, so no linked path changed
- **WHEN** step 1 adds `ingest` and step 2 confirms the linked repositories
- **THEN** `ingest`'s `deploy` lists `infra:clusters/prod/ingest/deployment.yaml`, read from every included path, before any judge runs
- **AND** so does a service whose name, `path` or `image` step 1 changed, which also loses the copied mappings that no longer deploy it, while every other service keeps its copied mappings
- **AND** step 1 fills in every field of a service it adds or changes from the whole checkout, so a deploy file in this repository that didn't change maps it too

#### Scenario: A linked repository's recorded commit is gone

- **GIVEN** the last run recorded `infra` at `def456` and mapped `api` to `infra:clusters/prod/api/values.yaml` and `infra:clusters/prod/api/hpa.yaml`
- **AND** `def456` isn't in the checkout now, after a force-push, and `clusters/prod/api/hpa.yaml` was deleted
- **WHEN** step 2 confirms the linked repositories
- **THEN** it drops every copied `infra:` mapping and maps all of `infra`'s included paths again, so `api` keeps `infra:clusters/prod/api/values.yaml` and loses `infra:clusters/prod/api/hpa.yaml`

#### Scenario: The last run's dirty state is unknown

- **GIVEN** the newest complete run's `run.json` has `"dirty": true`, or no `dirty`, and no `dirty_paths`
- **WHEN** a new run profiles the project, in a fresh audit too
- **THEN** it lists the inventory afresh, without `inventory_from`, since no diff can say which files that inventory was listed from
- **AND** when that run's entry for a linked repository is the same, step 2 drops every copied mapping for it and maps all its included paths again

### Requirement: A copied inventory looks inside each changed submodule

When a changed path of a copied inventory is a submodule, which `git diff --raw` shows with mode `160000`, the skill SHALL add the changes inside it since its old commit, and SHALL list the services under it afresh when it was added since, its old commit isn't in it, it isn't checked out, or the last run's `dirty_paths` lists it. This SHALL hold in each linked checkout and in a fresh audit too.

#### Scenario: A service was added inside a submodule

- **GIVEN** `vendor/lib` is a submodule, and since the last run's commit its pointer moved to a commit that adds `apps/ingest/main.js` and `apps/ingest/Dockerfile`
- **WHEN** a new run lists the changed paths
- **THEN** `git diff --relative --name-status <commit> -- .` prints only `vendor/lib`, and `git diff --relative --raw --no-abbrev --ignore-submodules=none <commit> -- .` prints it as `:160000 160000 <old> <new> M`
- **AND** `git -C vendor/lib diff --name-status <old> --` prints `apps/ingest/main.js` and `apps/ingest/Dockerfile`, which step 1 adds as `vendor/lib/apps/ingest/main.js` and `vendor/lib/apps/ingest/Dockerfile`, so the inventory adds `ingest`

#### Scenario: A submodule's changes can't be listed

- **GIVEN** `vendor/lib` was added since the last run's commit, so its old mode is `000000`, or its old commit isn't in its checkout, or that run's `dirty_paths` lists it
- **WHEN** a new run lists the changed paths
- **THEN** it lists the services under `vendor/lib` afresh, and keeps the copied entries for the rest

### Requirement: A critical gap gets a second look before it's reported

Before scoring, every critical fail judged in the run SHALL be checked again by a judge that didn't write it, which SHALL overturn it only with evidence from the run and a complete replacement that satisfies the verdict contract. Each judge SHALL save decisions in its own group's file; only the main session SHALL combine them for the report after every group finishes. The report SHALL say how many held and list each overturned gap with its reason.

#### Scenario: The first judge missed a guard in another service

- **GIVEN** a judge failed SSRF protection, a critical item, after reading one service, and another service in the inventory checks every resolved address against a block list
- **WHEN** the second look searches every service in the inventory
- **THEN** it saves the complete replacement verdict and reason in its group's second-look record before rewriting the verdict as a `pass`, with every check and required field consistent with that outcome
- **AND** the main session includes its report fields in `second-look.json` as `overturned`
- **AND** the report lists it under Second look

#### Scenario: A check read stricter than it is written

- **GIVEN** a judge failed a critical item on a check whose `pass_if` the code meets, by reading the check stricter than it is written
- **WHEN** the second look reads the failing check against its `pass_if`
- **THEN** it overturns the fail, and its reason says what the check asks and where the code meets it

#### Scenario: The fail holds

- **GIVEN** a critical fail by absence for an on-call rotation, and no rotation in the repository, its docs or a linked repository
- **WHEN** the second look checks it
- **THEN** the verdict stays a `fail`, `second-look.json` records it as `confirmed`, and the summary says how many held

#### Scenario: A re-audit's carried verdicts

- **GIVEN** a re-audit that carries a critical fail from the previous run
- **WHEN** the second look picks what to check
- **THEN** it skips the carried verdict, which had its second look in its own run

#### Scenario: A run resumes after the second look

- **GIVEN** an interrupted run whose per-group records have decisions for every selected id and all replacements have been applied
- **WHEN** it resumes at step 5 or later
- **THEN** it merges the facts again and rebuilds a missing combined file without judging those items again

#### Scenario: Two groups finish their second looks in parallel

- **GIVEN** the main session saved the selected critical fails for `security` and `operations` before dispatching their second judges
- **WHEN** those judges finish in parallel
- **THEN** each writes only `second-look/<group>.json` and its group's verdict file
- **AND** only the main session writes `second-look.json`, containing both groups' report fields after every selected id has a decision and its replacement has been applied

#### Scenario: A group has not finished when the run resumes

- **GIVEN** one group's second-look record is complete and another has selected ids without decisions
- **WHEN** the run resumes, even if a combined `second-look.json` exists
- **THEN** it finishes the incomplete group before scoring or rendering, preserving the completed group's decisions

#### Scenario: An overturned check needs execution

- **GIVEN** the second judge can settle a critical fail only by running a command
- **WHEN** it replaces the verdict with `needs-execution`
- **THEN** it rewrites the summary, confidence, evidence and every check consistently, with at least one needs-execution check, no failing check, and an action with its kind and command

#### Scenario: An interruption follows a saved overturn

- **GIVEN** a group's record saved an overturned decision and its complete replacement, but the run stopped before applying it to the verdict file
- **WHEN** the run resumes
- **THEN** it applies the saved replacement and keeps the original selected id and reason, even if an earlier attempt already changed that fail into a pass
- **AND** it discards `score.json` when a verdict changes and scores again before rendering

#### Scenario: A scoring retry changes a verdict

- **GIVEN** the second look finished and an `INVALID_RESULTS` retry rewrites an item as a critical fail
- **WHEN** the skill resubmits the verdicts
- **THEN** it first discards that item's old second-look decision, the combined file and any score, selects the new critical fail and completes its second look
- **AND** a retry that changes an item to another outcome removes its obsolete selection and decision before rebuilding the combined file

#### Scenario: A resumed second look changes an already scored run

- **GIVEN** an unfinished run has `score.json` but its second look is incomplete
- **WHEN** completing the second look changes a verdict
- **THEN** it discards the score and runs step 7 again before rendering

### Requirement: Client-only repositories are out of v1

The skill SHALL audit server-side services. Given a repository that is only a
distributed client, it SHALL say so, and stop unless the user asks to continue.

#### Scenario: An Electron app

- **GIVEN** the repository is an Electron app with no server package
- **WHEN** the skill profiles it
- **THEN** it says v1 audits server-side services, and asks whether to continue before judging
