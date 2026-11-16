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

- **GIVEN** the newest run's `run.json` has `status: "in-progress"`, the same `checklist_version` and the same commit as now
- **WHEN** the skill starts an audit
- **THEN** it compares the version with what `version` prints on stdout, without `--out`, so nothing in that run is overwritten
- **AND** it resumes that run at the first step whose file is missing
- **AND** if the version or the commit differ, it starts a new run and says the unfinished one was left as it was

#### Scenario: New content adds a section

- **GIVEN** `scope.json` lists a section the group table doesn't name
- **WHEN** the skill judges
- **THEN** that section is judged as its own group, and its items get verdicts

### Requirement: Verdicts follow the contract

Each verdict SHALL carry an outcome from `pass`, `fail`, `needs-execution` and
`self-attested`. Pass and fail SHALL carry a confidence. A pass SHALL cite at
least one evidence path, and a fail SHALL cite one or list where it searched. Each
verdict SHALL carry one check result per item check, consistent with the outcome.

#### Scenario: A partly met item

- **GIVEN** one of an item's checks passes and another fails
- **WHEN** the judge writes the verdict
- **THEN** the outcome is `fail`, and the summary says which part is met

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
- **WHEN** the skill writes `correlation.json`
- **THEN** the finding is marked `same-version`, `other-version` or `not-in-lockfile` against the lockfile
- **AND** the report says that lockfile packages the app doesn't load weren't checked, and points to `ns-audit-dependencies`

#### Scenario: The vulnerability listing fails

- **GIVEN** N|Solid is connected, and `list_vulnerabilities` returns an error
- **WHEN** the skill writes `correlation.json`
- **THEN** the file has `error` in place of `findings`
- **AND** the report says the listing failed and why, and says neither that N|Solid wasn't connected nor that no findings were returned

#### Scenario: The vulnerability listing is partial

- **GIVEN** the app-scoped `list_vulnerabilities`, called with an explicit `limit` of at most 200, fills its limit or carries a cut notice
- **WHEN** the skill writes `correlation.json`
- **THEN** the file keeps every observed finding and records the reason in `partial`
- **AND** the report shows the observed findings and the reason, and never says that no deployed findings were returned, even when the partial list is empty

#### Scenario: A partial marker has no usable reason

- **GIVEN** `correlation.json` has a `partial` property other than `false`, with a blank or non-string reason
- **WHEN** the report is rendered
- **THEN** the listing remains partial, with `reason not recorded`, and an empty finding list is never presented as clean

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
audited commit, whether there were dirty paths and which, and each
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
- **THEN** it selects that item as `absence-resolved`, and it carries the fail when the runbook is still gone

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

### Requirement: Client-only repositories are out of v1

The skill SHALL audit server-side services. Given a repository that is only a
distributed client, it SHALL say so, and stop unless the user asks to continue.

#### Scenario: An Electron app

- **GIVEN** the repository is an Electron app with no server package
- **WHEN** the skill profiles it
- **THEN** it says v1 audits server-side services, and asks whether to continue before judging
