# Design

Read on 2026-10-23. Counts are from sourcerer's `checklist.yaml` on `nsolid-7-adr`
at `23613d2`: 259 items in 18 sections, of them 85 critical, 157 important and
17 hardening. The design builds on sourcerer's `AUDIT-SKILL-SPEC.md` and Bryce's
Sourcerer Launch Plan (Oct 21), and mentions them only where it settles or
changes something. An earlier draft followed a `CHECKLIST-CLI-SPEC.md` that isn't
on any sourcerer branch or issue, so everything this design needs from the CLI is
written down here, under "Contracts".

## Goals / Non-Goals

**Goals**

- Settle the flow of `ns-audit-checklist` and every call it makes to the
  checklist CLI.
- Settle the commands, and the files the skill and the CLI exchange: facts,
  verdicts and score.
- Settle what is saved under `.nsolid/`, and what the chat relays.
- Give each open launch decision a place in the design, so whichever way it
  closes, the change is local.

**Non-goals**

- How `score` computes. That belongs to sourcerer: weights, the cap and the
  scoring model.
- How the live tier matches each of the 61 hooks to its query. That is #17, which
  starts from the hook text. This design sets the rules every query follows.
- The re-audit's selection rules. That is #18. This design only keeps what it will
  need.
- Backends other than N|Solid, CI-triggered runs, the remediation skills and the
  Distributed Clients section. None of them are in v1.

## Architecture

Three parties. The CLI is the only one that knows the checklist, and the agent is
the only one that sees the code.

| Party | Does | Never does |
|---|---|---|
| The agent, following `SKILL.md` | Profiles the project, answers the scope questions, judges each item, queries N\|Solid, writes facts and verdicts | Computes a score, or keeps checklist text from memory |
| The checklist CLI: sourcerer's module at an exact pinned version, vendored into the skill | Serves items and questions, scopes, validates and scores, and diffs versions | Reads the project (Node's permission model enforces it), touches the network, or receives code |
| `render-checklist-report.cjs`, in the skill | Turns the run directory into the report, completes `run.json`, saves the report, and prints the chat summary | Computes a score, or calls the CLI |

**The skill runs the vendored copy, and only that.** `packages/core` depends on
sourcerer's package at an exact version. At build time, `skills:sync` copies the
package's single-file ESM build into `skills/ns-audit-checklist/vendor/checklist.mjs`,
and `skills:check` fails when the copy drifts from the pinned package. So:

- the skill and `nsolid-plugin checklist` run the same pinned module;
- the skill works offline, and before the package is ever published: before GA,
  `packages/core` installs it from a local tarball, and the sync copies it from
  there;
- there is no `npx` startup and no `npx` error path.

**The chain from the lockfile to the user holds.**

- **Before GA, the tarball is committed** as
  `packages/core/vendor/<name>-<version>.tgz`. pnpm records its sha512 in
  `pnpm-lock.yaml`. With pnpm 10, a frozen install fails with
  `ERR_PNPM_TARBALL_INTEGRITY` when the file changes under the same name.
- **CI installs with `--frozen-lockfile`** (`test.yml:32`), so `node_modules` holds
  the version the lockfile pins. `skills:check` then compares the committed
  `vendor/checklist.mjs` with that package byte for byte, so users run what the
  lockfile names, before GA and after. `.gitattributes` keeps every file LF, so the
  comparison holds on a Windows checkout too.
- **A checklist fix reaches users only through a plugin release.** Nothing bumps
  the pin automatically. Whoever cuts the plugin release bumps it when sourcerer
  publishes a version, reruns `skills:sync`, and commits both. `skills:check` fails
  the release if one of the two is missing.
- **The bump's diff stays reviewable.** `.gitattributes` marks
  `skills/ns-audit-checklist/vendor/checklist.mjs` `linguist-generated=true`, so
  GitHub collapses the build. Reviewers check the pin, and `skills:check` checks
  the copy.

`nsolid-plugin checklist` stays, for people and CI. The skill doesn't call it.

The renderer lives in the skill, not in `packages/core`, for the same reason: an
offline run needs its report. `ns-audit-dependencies` splits its work the same
way: its renderer is tested from `packages/core/test/unit/skills/`.

```mermaid
sequenceDiagram
    participant U as User
    participant A as Agent (SKILL.md)
    participant C as vendor/checklist.mjs
    participant N as nsolid MCP server
    participant R as render-checklist-report.cjs
    A->>C: version
    A->>A: 1. profile the project (git ls-files, manifests, CI, IaC)
    A->>C: applicability-questions
    A->>U: ask only the "ask" questions, and the N|Solid tenant and app
    A->>C: applicable --facts (scope: ids, hashes)
    loop six section groups (parallel where the harness has sub-agents)
        A->>C: applicable --facts --section <group> (audit fields)
        A->>A: judge each item, write verdicts/<group>.json
    end
    A->>C: applicable --facts (report fields, for the renderer only)
    A->>C: applicable --facts --nsolid-verifiable (hooks, pitches)
    opt nsolid server connected, tenant and app known
        A->>N: tools on the skill's read-only list, one call per distinct tool and arguments
        A->>A: add live results to the verdicts, save the list_vulnerabilities call
        A->>A: checklist-correlate.cjs: the saved call and the tracked lockfile give correlation.json
    end
    A->>C: score --facts --results verdicts/
    C-->>A: score.json (or validation errors)
    A->>R: run directory
    R-->>A: chat summary on stdout, report saved to disk
    A->>U: summary, verbatim
```

## The flow

`$CL` stands for:

```
node --permission --allow-fs-read="<skill-dir>/vendor/checklist.mjs" --allow-fs-read="<runs-dir>" --allow-fs-write="<runs-dir>" "<skill-dir>/vendor/checklist.mjs"
```

- **The CLI can't read the project.** `<runs-dir>` is the absolute path of
  `.nsolid/checklist/runs/`, which holds only run files. With `--permission`,
  Node lets the process read its own file and read and write that folder, and
  nothing else: no source, no `.env`, no child process. A read outside fails with
  `ERR_ACCESS_DENIED`. `--out`'s temp file and rename stay inside the folder, and
  so does the old `run.json` that `changed --hashes` reads.
- **The flag is stable from Node.js 22.13,** so that is the skill's own floor
  (step 0). The plugin's `engines` floor stays 22.3, and no other skill changes.
  Node 22.12 rejects the flag with `bad option: --permission`.
- **Paths are quoted** the way the other skills write them, for a profile path
  with a space in it. Windows PowerShell 5.1 passes `--fields id,section,priority`
  to node as one argument.

Every command writes its
output with `--out <run-dir>/<file>`, and the agent reads only the file it needs
for the step. The agent never redirects stdout into a file:

- a redirect in Windows PowerShell 5.1 writes UTF-16 (or UTF-8 with a BOM), and
  `JSON.parse` would fail in the renderer, after all the judging;
- the agent's Write tool and a redirect don't set file modes, and `--out` writes
  `0o600` (on macOS and Linux; see "Writes are private").

### 0. Start or resume a run

The skill first checks two things, and stops on either (see "Error paths"):

- **A git repository with at least one commit** (`git rev-parse HEAD`). Evidence
  paths come from `git ls-files`, and `run.json` records the commit.
- **Node.js 22.13 or later** (`node --version`), the first release where
  `--permission` is stable. The rest of the plugin still runs on 22.3.

Then it picks the directory that holds `.nsolid`, by the first rule that applies:

1. **The user's request.** When the user asks to audit one package, or the whole
   repository, that directory is used, even when another one already holds
   `.nsolid`. A package audit writes `<package>/.nsolid` and leaves the root's
   `.nsolid` as it is. Later runs started inside that package find the package's
   `.nsolid` first, by rule 2.
2. **The nearest `.nsolid`** from the current directory up to the git root.
3. **The git root** (`git rev-parse --show-toplevel`), even when the user started
   in a monorepo package: a package alone can't see the root's CI, Dockerfiles or
   lockfile, and would fail items they meet. A package is chosen unasked only
   when it has its own CI and deploy config.

The skill tells the user which root it chose when that isn't the current
directory.

Then it looks for an unfinished run: the newest run in
`.nsolid/checklist/runs/`, when its `run.json` has `status: "in-progress"`. When
there is one, the skill runs `$CL version` without `--out` and reads its stdout:
four fields, no file, so no redirect, and nothing in the old run is overwritten.

- **It resumes that run** when the run's `checklist_version` matches that output,
  its commit is still `HEAD`, and every recorded linked checkout is still at its
  saved commit. For each `linked` entry, `git -C <path> rev-parse --show-toplevel`
  must identify that checkout's top, and `git -C <path> rev-parse HEAD` must match
  the saved `commit`. The checkout must also be clean, then and now: its saved
  `dirty` is `false`, and step 0's two commands print nothing at its top. A dirty
  checkout can't be verified, since a file already dirty can change again with
  the same path. A missing checkout, path or commit, a changed commit, or a dirty
  checkout starts a new run and leaves the unfinished one's verdicts as they are.
  This keeps groups judged against infrastructure commit A, or against edits on
  top of it, from being combined with groups judged against other content while
  provenance still names A.
  It picks up at the first step whose file is
  missing. At step 5 or later, it first merges every `facts_updates` and runs
  step 3 again: that merge rewrites files that already exist, so a run that
  stopped before it would otherwise score without it, with a missing verdict for
  every item a judge settled through facts. Merging twice is harmless.
- **Otherwise it starts a new run,** and says the unfinished one was left as it
  was.
- **A request for a fresh audit** always starts a new run, and says the
  unfinished one was left as it was (#54).

Only the newest run can be resumed. An unfinished run with a newer run after it,
such as a fresh audit that finished, is never picked up again: resuming it would
build on its older, partial verdicts instead of the newer run's (#54).

A new run:

1. The skill writes `.nsolid/checklist/runs/.gitignore`, containing `*`, if it is
   missing, creating `runs/` for it. Run files stay out of commits by default, and
   the team's own `.gitignore` is never edited. This comes before any run file.
2. `$CL version --out <run-dir>/version.json` prints `checklist_version`,
   `schema_version`, `scoring_model` and `package_version`. The first `--out`
   creates the run directory, `0o700`.
3. The skill writes `run.json` with `status: "in-progress"`, the versions from
   `version.json`, `git rev-parse HEAD`, `dirty_paths`, and `dirty`, whether
   `dirty_paths` has any path. `dirty_paths` is what
   `git diff --relative --name-only --no-renames --ignore-submodules=none HEAD` and
   `git ls-files --others --exclude-standard` print, both with
   `-c core.quotePath=false` so a non-ASCII name isn't quoted, from the directory
   that holds `.nsolid`. That directory may be a package in a monorepo: both
   commands then print paths relative to it, as evidence paths are, and leave out
   the rest of the repository. A repository with `.nsolid` at its top is
   unchanged.

If `vendor/checklist.mjs` is missing or doesn't run, the skill stops before it
reads any code.

### 1. Profile the project

The agent makes one pass over `git ls-files`, the package manifests, CI config,
Dockerfiles and IaC. It records:

- the language, package manager, frameworks and test runner;
- the CI provider and the deploy target;
- the workspace packages;
- the lifecycle: `deployed`, `not-deployed` or `unknown`.

These go to `profile.json`. Every judge reads it instead of discovering the stack
again. In the Oct 1 audit, each of the eight reviewers rediscovered the stack.

In the same pass the agent writes `inventory.json` (#54): the services the
repository builds and runs, each with its `name`, `path`, `kind` (`server`,
`worker` or `job`), `language`, `entrypoints`, `image` and `deploy` (the
files that deploy it, here or as `<name>:<path>` in a linked repository); and
under `excluded`, what looks like a service but isn't, with the reason. It
cross-checks the workspace packages, the Dockerfiles, the compose services and
the deploy manifests, so a service any of them names is either listed or
excluded on purpose. Before this,
each judge found the services on its own: on one commit, one model never looked
at two JavaScript services among TypeScript ones and passed checks that another
model failed on exactly those two.

A run starts from the newest complete run's `inventory.json` when there is one,
and changes only the services and `excluded` entries that the changed paths
touch. As in the re-audit, those are the changes since the commit that run
recorded, that run's `dirty_paths` and the uncommitted changes now. A file dirty
then and restored since leaves no diff, but that inventory was listed from it.
In the audited checkout they come from
`git diff --relative --name-status <commit> -- .`, run where `.nsolid` is, so a
package audit gets its own paths, relative to it, and not its siblings'. Each
linked checkout is diffed from its own top, within its `include` paths, once
step 2 has confirmed them. Before judging, step 2 also removes each copied
`deploy` path that the linked repositories and their `include` paths no longer
cover, and reads every path a new `include` lists. Narrowing a scope changes
neither checkout, so no diff would drop the stale mapping, and the full audit
the re-audit then asks for would judge it. A service step 1 adds, or whose
name, `path` or `image` it changes, is read from the whole checkout and mapped
again from every included path, as when the inventory is listed afresh. A new
`apps/ingest` whose manifest already sat in `infra` changes no linked file, so
the changed paths alone would leave it with no deploy file on every later run.
The other services keep their copied mappings. When a linked repository's
recorded commit isn't in its checkout, there is no diff to tell a deleted file
from an unchanged one, so step 2 drops all that repository's copied mappings
and maps its included paths again. Updating `excluded` the same way
keeps the report's "Not counted as services" list
current as libraries, CLIs or fixtures are added or dropped. Which files count
as entrypoints and deployment config is the model's call, and the re-audit needs
a full audit on any difference in a service's `path`, `entrypoints`, `kind`,
`image` or `deploy`. An inventory listed afresh on an unchanged commit can
differ in one file and force a full audit for nothing. Starting from the last
one also lets two runs, or two models, on one commit compare their judges alone.
The inventory is listed afresh when there is no earlier inventory, its commit
isn't in the checkout, its dirty state is unknown, or the user asks; a fresh audit judges every item again
but still starts from the last inventory. So a service missed once stays missed
until its files change, and the skill says where the inventory came from: the
run records `inventory_from`, the skill names that run before judging, and the
report does too, with "list the inventory afresh" as the way to rebuild it.

Two kinds of change leave no path a copied inventory can be updated from. A run
that was dirty and recorded no `dirty_paths` was listed from files no diff can
name, so its inventory isn't copied: the run lists the inventory afresh, and
step 2 maps a linked repository with such an entry again from all its included
paths. And `git diff --name-status` prints a submodule whose pointer moved as
one path, its own, so a service added inside it would never be read.
`git diff --relative --raw --no-abbrev --ignore-submodules=none <commit> -- .`
shows each submodule as a line with mode `160000`, with its old and new
commit. Step 1 adds what `git -C <submodule> diff --name-status <old> --` and
its untracked files list, as the re-audit script does. When nothing can list
those changes, because the submodule was added since, its old commit isn't in
it, it isn't checked out, or it was dirty in that run, the services under it
are listed afresh. Both rules hold in a fresh audit too, since it also starts
from the last inventory.

If the repository is only a distributed client (an Electron app or a published
CLI, with no server), the skill says that v1 audits server-side services and stops,
unless the user asks to go on. This follows the "client-only audits" decision.

### 2. Answer the scope questions

`$CL applicability-questions --out questions.json` lists what has to be known.
Each question has an id, its text, the items it gates, and an `ask` flag for the
questions no file can answer, such as multi-tenancy or a BFF.

The agent answers each question `yes`, `no` or `unknown`, with evidence and a
source, following `references/applicability.md`. That file carries the signal
ladder and per-pattern heuristics of `AUDIT-SKILL-SPEC.md`. Only a strong, specific
signal answers `no`. A weak signal, or none, answers `unknown`, and `unknown`
keeps the item in scope.

- **Earlier answers are reused.** `.nsolid/checklist/applicability.yaml` keeps the
  answers from earlier runs. The agent asks again only when a new signal
  contradicts a kept answer.
- **The `ask` questions go to the user.** So do the N|Solid tenant and app that
  run this service, when the `nsolid` server is connected. Production and staging
  are usually separate tenants, so the app alone could confirm production
  readiness from staging data. Both go in `run.json` and `applicability.yaml`. In a
  run with no one to answer, a question stays `unknown` and its items are reported
  as "assumed applicable, unconfirmed", and the live tier doesn't run.
- **Regulatory scope comes from the team's ADR.** The skill reads it from the
  regulatory-scope ADR, found through `.nsolid/decisions.yaml` or by its `source`
  `urn:sourcerer:profile:regulatory-scope`. In v1 it only changes how tags are
  shown, so it goes into `profile.json`, not into the facts. Without the ADR, every
  regulatory tag is undetermined, and the report offers `ns-decision-records` to
  record the scope. The skill doesn't ask for it in the run.
- **Deployment config in another repository is linked to the audit (#54).** When
  the repository's docs or CI say its manifests, Helm values or infrastructure as
  code live elsewhere, or `deploy_target` is set and none are tracked, the skill
  asks where. For another repository it asks for a local checkout and the paths
  in it that belong to this service, and names it, two characters at least, such
  as `infra`: evidence read there is `infra:<path>`, so it never collides with a
  path in the audited repository and never reads as a drive letter. The linked
  repository goes into `profile.json` (`name`, `path`, `include`), into `run.json`
  with its commit and dirty paths. `applicability.yaml` keeps only `name` and
  `include`, so the team can commit it without machine-specific paths. Later runs
  reuse the checkout path from a prior run's `profile.json`, or ask for it when
  missing. Previously saved checkout paths are removed from `applicability.yaml`.
  What the user confirms can't be had as a checkout, such as a cluster or a
  secrets manager, goes into `profile.json`'s `elsewhere`. Without this, resource limits,
  NetworkPolicies, replica sizing, volume encryption and the edge proxy, all kept
  in a deployment repository, failed as missing: 5 of the 9 misjudged critical
  gaps in one audit.

The skill writes `facts.json`, with `checklist_version` copied from
`version.json`, and updates `applicability.yaml`.

### 3. Scope

`$CL applicable --facts facts.json --fields id,section,priority,title,hash,nsolid_live_verifiable --out scope.json`
lists the items in scope, plus each excluded item with the question and answer
that excluded it.

`scope.json` decides which group files to expect and which ids need a verdict.

### 4. Judge, one section group at a time

For each group, `$CL applicable --facts facts.json --section <section> … --fields id,priority,title,rule,applies_if,checks --out items-<group>.json`
writes the group's items. A judge then reads that file, `profile.json` and
`inventory.json`, judges each item against its `rule` and `checks`, and writes
`verdicts/<group>.json` in one piece.

- **Every service means every service in the inventory (#54).** A check about
  every service, container or entrypoint walks the whole inventory: the failing
  services are named in the check's note, and each passing one has evidence. No
  judge counts a service the inventory doesn't list.

- **Groups run in parallel whenever the harness can run sub-agents,** one
  sub-agent per group. Only without them do the groups run one after another in
  the main session.
- **A run can resume.** Each verdict file is written whole, so an interrupted run
  picks up at the first group with no verdict file.
- **Judges don't open secrets.** A judge may confirm that `.env`, a key file or a
  credentials file is tracked (`git ls-files` shows it), but doesn't open it.
- **Judges read linked repositories too (#54).** For an item whose artifact lives
  in deployment config, a judge lists each linked repository's `include` paths with
  `git -C <path> ls-files -- ':(glob)<include>'` and reads them like the audited
  repository's own files, citing them as `<name>:<path>`. In an `include` path, `*`
  matches within one directory and `**` across directories, as the re-audit
  matches them. A plain pathspec's `*` also crosses `/`, so `clusters/*/api/**`
  would list `clusters/prod/other-service/api/` too, another service's config.
- **A user-confirmed location can need execution (#54).** Only a location the
  user confirmed in step 2, recorded under `elsewhere` or `linked`, can make an
  inaccessible artifact `needs-execution`, with a `live-request` action that
  reads the deployed state (`kubectl get networkpolicy -n <namespace>`, say).
  The summary names the place. A claim in the repository's docs alone leaves a
  missing artifact as a fail by absence, citing the doc and the search paths.
- **Facts are the only way out of scope.** A judge that settles an `unknown`
  question doesn't write a `not-applicable` verdict. It adds the answer to
  `facts_updates` in its file. The skill merges those answers into `facts.json`
  and runs step 3 again before scoring. The verdicts already written for the
  newly excluded items stay in their files: `score` ignores them and reports them.
  This costs one more call, and only when it happens.
- **Two groups can disagree.** When two groups settle the same question
  differently, the skill keeps it `unknown`, so its items stay in scope, and the
  report lists both answers with their evidence.
- **Every critical gap gets a second look (#54).** Once the groups are done and
  their facts merged, each critical `fail` judged in this run goes to a judge that
  didn't write it: a fresh sub-agent per group with such fails, or the main
  session without sub-agents. It tries to disprove the fail, looking for the
  artifact in every service of the inventory and every linked repository, and
  reading each failing check against its `pass_if`, not a stricter version of it.
  It overturns a fail only with evidence from this run, to `pass`, or to
  `needs-execution` when only running something would settle it. It rewrites the
  complete verdict to the verdict contract: summary, confidence, every check,
  evidence, and an action for `needs-execution`, keeping any live result.
  Before dispatch, the main session saves each group's selected ids in
  `second-look/<group>.json`. Each judge writes only its group's record, saving
  each decision and complete replacement before applying it to the verdict file.
  Resume applies saved replacements and checks the selected ids still without a
  decision; it preserves overturned ids even though they are no longer fails.
  Once every selected id has a decision and its replacement is applied, only the
  main session combines the report fields into `second-look.json`. Its existence
  alone doesn't mean all groups are done. Before applying a replacement, discard
  `score.json`, including on resume. If an `INVALID_RESULTS` retry changes a verdict, discard
  its old decision and the combined file, update that group's selection, and
  finish the affected second looks before scoring again.
  Carried verdicts had their look in their own run. Before this, a misjudged
  critical gap went straight into the report: on one commit, one model failed
  SSRF protection after reading one service, and another failed JWT validation
  because a verifier set no clock tolerance, which is stricter, not weaker.

The groups are fixed in `SKILL.md`, so two runs on the same content split the
same way. Sizes are the audit fields' JSON characters divided by 4:

| Group | Sections | Items | ~Tokens |
|---|---|---|---|
| `code` | architecture-codebase, api-design-contract-management | 40 | 11k |
| `security` | security-posture, authentication-authorization, secrets-management | 49 | 13k |
| `delivery` | dependency-supply-chain-security, testing-quality-assurance, deployment-release-engineering, container-cloud-native-infrastructure-hardening | 51 | 11k |
| `runtime` | performance-scalability, reliability-resilience-engineering, observability-monitoring-logging-alerting | 50 | 12k |
| `operations` | incident-response-disaster-recovery, vendor-support-escalation-matrix, documentation-runbooks | 32 | 7k |
| `governance` | compliance-governance, data-management-privacy, ai-agent-automation-bot-governance | 37 | 9k |

A section that `scope.json` lists but the table doesn't is judged as a group of
its own, so new content is never dropped.

### 5. Report fields

`$CL applicable --facts facts.json --fields id,description,regulatory_frameworks,compliance,observe --out report-items.json`
fetches what only the renderer needs: `description` explains a failure,
`regulatory_frameworks` lets the renderer mark tags as in scope, out of scope or
undetermined, and `observe` lists the mechanisms the "Alerts N|Solid can host"
section reads. Judges don't get these fields (`description` is 26% of the
content), and no agent reads this file, so it costs no context.

The report prints the first sentence of each `description`, `nodesource` pitch
and `observe` text: the full ones run to a median of 760 and 940 characters, and
printed whole they made a 244-item audit's report 222 KB. A period inside a code
span or after an abbreviation doesn't end the sentence. The full text stays in
`report-items.json` and `live-items.json`.

### 6. Live tier (#17)

`$CL applicable --facts facts.json --nsolid-verifiable --fields id,verify_hook,nodesource --out live-items.json`
runs even when N|Solid isn't connected, because the report's "What N|Solid would
additionally verify" section uses its `nodesource` pitches.

The skill decides whether the `nsolid` server is connected from its tools, not
from the session's list of failed servers: `mcp__nsolid__…` tools are available,
or `list_apps` answers. The plugin bundles its own server named `nsolid`, so a
failed entry by that name can sit beside another `nsolid` server that works, such
as a local Console's. A first run against a local Console skipped the live tier
for that reason.

When the `nsolid` server is connected and the tenant and app are known, the skill
runs the hooks under three rules:

- **Only the tools on the skill's list.** A model gets each tool's name,
  description and input schema, not its annotations, so the agent can't check
  `readOnlyHint` itself. `SKILL.md` lists the 30 read-only tools the hooks name:
  `agent_config`, `asset_usage`, `event_histogram`, `find_agents`,
  `find_package`, `fleet_snapshot`, `get_agent`, `get_alert`, `get_sbom`,
  `get_trace`, `heap_diff`, `list_alert_deliveries`, `list_alert_rules`,
  `list_alerts`, `list_apps`, `list_assets`, `list_audit_events`,
  `list_behaviors`, `list_ended_processes`, `list_events`, `list_runtimes`,
  `list_tenants`, `list_threads`, `list_vulnerabilities`, `profile_hotspots`,
  `query_metric`, `search_logs`, `search_spans`, `span_histogram` and
  `vulnerability_data`. A hook that needs any other tool gets
  `live.status: not-checked`, with a note saying what would check it. A test
  checks the list against a recorded server's `tools/list`: every listed tool has
  `readOnlyHint: true`. In the Console 7 server today, all 30 do, and the three
  the hooks name that don't are left out:
  - `take_heap_snapshot` (two hooks) pauses the application, can exhaust its
    memory and is marked destructive.
  - `test_alert_channel` (one hook) sends a notification to the team's real
    channel.
  - `take_cpu_profile` (two hooks) starts a new capture. Both hooks name it only to
    say it doesn't prove that one already happened.

  So an audit never pauses production or pages on-call, whatever the model makes
  of a tool's name.
- **One call per distinct tool and arguments, shared across items.** The skill
  collects every call the hooks need, with the tenant and app, and makes each
  distinct one once. `list_alert_rules` takes no per-item argument and covers 18
  hooks in one call. `query_metric` takes one metric, so its 8 hooks make one call
  per metric and window. Tools that take an id (`get_alert`, `heap_diff`,
  `profile_hotspots`) need the id from an earlier call in the same run, or the
  hook is `not-checked`.
- **A tool the session doesn't offer is `not-checked`, not failed.** The note
  names the permission it needs. `list_audit_events` (5 hooks) needs
  `nsolid:audit-log`, which an OAuth sign-in never grants: it offers read and
  operate tools at most.

Before assigning live verdicts, the skill calls `list_apps` for the tenant and
reads its truncation and cut notices. A missing app is unconfirmed, not proved
absent: use exact app-scoped `find_agents` or positive evidence from an allowed
app-scoped hook call as a confirmation probe, reusing its result. An empty
response alone does not confirm the app. A known app with an empty name cannot
be scoped safely by these MCP calls: skip its probes and hooks, record the
scope error in `correlation.json`, and hand the check off to the Console without
sending empty app filters or tenant-wide substitute queries. Without confirmation,
every hook is `not-checked` and `correlation.json` records the reason as `error`.
When the app's identity or tenant is unknown, the live tier does not run and
writes no correlation file.

The results go into each verdict's `live` block. A `confirmed` claim that rules
out other results, such as exactly one Node.js version over the last day, needs
complete coverage of that whole scope; otherwise it is `not-checked`.
`no-signal` comes only from a query
that ran against the confirmed tenant and app with complete coverage, the same
as `confirmed`, and returned nothing for what the hook looks for, with no
truncation, coverage or cut notice. Anything short of that, such as a window too
short for the signal, is `not-checked`, with the reason in `note`. The rule is
strict because `no-signal` scores the item as a fail over whatever the judge
decided, and on a critical item it is a critical gap.

**The correlation covers deployed findings.** `list_vulnerabilities` matches
advisories against the packages each app has installed, and no `nsolid` tool
reports advisories for a lockfile package that isn't deployed. So the skill saves
the app's findings, and a script checks them against the lockfile.

**A script does the check, not the agent.** The agent saves the call as
`vulnerabilities.json`: `{ "input", "response" }`, the arguments it sent, the
tenant among them, and the findings it got back, plus `partial` when the answer
carried a cut notice. For each finding it keeps only the fields the script
reads: `advisory`, `app`, `evidence`, `kind`, `packages`, `severity` and
`state`. That halves what the agent writes, about 31 KB for 61 findings in full.
A cut notice leaves the last finding broken, so the agent saves every complete
finding and leaves that one out. It saves the lockfiles git tracks, then runs
`checklist-correlate.cjs`, a dependency-free script synced into the skill like
the renderer:

```bash
git -c core.quotePath=false ls-files -- ':(top,glob)**/package-lock.json' ':(top,glob)**/npm-shrinkwrap.json' ':(top,glob)**/pnpm-lock.yaml' ':(top,glob)**/yarn.lock' ':(top,glob)**/bun.lock' ':(top,glob)**/bun.lockb' > "<run-dir>/tracked-lockfiles.txt"
node --permission --allow-fs-read="<skill-dir>/checklist-correlate.cjs" --allow-fs-read="<repo>/<cdup>" --allow-fs-write="<run-dir>" "<skill-dir>/checklist-correlate.cjs" --vulnerabilities "<run-dir>/vulnerabilities.json" --repo "<repo>" --tracked "<run-dir>/tracked-lockfiles.txt" --out "<run-dir>/correlation.json"
```

- **It runs under Node's permission model,** like the CLI. It can read the
  repository and write only the run folder, and it can't start a process.
- **The read grant is written the way the script's paths are.** `<cdup>` is what
  `git rev-parse --show-cdup` prints in `<repo>`: empty at the top, `../../` for
  a package two levels down. Node compares a grant with each path as written: it
  is case-sensitive and doesn't follow links. So git's resolved top level
  (`--show-toplevel`) denies every read when the agent has `<repo>` through a
  symlink or junction, or with a lowercase drive letter, as VS Code often passes
  it. `<repo>/<cdup>` shares the agent's spelling of `<repo>`.
- **It reads the nearest lockfile git tracks** from the audited directory up to
  the git root, so a package of a monorepo is checked against the workspace's
  lockfile. It reads `package-lock.json` and `npm-shrinkwrap.json` (versions 1
  to 3), `pnpm-lock.yaml` (versions 5 to 9) and `yarn.lock` (version 1 and
  Berry). It walks up `<repo>` as written and stops at the first directory
  holding `.git`, the same one `<repo>/<cdup>` names, so another repository's
  lockfile is never read. A stray untracked `package-lock.json`, left in a
  package by an `npm install` in a pnpm workspace, must not beat the tracked
  `pnpm-lock.yaml` at the root. The script can't run git, so the agent first
  saves what `git ls-files` prints in `<repo>` for the lockfile names as
  `tracked-lockfiles.txt`, and passes it as `--tracked`. The search skips any
  lockfile that file doesn't list, and names it in `untracked_lockfiles`. When
  none is tracked, it reads none. When one directory holds two tracked
  lockfiles, `packageManager` in its `package.json` picks one, or else a fixed
  order. Linked repositories hold deployment config, not this app's
  dependencies, so it doesn't read them.
- **A tracked lockfile it can't parse is an error.** The script exits 1 with an
  error naming the file, instead of correlating against partial data. A
  lockfile with git conflict markers counts as one: each side of a conflict
  parses on its own, so it would read as half of each.
- **It reads npm workspace links by their key.** A `node_modules/<name>` entry
  with `link: true` points at the workspace folder, whose entry holds the
  version. The folder can have another name, and its entry needn't repeat the
  package's, so the name comes from the link.
- **It checks each installed copy a finding names.** A finding such as
  `minimatch@3.1.2 … via standard@17.1.2` and `minimatch@9.0.5 … via
  @fastify/static@7.0.4` becomes one row per copy.
- **It skips what the app doesn't run.** A resolved finding, or one for another
  app, goes under `skipped`, and so does one naming no installed package. The
  report counts them, so nothing drops out unseen.
- **It marks a listing that fills its limit as partial** itself, and keeps the
  agent's reason for a cut notice.
- **It keeps each finding's `evidence`:** `installed`, `loaded` or `running`.
  A package N|Solid saw only installed still gets its rows, and the report shows
  `evidence` as a column, so a reader can rank them without a separate group.

Each row gets a `match`:

- `same-version`: the lockfile pins the deployed version, so the fix belongs in
  this repository;
- `other-version`: the lockfile pins another version, so the deployed build and the
  repository have drifted;
- `not-in-lockfile`: the deployed package doesn't come from this lockfile;
- `no-lockfile`: no tracked lockfile was found, or the one found lists no
  package or is in a format the script doesn't read yet (`bun.lockb`), so the
  package wasn't checked. `lockfile_error` says why;
- `runtime`: a Node.js advisory (`NODE-CORE-…`, or the line's end of life), about
  the runtime the processes run, which no lockfile pins.

The report says that lockfile packages the app doesn't load weren't checked, and
points to `ns-audit-dependencies` for them. No dependency list leaves the machine.

When `list_vulnerabilities` fails, the skill still writes `correlation.json`, with
`error` in place of `findings` and `failed_step: list_vulnerabilities`. The
renderer takes the file as proof that N|Solid was connected, so without it the
report would say N|Solid wasn't connected, next to live results from the same
run; with an empty `findings`, it would say none were returned. With `error`, it
says the listing failed and why.

When the script fails twice, once more after the agent fixes what its error
names, the agent writes `correlation.json` the same way, with the script's error
and `failed_step: checklist-correlate`, and the audit goes on. By then every item
is judged, so stopping would throw that work away over one section. The report
says N|Solid listed the findings but the correlation script couldn't check them,
and why, a sentence distinct from a failed listing's. A file without
`failed_step` reads as a failed listing, as before.

When the server isn't connected, the step ends after the CLI call, and the
summary says the live tier didn't run.

### 7. Score

`$CL score --facts facts.json --results verdicts/ --out score.json` validates
first, then scores.

On `INVALID_RESULTS` (exit 1), stderr names each verdict and field. The skill
judges only those items again and resubmits, at most twice. After that it stops
without a report.

### 8. Render and save

`node "<skill-dir>/render-checklist-report.cjs" <run-dir>` writes the report into
the run directory and saves it atomically. It also completes `run.json`: `items` from `scope.json` and
the verdicts, the report's path, and `status: "complete"`. Then it prints the
chat summary on stdout. The skill returns that stdout verbatim, the same contract
as `ns-audit-dependencies`' "Present the report".

## Call budget

| Step | Command | Calls |
|---|---|---|
| 0 | `version` | 1, plus 1 on stdout when an unfinished run exists |
| 2 | `applicability-questions` | 1 |
| 3 | `applicable` (scope) | 1, plus 1 if judges updated facts |
| 4 | `applicable --section` | 6, one per group |
| 5 | `applicable` (report fields) | 1 |
| 6 | `applicable --nsolid-verifiable` | 1 |
| 7 | `score` | 1, plus up to 2 resubmits |
| Re-audit only | `changed` | 1 |

That makes 12 calls for a first audit, against about 260 for one call per item.
Each call starts one Node.js process on a single local file. With sub-agents, the
six group calls overlap. The second look (#54) adds no call: it runs one more
sub-agent per group with a critical fail, and rewrites verdict files that `score`
reads as usual.

## Contracts

What the plugin asks of sourcerer's module: the commands, then the files.

### Commands

| Command | Arguments | `--out` file |
|---|---|---|
| `version` | none | `{ checklist_version, schema_version, scoring_model, package_version }` |
| `applicability-questions` | none | `{ checklist_version, questions: [{ id, kind, text, items, ask }] }` |
| `applicable` | `--facts <file>`, `--fields <list>`, `--section <id>` (repeatable), `--nsolid-verifiable` | `{ checklist_version, items: [...], excluded: [...] }`; see `scope.json` below |
| `score` | `--facts <file>`, `--results <dir or file>` (repeatable) | the score output below |
| `changed` | `--hashes <run.json>` | `{ added, removed, changed, renamed: { old: new } }` |
| `get` | one or more item ids; an old id resolves through the renames | `{ checklist_version, items: [...], renamed: { old: new } }`, each item with every field |
| `symptom` | a symptom id (only that symptom), or text to find in ids, titles and aliases; or none | `{ checklist_version, query, symptoms: [{ id, title, aliases, how_to_know, likely_causes, next_steps, nodesource, checklist_items: [{ id, title, priority }] }] }`; with no query, `{ checklist_version, symptoms: [{ id, title }] }` |

- **`--out <file>`** writes to a temp file next to it, then renames it into
  place. Files are `0o600`, and missing directories are created `0o700`. A failed
  command leaves the path as it was. Without `--out`, output goes to stdout, for
  people.
- **Exit codes.** 0: success. 1: the input was rejected (`INVALID_RESULTS`,
  `INVALID_FACTS`, `VERSION_MISMATCH`). 2: a usage error (`UNKNOWN_FILTER_VALUE`,
  an unknown command or flag, a missing file, an unknown item id for `get`). A
  `symptom` query that matches nothing is not an error: it exits 0 with an empty
  `symptoms` list.
- **Errors** go to stderr as one JSON object, whatever `--out` says:

  ```json
  {
    "error": {
      "code": "INVALID_RESULTS",
      "message": "2 verdicts failed validation",
      "errors": [
        { "id": "security-posture.http-header-hardening", "field": "evidence[1].path", "message": "absolute path" },
        { "id": "secrets-management.no-hardcoded-secrets", "field": "summary", "message": "contains a private-key header" }
      ]
    }
  }
  ```

  `errors` is present for `INVALID_RESULTS` and `INVALID_FACTS`. Each entry has
  the item `id` (when there is one), the `field` as a path into the verdict, and a
  `message`.
- **`VERSION_MISMATCH`** fires when `facts.json`'s `checklist_version` isn't the
  module's own. The skill copies that value from `version.json`; no judge types
  it, and verdict files don't carry it. Within one run it can only fire when the
  vendored copy changed between steps, as when the plugin is updated mid-run, and
  then the skill starts a new run.

### Facts file: input to `applicable` and `score`

```json
{
  "checklist_version": "1.0.0",
  "answers": {
    "applies_if:api-design-contract-management.graphql-query-depth-and-introspection-controlled": {
      "answer": "no",
      "source": "dependency",
      "evidence": "no GraphQL server or client in any workspace package.json"
    },
    "applies_if:security-posture.multi-tenant-data-isolation-verified": {
      "answer": "unknown",
      "source": "user",
      "evidence": "asked; no answer in a non-interactive run"
    }
  }
}
```

- **The question ids are opaque.** The skill copies whatever
  `applicability-questions` returns. One `answers` map keyed by question id stays
  the same file whether conditions become a vocabulary or stay per item.
- **Each question is one item's `applies_if`,** with id `applies_if:<item id>` (98
  today). Patterns don't gate scope (confirmed in sourcerer#4): 22 of the 23
  pattern-tagged items also have an `applies_if` that reaches wider than the
  pattern, such as any API contract rather than GraphQL alone. The conditions of
  the items tagged multi-tenancy or bff are marked `ask`.
- **Kept answers survive a content update.** `applicability.yaml` keeps answers
  across checklist versions, so the module resolves `applies_if:<old id>` through
  `id-renames.yaml` and ignores answers to questions that no longer exist, listing
  both in `applicable`'s `ignored_answers` instead of failing the facts file.
- **`answer`** is `yes`, `no` or `unknown`. `unknown` and a missing answer both
  keep the gated items in scope.
- **`source`** is `file`, `dependency`, `source`, `iac`, `user` or `previous-run`.
  It feeds the report's scope line, so a reader can tell a config file from a guess.

### Scope file: output of `applicable`

`scope.json`, with the scope fields:

```json
{
  "checklist_version": "1.0.0",
  "items": [
    {
      "id": "security-posture.http-header-hardening",
      "section": "security-posture",
      "priority": "critical",
      "title": "HTTP header hardening.",
      "hash": "sha256:9f2c…",
      "nsolid_live_verifiable": false
    }
  ],
  "excluded": [
    {
      "id": "api-design-contract-management.graphql-query-depth-and-introspection-controlled",
      "question": "applies_if:api-design-contract-management.graphql-query-depth-and-introspection-controlled",
      "answer": "no"
    }
  ]
}
```

`items-<group>.json` has the same shape, with each group's audit fields:

```json
{
  "checklist_version": "1.0.0",
  "items": [
    {
      "id": "security-posture.http-header-hardening",
      "priority": "critical",
      "title": "HTTP header hardening.",
      "rule": "Every HTTP response carries the hardening headers …",
      "applies_if": "the service serves HTTP responses",
      "checks": ["A header middleware is registered on the server", "…"]
    }
  ],
  "excluded": []
}
```

`live-items.json` has `id`, `verify_hook` and `nodesource` for each live-verifiable
item in scope, and `report-items.json` has `id`, `description`,
`regulatory_frameworks`, `compliance` and `observe` for every item in scope.

### Verdict file: input to `score`

One file per group, all in `verdicts/`:

```json
{
  "group": "code",
  "facts_updates": {},
  "verdicts": [
    {
      "id": "security-posture.http-header-hardening",
      "outcome": "fail",
      "confidence": "computable",
      "summary": "helmet is a dependency but the Fastify app never registers it",
      "evidence": [
        { "path": "package.json", "note": "helmet in dependencies" },
        { "path": "src/server.ts", "lines": "12-40", "note": "registers cors and rate-limit, not helmet" }
      ],
      "checks": [{ "result": "fail" }, { "result": "pass" }]
    },
    {
      "id": "incident-response-disaster-recovery.incident-response-runbook-exists-per-common-failure-mode",
      "outcome": "fail",
      "confidence": "computable",
      "summary": "no runbook for any alert or service failure",
      "evidence": [],
      "searched": ["docs/**", "runbooks/**", "*.md", ".github/"],
      "checks": [{ "result": "fail" }]
    },
    {
      "id": "architecture-codebase.dependency-lockfile-committed",
      "outcome": "needs-execution",
      "summary": "pnpm-lock.yaml is committed and CI installs with --frozen-lockfile; the drift drill wasn't run",
      "evidence": [
        { "path": "pnpm-lock.yaml", "note": "the only lockfile; not gitignored" },
        { "path": ".github/workflows/ci.yml", "lines": "31", "note": "pnpm install --frozen-lockfile" }
      ],
      "checks": [{ "result": "pass" }, { "result": "pass" }, { "result": "needs-execution" }],
      "action": { "kind": "ci", "command": "bump a range in package.json, keep the lockfile, run the CI install step" }
    }
  ]
}
```

(The examples are illustrative: the number of `checks` follows each item.)

| Field | Required | Values |
|---|---|---|
| `id` | always | an id in `scope.json` |
| `outcome` | always | `pass`, `fail`, `needs-execution`, `self-attested` |
| `confidence` | `pass`, `fail` | `computable`, `proxy`, `judgment` |
| `summary` | always | one line, at most 200 characters; a partly met item's `fail` says which part is met |
| `evidence` | `pass` (at least one), `fail` (at least one, unless `searched`) | `[{ path, lines?, note }]`. `path` is relative to the repository and comes from `git ls-files`; from a linked repository it is `<name>:<path>`. `note` is at most 200 characters |
| `searched` | `fail` with empty `evidence` | the paths and globs where the missing artifact was looked for. A fail by absence, such as a missing runbook, SLO or CI step, has no file to cite |
| `checks` | `pass`, `fail`, `needs-execution` | one entry per item check, in order: `{ result: pass \| fail \| needs-execution \| not-applicable, note? }` |
| `action` | `needs-execution` | `{ kind: scanner \| tests \| compiler \| live-request \| drill \| ci, command }`. The report groups by `kind` |
| `question` | `self-attested` | what the report asks the team |
| `equivalent` | when a tool equivalent was accepted | `{ named, used, misses }`, each at most 200 characters, for example ESLint's `no-sync` met by a Biome rule |
| `live` | set in step 6 | `{ status: confirmed \| no-signal \| not-connected \| not-checked, tools, observed_at, note }` |
| `carried_from` | re-audit only | the run the verdict was copied from |

The Oct 1 audit had 189 fails, and 39 of them were operational artifacts that
don't exist before a deployment. `searched` lets those fail without inventing a
path, and a pass still has to cite one.

The skill never sends `not-applicable`: scope comes only from facts. It never
sends `unchecked-no-automation` either, since the agent judges every item. Both
outcomes stay in sourcerer's vocabulary for other consumers.

**`score` validates what a validator can.** These rules don't rest on the model
alone:

- **Outcome and checks agree.** A `fail` has at least one failing check. A
  `needs-execution` has no failing check and at least one that needs execution. A
  `pass` has at least one `pass` check and no others but `not-applicable`, so a
  judge can't pass an in-scope item by marking every check not-applicable. These
  are the rules of
  `AUDIT-SKILL-SPEC.md` ("partial is fail"; `needs-execution` never turns into a
  pass).
- **Evidence paths stay inside the repository, the same way on every OS.**
  `git ls-files` prints `/`-separated paths on Windows too, so `path` and
  `searched` entries are rejected when they hold a `\`, a drive letter (`C:`), a
  leading `/` or a `..` segment. Otherwise a check that splits on `/` would pass
  `..\..\x`, and on Windows the renderer's join would leave the repository. A bad
  path then goes through the resubmit loop instead of losing the run at render
  time.
- **Text carries no secrets.** `summary`, `note`, `question`, `action.command`
  and `equivalent`'s fields are rejected when they hold a private-key header or a common token format (cloud
  access keys, GitHub, npm and Slack tokens, JWTs). A verdict about a secret names
  where it is, never its value. An error that quotes a rejected value names a
  secret-shaped one by kind and cuts any other to 60 characters. That includes an
  unknown verdict id or facts key, in the message and in the error's `id`.
- **Every note is short.** `summary` and every `note` (evidence, checks, `live`)
  are at most 200 characters, so no code rides along in them.
- **Excluded ids are ignored, not rejected.** A verdict for an id the facts
  exclude is left out of the score and listed in `ignored`, and only its id is
  checked, so a re-scope doesn't mean editing verdict files. The renderer checks
  it the same way.

### Score output: what the renderer reads

```json
{
  "checklist_version": "1.0.0",
  "scoring_model": "1",
  "status": "critical-gaps-present",
  "scores": [
    {
      "name": "live",
      "label": "Live",
      "percent": null,
      "passed": 0,
      "scored": 0,
      "cap": null,
      "notes": ["not scored this run: no live results"]
    },
    {
      "name": "static",
      "label": "Static",
      "percent": 38,
      "passed": 61,
      "scored": 160,
      "cap": 49,
      "notes": ["14 need execution, 3 of them critical"]
    },
    {
      "name": "self-attested",
      "label": "Self-attested",
      "percent": null,
      "passed": 0,
      "scored": 0,
      "cap": null,
      "notes": ["38 need the team's confirmation"]
    }
  ],
  "critical_gaps": [{ "id": "security-posture.http-header-hardening", "outcome": "fail" }],
  "critical_needs_execution": [{ "id": "architecture-codebase.dependency-lockfile-committed" }],
  "counts": { "pass": 61, "fail": 99, "needs-execution": 14, "self-attested": 38, "not-applicable": 47 },
  "ignored": [{ "id": "api-design-contract-management.graphql-query-depth-and-introspection-controlled", "reason": "excluded by applies_if:api-design-contract-management.graphql-query-depth-and-introspection-controlled = no" }]
}
```

(The numbers are illustrative, and consistent with the chat example below.)

`cap` is the percentage the score was capped at, or `null` when no cap applied.
The cap is sourcerer's, so the renderer prints the number it is given. It prints
every entry of `scores` the same way:
`Static: 38% (61/160 scored; capped at 49%) · 14 need execution, 3 of them critical`.
It knows no score names. sourcerer ships scoring model 1, the three evidence-tier
sub-scores (confirmed in sourcerer#5): an item resolves to `live` when its live
result is `confirmed` or `no-signal`, to `static` when it passed or failed, and to
`self-attested` when that is its outcome, which is counted, not scored. A
`needs-execution` item is in no tier: it's counted in `static`'s note, and the
critical ones are listed in `critical_needs_execution`. A `needs-execution` or
`self-attested` item with a `confirmed` or `no-signal` live result is in the
`live` tier, and the report lists it there only, not also under "Needs
execution" or "Self-attested". A percentage rounds down,
so 100% means every scored item passed. If the screening and observability pair
replaces it, the renderer is unchanged. `status` is `critical-gaps-present`,
`passing-gaps-remain`, `fully-verified`, or `not-scored` when no tier scored
anything.

### Correlation file: what the renderer reads

`correlation.json`, written by `checklist-correlate.cjs` in the live tier:

```json
{
  "tenant": "acme-prod",
  "app": "checkout-api",
  "observed_at": "2026-10-23T15:02:11Z",
  "lockfile": "pnpm-lock.yaml",
  "findings": [
    {
      "advisory": "GHSA-…",
      "severity": "high",
      "evidence": "running",
      "package": "undici",
      "deployed_version": "6.21.0",
      "lockfile_versions": ["6.21.0"],
      "match": "same-version"
    },
    {
      "advisory": "GHSA-…",
      "severity": "moderate",
      "evidence": "loaded",
      "package": "cookie",
      "deployed_version": "0.6.0",
      "lockfile_versions": ["0.7.2"],
      "match": "other-version"
    },
    {
      "advisory": "NODE-CORE-…",
      "severity": "high",
      "evidence": "loaded",
      "package": "node",
      "deployed_version": "24.19.0",
      "lockfile_versions": [],
      "match": "runtime"
    }
  ],
  "skipped": [{ "advisory": "GHSA-…", "reason": "resolved" }]
}
```

`match` is `same-version`, `other-version`, `not-in-lockfile`, `no-lockfile` or
`runtime`. Each row is one installed copy a finding names, so one finding can
give two rows. `evidence` is the finding's own: `installed`, `loaded` or
`running`, or `unknown` when the finding had none; the report shows it as a
column. `lockfile` is the lockfile's path, relative to the audited
directory and with `/`, or `null` when there is none. `lockfile_error`, when
present, says why the lockfile found wasn't read. It reads after the file's name,
as in "isn't a lockfile format the correlation reads yet".
`untracked_lockfiles`, when present, lists the lockfiles the search skipped
because git doesn't track them, in the same form. `skipped` lists the
findings the app doesn't run, by `reason`: `resolved`, `other-app` (with the
`app`) or `no-package`. The file covers deployed findings only, and the report
says so. The renderer groups the rows by `match`, says why no package was
checked when there is no lockfile, names the untracked lockfiles it skipped,
and counts the skipped findings by reason.

When `list_vulnerabilities` fails, or the app can't be confirmed, the agent
writes the file itself, with `error` in place of `findings`. When the correlation
script fails twice, it writes `error` too, with `"failed_step":
"checklist-correlate"`; a failed listing has `"failed_step":
"list_vulnerabilities"`. The renderer gives each its own sentence, and reads a
file without `failed_step` as a failed listing.

`list_vulnerabilities` returns a bare list with no truncation or coverage field.
For an app-scoped listing that fills its explicit limit or carries a cut notice,
retain all observed findings and add optional `partial`
with a short reason. The renderer displays the reason as literal code and never calls an empty
partial listing clean. A present marker other than `false` remains partial even
if its reason is blank or malformed; use `reason not recorded` in that case.

### Run directory

```
.nsolid/
  checklist/
    applicability.yaml          kept across runs: each answer, its source, when, and against which version; the tenant and app
    runs/
      .gitignore                `*`: run files aren't committed by default
      <stamp>/
        run.json                status, versions, tenant and app, audited commit, dirty flag and dirty paths, each item's hash and outcome, the report's path
        version.json
        profile.json
        inventory.json          the services the repository builds and runs, and what looks like one but isn't
        second-look/<group>.json  selected critical fails and saved decisions, with complete replacement verdicts
        second-look.json        combined report fields, written by the main session after all groups finish
        questions.json
        facts.json
        scope.json
        items-<group>.json      the exact item text each group was judged against
        verdicts/<group>.json
        verdicts/carried.json   re-audit only: the verdicts copied from the previous run
        reaudit.json            re-audit only: what to judge again and why, what was carried, what to query live again
        changed.json            re-audit only: the module's changed output against the previous run
        report-items.json
        live-items.json
        vulnerabilities.json    the saved list_vulnerabilities call, which the correlation reads
        tracked-lockfiles.txt   the lockfiles git tracks, from git ls-files, which the correlation reads
        correlation.json        only when the live tier ran
        score.json
        checklist-audit-<stamp>.md  the report
```

- **`<stamp>`** is `reportTimestamp` from `skill-assets/report-output.cjs`.
- **The report goes in the run directory,** not in `.nsolid/reports/` with
  `ns-fleet-health`'s and `ns-cpu-spike-analysis`'s reports. It lists every failing
  control and where the secrets are, and nothing ignores `.nsolid/reports/`, so
  `git add -A` would commit it. In the run directory, `runs/.gitignore` already
  covers it. The chat summary prints its absolute path.
- **Writes are private on macOS and Linux.** The CLI's `--out` and the renderer
  write `0o600` files, and the run directory is `0o700` from the first `--out`.
  The files the agent writes itself (`profile.json`, `facts.json`, the verdicts)
  get the default mode inside that `0o700` directory. On Windows, Node's `mode`
  only sets the read-only flag, and the files take the folder's ACL;
  `audit-dependencies-output.test.ts:134` already skips the mode check on win32.
  The report is written to a temp file, then linked into place.
- **Only `applicability.yaml` is worth committing.** The run directory lists every
  failing security control and where the secrets are. The report says that
  `applicability.yaml` can be committed so the team's answers carry over, and that
  runs, the report included, are ignored by `runs/.gitignore`.

`run.json` keeps what a later run needs:

- `status`: `in-progress` until the renderer sets `complete`.
- `checklist_version`, `schema_version`, `scoring_model`, and the plugin version.
- The N|Solid tenant and app, when known.
- `git rev-parse HEAD`, `dirty_paths`, and `dirty`, whether `dirty_paths` has
  any path.
- `inventory_from`, the run whose `inventory.json` step 1 copied, when it
  copied one.
- `linked`, when the audit reads other repositories: each one's `name`, the
  `path` of its checkout, the `include` paths read in it, and its `commit`,
  `dirty_paths` and `dirty`, captured in that checkout as above. The report names
  each one at its commit, without the local path.
- `items`: each in-scope id with its `hash` and its outcome. The renderer writes
  them from `scope.json` and the verdicts; the agent doesn't copy them.

Together with each verdict's evidence paths, that's enough for #18 to find what
to judge again:

- the ids `changed` reports;
- the items whose evidence files appear in `git diff --relative --name-status <commit>`,
  run from the directory that holds `.nsolid`, so its paths match evidence paths
  in a monorepo package too;
- the fails by absence where a file the diff adds matches one of their `searched`
  entries. They have no evidence path, so without this rule a team that adds the
  missing runbook would keep the fail until the item's hash changes. Untracked
  files count as added, so a runbook written since the last run counts before it's
  committed. A `searched` entry without wildcards (`README.md`) also counts when
  that file changed, since it may have gained what was missing; a glob counts
  only an added file, or every change under `src/**` would send its fails back;
- the items whose questions got a different answer;
- the previous run's `dirty_paths`, each counted as changed, and as added when
  the file exists now. Those files were judged with changes the commit doesn't
  hold, so a fix judged uncommitted and reverted since, or a runbook deleted then
  and restored since, would otherwise leave no trace in the diff. A previous
  run that was dirty, or doesn't say, without `dirty_paths` needs a full audit.
- changes inside git submodules. The superproject's diff reports a submodule
  as one path, so the re-audit also diffs inside each submodule whose pointer
  moved or whose checkout changed, from the commit the audited tree pointed it
  at, and prefixes those paths with the submodule's path. When that commit isn't
  in the submodule's checkout, the submodule isn't checked out, it was added or
  removed, or it was among the previous run's `dirty_paths`, every path under it
  counts as changed, and the files checked out there now count as added, in the
  submodules nested in it too, except those deleted there now.
- changes in each linked repository (#54), diffed in its checkout now from the
  commit the previous run recorded for it, with `<name>:` before every path, and
  its recorded `dirty_paths` counted as above. When that commit isn't in the
  checkout, every path in it counts as changed, and the files there now count as
  added.

A previous run whose `schema_version` differs from `version.json`'s, or that
doesn't record one, needs a full audit too: its carried verdicts would fail
`score` with a list of errors, and the re-audit says why up front instead. So
does a run that links different repositories than the previous one, or reads
other paths in them: what the judges could see changed. So does a run whose
`inventory.json` adds or removes a service, or whose previous run has none: the
"every service" verdicts counted the earlier set, and no diff points at them.

Services are compared by `path`, `entrypoints`, `kind`, `image` and `deploy`,
counting each match once. A path alone can't tell two sets apart: a worker added
beside the API at `.`, or a new entrypoint in the API, leaves the paths as they
were while the checks would now walk code they never read. A service mapped to
another Dockerfile or manifest is the same: when both files are tracked and
neither changed, the diff points at nothing, and a pass that cites
`deploy/old.yaml` would carry for a service now deployed by `deploy/new.yaml`.
Another `kind` puts the service under other checks. The `name` and `language`
are left out: each run picks the name, so a rename alone doesn't force a full
audit, and the language follows from the entrypoints. A run without its own `inventory.json`,
resumed from before inventories or stopped during step 1, carries nothing: the
re-audit stops and says to write it, then run the re-audit again.

The `elsewhere` locations saved in each run's `profile.json` are compared as a
set of `what` and `where` pairs. Adding, removing or changing one requires a full
audit before any verdict is carried: a user-confirmed location can turn an
earlier absence fail into `needs-execution`, or the reverse when removed. An
older run with no profile or no `elsewhere` has no locations; malformed entries
also require a full audit. Reordering the same locations changes nothing.

`checklist-reaudit.cjs` makes that selection into `reaudit.json` and copies every
other verdict into `verdicts/carried.json` with `carried_from` and its original
group. A live result is never carried: those items are queried again.

`reaudit.json` holds:

- `previous`, the earlier run's directory name, and `commit`, its audited commit;
- `rejudge`: each selected item as `{ id, reasons }`, with one or more of these
  reasons, in this order:
  - `checklist-changed`: `changed` reports the id;
  - `evidence-changed`: one of its evidence paths is in the diff, in the
    previous run's `dirty_paths`, or under a submodule that counts as changed
    throughout;
  - `absence-resolved`: a fail by absence whose `searched` entry matches a file
    the diff adds, or a changed file equal to a wildcard-free entry;
  - `answer-changed`: one of its questions got a different answer;
  - `no-previous-verdict`: the earlier run has no verdict for it;
- `carry`: the ids copied into `carried.json`;
- `relive`: the carried ids that had a live result, to query again;
- `warnings`, when there are any.

Before judging, the skill tells the user it's a re-audit: the run it builds on
and that run's commit, how many items it judges again and how many it carries,
and that a fresh audit judges every item again. When nothing is selected, it
says no item needs judging again, not that nothing changed: a file can change
without touching any item's evidence. A second audit of an unchanged commit
once carried all 244 verdicts, judged none, and said nothing about it (#54).

A user can ask for a fresh audit instead, in words like "from scratch". The
skill then runs neither `changed` nor `checklist-reaudit.cjs`, judges every
item, and leaves the earlier runs as they are. Before, the only way was moving
the previous run out of `runs/`.

### What the chat relays

The renderer's stdout, verbatim:

```
## Production readiness: critical gaps present

Live: not scored this run (no live results)
Static: 38% (61/160 scored; capped at 49%) · 14 need execution, 3 of them critical
Self-attested: not scored this run (38 need the team's confirmation)
Scope: 212 of 259 items apply. Excluded on a strong signal: 47 conditions, listed under Not applicable in the report.
Kept in scope, unconfirmed: the service is multi-tenant.
Not yet deployed: operational items (alerting, on-call, runbooks, backups) count as gaps until it is.

### Critical gaps (31)
- security-posture.http-header-hardening: helmet is a dependency but the Fastify app never registers it
- …

Full report: /abs/path/.nsolid/checklist/runs/2026-10-23T15-00-00-000Z/checklist-audit-2026-10-23T15-00-00-000Z.md
```

The outcome counts show what the judges submitted, and a live result scores over
the static one. So when they differ, a `Live overrules static` line says how many
items failed the source check but were confirmed live, or passed it while
N|Solid saw no signal. The saved report also opens with an `Audited:` line: the
commit, and whether it had uncommitted changes, each linked repository at the
commit read, the checklist version, the scoring model, and the N|Solid tenant
and app. Then it lists the services audited, from `inventory.json`, and what
wasn't counted as a service, with the reason. The summary, in the chat too, ends
with a `Second look:` line saying how many critical fails were checked again and
how many held, and the saved report lists each overturned one under Second look,
after the critical gaps, with its reason.

Every other section stays in the saved report. Those are Verified — Source, Needs
Execution, Verified — Live, Live signal missing, Not checked live, Self-attested,
Deployed vulnerabilities and the lockfile, What N|Solid would additionally verify,
Not applicable, and Carried forward on a re-audit. The order follows
`AUDIT-SKILL-SPEC.md`'s render contract. In v1, its "Detected, connection
unavailable" and "your own observability stack" sections become a single N|Solid
"not connected" state.

## Requests to sourcerer's module

Proposed for nodesource/sourcerer#1, and built in nodesource/sourcerer#4 and #5.
Each one exists so the flow above can stay within its call budget, or so that a
rule is enforced by code instead of a prompt.

1. **A `version` command** that prints `checklist_version`, `schema_version`,
   `scoring_model` and `package_version`.
2. **An `applicability-questions` command** that returns
   `{ id, kind, text, items, ask }` for each question. The ids stay stable within a
   major version.
3. **`applicable` accepts `list`'s filters.** That means `--section` (several
   values) and `--nsolid-verifiable`, so step 4 is one call per group and step 6
   one call overall, with the same facts.
4. **Each item has a `hash` field.** It is a digest of the fields that can change a
   verdict: `rule`, `checks`, `applies_if` or condition ids, `priority`, and
   `verify_hook`. A prose-only edit (`description`) keeps the hash, which matches
   the compatibility contract's "prose is a patch".
5. **`score` takes `--facts` and a directory or several `--results` files.** It
   needs facts to know which ids must have a verdict, and several files so the
   skill doesn't merge groups by hand.
6. **`score` validates the verdict contract above.** That covers ids, a single
   verdict per in-scope id, required fields by outcome, `searched` for a fail with
   no evidence, the number of checks, the agreement between outcome and checks,
   the length limits, evidence paths (no `\`, drive letter, leading `/` or `..`),
   and secret-shaped text. Each error comes
   with the id and field. Verdicts for excluded ids go to `ignored`. Unknown
   fields pass through untouched.
7. **`score`'s output has the shape above.** That means a `scores` list the
   renderer prints without knowing the names, each with its `cap`, plus `status`,
   `critical_gaps`, `critical_needs_execution`, `counts` and `ignored`.
8. **Every command takes `--out`,** and follows the exit codes and the error
   envelope above.
9. **`changed --hashes <run.json>`** returns the ids added, removed and changed,
   and the renamed ones as `{ old: new }`, resolved through `id-renames.yaml`.
10. **The package ships a single-file, dependency-free ESM build** with the
    checklist content in it, which the plugin vendors as `checklist.mjs`, and its
    decision pack (`pack.json`), which `ns-decision-records` vendors (#19). The
    build runs on Node.js 22.13 under `--permission` with only the grants in "The
    flow": it reads no file but its own and the ones it's given, and starts no
    child process.
11. **The verdict JSON Schema ships in the package.** The plugin's contract tests
    run against it, and judges can be shown it.

## Open decisions, and where each one lands

| Decision (sourcerer#2 and the plan) | v1 assumes | Where it lands | If it closes the other way |
|---|---|---|---|
| Score shape | Settled for v1: scoring model 1, the three evidence-tier sub-scores (sourcerer#5) | Verdicts carry `outcome`, `confidence` and `live`; `score` derives the tiers. The renderer prints whatever `scores` holds | Screening and observability: `score` derives them from the same fields. No skill change |
| Conditions | A vocabulary with ids before 1.0.0 | The facts file is keyed by opaque question ids | Conditions stay per item: same file, about 98 questions instead of fewer |
| Outcome values | The skill sends four, and facts decide `not-applicable` | The verdict table above | A rename changes the table in `SKILL.md` and the renderer's section map |
| Pre-production gaps | One Executive Summary line, no schema change | `profile.json` `lifecycle` goes to the renderer | A lifecycle facet becomes one more question in step 2 |
| Regulatory scope | Tags presented only, read from the team's Scope record | Step 2 reads the ADR into `profile.json`, and the renderer marks tags as in scope, out of scope or undetermined from `report-items.json` | Gating: those rows become answers in `facts.json` |
| Client-only audits | Server-side services only | Step 1 stops on a client-only repository | Not in v1 |
| Compatibility contract | The module's JSON output is the contract | `packages/core` pins the exact version, the skill vendors it, and contract tests run the pinned package against fixtures | — |
| Package name, license | Open | Only `packages/core`'s dependency and the vendor sync's source | — |
| Owner | Open | — | — |

## Error paths

| Case | What the skill does |
|---|---|
| Not a git repository, or no commit yet (`git rev-parse HEAD` fails) | Stops before step 1, and says the audit needs a git repository with at least one commit: evidence paths come from `git ls-files`, and the run records the commit |
| `node --version` fails, or prints a version below 22.13 | Stops before step 1, and says the audit needs Node.js 22.13 or later on the PATH. Reinstalling the plugin wouldn't fix it |
| `vendor/checklist.mjs` is missing or doesn't run, with a supported Node.js | A packaging bug: stops before step 1, and says the checklist couldn't load and that reinstalling the plugin fixes it. Never scores from memory |
| An unfinished run exists | Resumes it when its `checklist_version` and commit still match, at the first step whose file is missing. Otherwise starts a new run and says so |
| `UNKNOWN_FILTER_VALUE`, or another usage error (exit 2) | A bug in the skill: stops, and shows the command and the error verbatim |
| The CLI fails with `ERR_ACCESS_DENIED` | The module tried to read or write outside the run folder: a bug to report to sourcerer. Stops, shows the command and the error verbatim, and never reruns it without `--permission` |
| `VERSION_MISMATCH` | The vendored copy changed mid-run: starts a new run directory |
| `INVALID_FACTS` (exit 1) | The facts file the agent wrote was rejected, for example an answer of `maybe`. Fixes the named answers and runs step 3 once more. Then stops, lists the errors, and saves no report |
| `INVALID_RESULTS` (exit 1) | Judges only the named items again, for at most two rounds. Then stops, lists the errors, and saves no report |
| A group's verdict file is missing or isn't valid JSON | Runs that group once more, then stops |
| Two groups settle the same question differently | Keeps the question `unknown`, so its items stay in scope, and the report lists both answers |
| `nsolid` isn't connected, or the tenant or app is unknown | Skips the live tier and says so. Live shows "not scored this run" |
| A hook needs a tool that isn't on the skill's read-only list | `live.status: not-checked`, saying what would check it. The tool is never called |
| A tool the session doesn't offer | `live.status: not-checked`, naming the permission it needs |
| One MCP tool fails | Its items get `live.status: not-checked` with the error. The other tools go on |
| `checklist-correlate.cjs` exits 1 | Fixes what the error names in `vulnerabilities.json`, the command or `tracked-lockfiles.txt`, and runs it once more. If it fails again, writes `correlation.json` with the error and `failed_step: checklist-correlate`, and goes on: the report says the correlation script failed |
| The tracked lockfile can't be read or parsed, or has git conflict markers | The script exits 1, naming the file. The agent never edits the lockfile: it writes `correlation.json` with the error and `failed_step: checklist-correlate` |
| The tracked lockfile lists no package, or its format isn't one the script reads | Not an error: each package is `no-lockfile`, and `lockfile_error` says why |
| No lockfile git tracks, only untracked ones | Not an error: each package is `no-lockfile`, and the report names the untracked lockfiles it skipped |
| The report can't be saved | Says the audit is incomplete, and never pastes a reconstructed report |

## Security and privacy

- **The CLI can't read the project.** It runs under Node's permission model, with
  read and write access to `.nsolid/checklist/runs/` and read access to its own
  file only. So the promise doesn't rest on the module's code, in this version or
  the next.
- **The CLI receives files of facts and verdicts, never code.** Notes and summaries
  are limited to 200 characters and carry no code blocks. A verdict about a secret
  names where the secret is, never its value. `score` enforces the length and
  rejects secret-shaped text, and `SKILL.md` states the rest.
- **Judges don't open secrets.** They may confirm that `.env`, key and credential
  files are tracked, from `git ls-files`, but don't read them.
- **The model provider sees what the judges read.** That is the code and config the
  agent opens, as in any agent session. The skill adds nothing to it: no run file
  goes anywhere else.
- **The only other network call is the user's own N|Solid connection.** The CLI
  is a local file and makes no network call. The live tier sends the `nsolid` MCP
  server the user's tenant and app, and reads from it. No dependency list or
  verdict leaves the machine. This matches `AUDIT-SKILL-SPEC.md`'s resolved
  telemetry model.
- **The correlation script reads only what it needs.** `checklist-correlate.cjs`
  runs under Node's permission model, with read access to the repository and
  write access to the run folder. It can't start a process, and it reads only the
  saved call, the list of tracked lockfiles, the lockfile and `package.json`'s
  `packageManager`. The saved call
  keeps only the finding fields the script reads.
- **The live tier never acts on production.** It calls only the 30 tools on the
  skill's list, and a test keeps every one of them read-only on the server.
- **Evidence paths stay inside the repository.** They come from `git ls-files`.
  `score` rejects `\`, drive letters, leading `/` and `..`, and the renderer
  checks again.
- **`.nsolid/` belongs to the user.** The skill never edits the team's
  `.gitignore`. It writes `.nsolid/checklist/runs/.gitignore`, so run files, the
  report and their findings aren't committed unless the team chooses to.

## Testing

Which scenarios in `specs/audit-checklist/spec.md` each kind of test covers:

- **Contract tests (#15)**, the pinned package against fixture facts and
  verdicts: an evidence note too long, outcome and checks in conflict, a fail by
  absence with and without `searched`, bad evidence paths (absolute, `..`, `\`, a
  drive letter), secret-shaped text, every command under `--permission` with the
  skill's grants, a read outside them failing with `ERR_ACCESS_DENIED`,
  verdicts for excluded ids, `VERSION_MISMATCH`, and the exit codes and error
  envelope.
- **Renderer tests (#16)**: the score shape changes, a completed audit (the saved
  report and `run.json`'s items and status), the report can't be saved, N|Solid
  not connected, the lifecycle line, undetermined regulatory tags, and the
  correlation section.
- **Vendor sync tests (#20)**: the copy matches the pinned package, and
  `skills:check` fails on drift.
- **Tool list test (#17)**: every tool on `SKILL.md`'s list has
  `readOnlyHint: true` in a recorded server's `tools/list`.
- **Correlation script tests (#17)**: the recorded `list_vulnerabilities`
  findings against small npm (versions 2 and 3), pnpm and yarn (version 1 and
  Berry) lockfiles. They cover each `match`, a repository without a lockfile, one
  that can't be parsed or has conflict markers, an npm workspace link whose
  folder has another name, a skipped finding, a partial listing, a package of a
  monorepo, a lockfile above the git root, a stray untracked lockfile in a
  package that loses to the tracked one at the root (listed with the skill's
  `git ls-files` command), no tracked lockfile, a call saved with only the
  fields the script reads, and a run under the skill's permission flags. One run reaches the repository through a link, with the read
  grant written as `<repo>/<cdup>`, and shows that the resolved top level would
  deny it. One renders the script's output, so its shape and the renderer's stay
  in step. Renderer tests cover the `evidence` column and both failure
  sentences.
- **Fixture repositories (#16, #17)**, with a scripted run: the CLI can't run,
  Node.js missing or too old, not a git repository, a resumed run, the ignore file
  before the first run file, `INVALID_FACTS`, new content adds a section, a kept answer
  reused or contradicted, the call budget, two groups disagreeing, and the live
  tier against a recorded `nsolid` server (no signal, one tool fails, a
  non-read-only hook, a tool not offered).
- **Calibration (#21) only**: the scenarios about judgment. Those are strong and
  weak signals, a partly met item, a tool equivalent, and the secret.

## Migration Strategy

The change is additive, in this order:

1. The `checklist` subcommand behind the pinned package (#15). Until the first
   public publish, `packages/core` installs the package from a local tarball,
   following the "publish timing" decision.
2. The vendored copy (#20), synced from the pinned package. The skill runs only
   this copy, so it comes before the skill.
3. The skill's source tier (#16).
4. The live tier and the correlation (#17), and the re-audit (#18).
5. `ns-decision-records` vendors the package's decision pack (#19).
6. Calibration (#21).

The skill ships in the plugin release that pins the package's v1.0.0, at Console
7's GA.

## Open questions for review

1. **Should sub-agents be the default where the harness has them?** They make a
   run faster but spend more tokens, since each judge reads `profile.json` and part
   of the code again.
2. **One item's hook doesn't go through the `nsolid` server**
   (nodesource/sourcerer#3).
   `dependency-supply-chain-security.dependency-provenance-pinning` has
   `nsolid_live_verifiable: true`, but its hook names
   `mcp__ncm__getPackageQuality`, not an `nsolid` tool. The v1 live tier queries
   only `nsolid`, so this item reports `not-checked`. Should sourcerer change the
   facet or the hook?
3. **Monorepos are scoped repository-wide in v1,** as `AUDIT-SKILL-SPEC.md` notes.
   Does anyone need per-package scoping in v1?

Settled in review: run files and the report aren't committed by default
(`.nsolid/checklist/runs/.gitignore`), and `applicability.yaml` is the file to
commit.
