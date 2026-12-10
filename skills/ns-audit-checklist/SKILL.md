---
name: ns-audit-checklist
description: >-
  Audits a Node.js repository against NodeSource's production-readiness checklist and saves a scored report: architecture, security, secrets, supply chain, testing, deployment, performance, reliability, observability, incident response, compliance and AI governance. Use when the user asks whether a service is production ready, for a production-readiness review or audit, a readiness score, or what to fix before launch. With the nsolid MCP server connected, it also confirms the runtime items live. For a dependency CVE audit only, use ns-audit-dependencies; to record architecture decisions, use ns-decision-records.
---

The audit reads the repository, judges each checklist item that applies, and lets the checklist's CLI validate and score the verdicts. The saved report is the result; the chat gets the renderer's summary, verbatim.

## The checklist CLI

The checklist ships with this skill as `vendor/checklist.mjs`. Every call runs it under Node's permission model, so it can read only its own file and the run folder, never the project. In the commands below, `$CL` stands for:

```bash
node --permission --allow-fs-read="<skill-dir>/vendor/checklist.mjs" --allow-fs-read="<runs-dir>" --allow-fs-write="<runs-dir>" "<skill-dir>/vendor/checklist.mjs"
```

- `<skill-dir>` is the absolute directory containing this `SKILL.md`. `<runs-dir>` is the absolute path of `<repo>/.nsolid/checklist/runs`. `<run-dir>` is one run's folder inside it, `<runs-dir>/<stamp>`.
- Quote every path, as above.
- Every command writes its output with `--out "<run-dir>/<file>"`, and you read only the file the step needs. Never redirect stdout into a file: a PowerShell redirect writes UTF-16, and the renderer can't parse it.
- Never run the CLI without `--permission`, whatever error it returns.

## 0. Start or resume a run

Check two things first, and stop on either:

1. `git rev-parse HEAD` succeeds. Otherwise say the audit needs a git repository with at least one commit: evidence paths come from `git ls-files`, and the run records the commit.
2. `node --version` prints 22.13 or later. Otherwise say the audit needs Node.js 22.13 or later on the PATH, the first release with a stable permission model. Reinstalling the plugin wouldn't fix it.

Then pick `<repo>`, the directory that holds `.nsolid`:

- If the user asks to audit one package, or the whole repository, use that directory. The request wins even when another directory already holds `.nsolid`: a package audit writes `<package>/.nsolid`, and leaves the root's `.nsolid` as it is.
- Otherwise, if the current directory, or one above it up to the git root, holds `.nsolid`, use the nearest one.
- Otherwise use the git root (`git rev-parse --show-toplevel`), even when the user started in a package of a monorepo. A package alone can't see the root's CI, Dockerfiles or lockfile, and fails items they meet. Audit a single package unasked only when that package has its own CI and deploy config.

Work from `<repo>` from here on. When it isn't the current directory, tell the user which root you chose before step 1. The report path, under `<repo>/.nsolid`, shows it too.

Then look for an unfinished run: the newest run, the `<runs-dir>/<stamp>` that sorts last, when its `run.json` has `"status": "in-progress"`. If there is one, run `$CL version` without `--out` and read its stdout. Resume that run only when its `checklist_version` matches, its `commit` is still `HEAD`, `<repo>` was clean then and is now (its `dirty` is `false`, and the two commands of step 0 print nothing in `<repo>`), and every entry in its `linked` list still has its recorded checkout and commit. For each entry, `git -C "<path>" rev-parse --show-toplevel` must identify that checkout's top, and `git -C "<path>" rev-parse HEAD` must equal its recorded `commit`. The checkout must also be clean, then and now: the entry's recorded `dirty` is `false`, and the two commands of step 0, run at the checkout's top, print nothing. A dirty checkout, `<repo>` or a linked one, can't be verified: its files may have changed since the run read them, with the same commit. If any check fails, including a missing checkout, a dirty one, or an entry without a path or commit, start a new run, leave the unfinished run and its verdicts as they are, and say why it wasn't resumed. When all checks pass, pick up at the first step whose file is missing. When the user asks for a fresh audit, always start a new run, and say the unfinished one was left as it was. Never resume an unfinished run that has a newer run after it, such as a fresh audit that finished: the newer run replaced it.

When the run resumes at step 5 or later, first do the end of step 4 again: merge every `facts_updates` into `facts.json` and run step 3. That merge leaves no new file, so a run that stopped before it would otherwise score without it. Doing it twice is harmless. Then complete the second look using its per-group records below. If it changes any verdict, discard `score.json` and run step 7 again before rendering.

A new run:

1. If `<runs-dir>/.gitignore` is missing, create `<runs-dir>` and write that file containing `*`. Do this before any run file. Never edit the team's own `.gitignore`.
2. Pick `<stamp>`, the current UTC time as `YYYY-MM-DDTHH-mm-ss-SSSZ` (for example `2026-10-27T15-04-05-123Z`), and run `$CL version --out "<run-dir>/version.json"`. That creates the run folder.
3. Write `<run-dir>/run.json`: `{ "status": "in-progress", "checklist_version", "schema_version", "scoring_model", "package_version" }` copied from `version.json`, plus `"commit"` (`git rev-parse HEAD`), `"dirty_paths"`, `"dirty"` (whether `dirty_paths` has any path) and `"started_at"`. `dirty_paths` lists every path these two commands print, `[]` when there are none:

   ```bash
   git -c core.quotePath=false diff --relative --name-only --no-renames --ignore-submodules=none HEAD
   git -c core.quotePath=false ls-files --others --exclude-standard
   ```

   Run both in `<repo>`, the directory that holds `.nsolid`, which may be a package inside a monorepo. Both then print paths relative to that directory, as evidence paths are, and leave out the rest of the repository. `core.quotePath=false` keeps a name like `docs/café.md` unquoted, and `--ignore-submodules=none` lists a submodule whose only change is an untracked file. A re-audit treats each dirty path as changed, since the commit doesn't hold what was judged.

If `vendor/checklist.mjs` is missing or doesn't run on a supported Node.js, stop before reading any code, and say the checklist couldn't load and reinstalling the plugin fixes it. Never score from memory.

## Re-audit

When the newest complete run exists and the user asks to audit again, or a new run starts while a complete one exists, run steps 0–3 as usual. Then, unless the user asked for a fresh audit, diff the checklist and carry what still holds:

```bash
$CL changed --hashes "<previous-run-dir>/run.json" --out "<run-dir>/changed.json"
node "<skill-dir>/checklist-reaudit.cjs" --previous "<previous-run-dir>" --run "<run-dir>"
```

`--allow-fs-read` already covers `<runs-dir>`, which contains both runs. In step 4 judge only the ids in `reaudit.json`'s `rejudge`; each group's items file can still be written whole, and judges skip carried ids. In step 6 query the `relive` ids too, and write their `live` results into their verdicts in `carried.json`. `score` reads `verdicts/`, including `carried.json`. Never carry a live result forward.

The script carries a verdict only when no file changed since that run: nothing in the diff from its commit, no uncommitted change then or now, in `<repo>`, its submodules or a linked repository. A verdict can rest on files it doesn't cite, such as a route added without the check, so any change judges every item again, with `files-changed` as the reason for each item the change doesn't touch directly. Changes under `.nsolid/checklist/`, the audit's own files, don't count. The script diffs inside git submodules too. A submodule whose earlier commit isn't fetched, or that isn't checked out, counts as changed throughout. It diffs each linked repository the same way, in its checkout now, from the commit the previous run recorded for it. It also compares `inventory.json` with the previous run's, service by service, by `path`, `entrypoints`, `kind`, `image` and `deploy`: the "every service" verdicts counted the earlier services and cited their files, so a service added or removed, a second one at a listed path, a new entrypoint, another kind, or another Dockerfile or deployment config needs a full audit, even when no file changed. A renamed service alone doesn't. It compares the user-confirmed `elsewhere` locations saved in both runs' `profile.json` too: adding, removing or changing a location requires a full audit before any verdict is carried.

When the script exits 1 with "run a full audit", judge every item in step 4, and say why the earlier verdicts weren't reused. When it exits 1 because this run has no service inventory, write `inventory.json` as step 1 says, then run it again: no verdict is carried without one.

Otherwise, before step 4, tell the user it's a re-audit: name the run it builds on and that run's commit (`previous` and `commit` in `reaudit.json`), say how many items it judges again (`rejudge`) and how many it carries (`carry`), and say that asking for a fresh audit judges every item again. When a reason is `files-changed`, say files changed since that run, so no verdict is carried. When `rejudge` is empty, say no file the audit reads changed since that run.

**A fresh audit.** When the user asks for one, in words like "from scratch" or "don't reuse the last run", run neither command above, and judge every item in step 4. The earlier runs stay as they are, and the report has no "Carried forward" section.

**Where the inventory came from.** Whenever `run.json` has `inventory_from`, in a re-audit, a full audit or a fresh one, say before step 4 that the inventory was copied from that run, and that asking to "list the inventory afresh" rebuilds it. The report says so too.

## 1. Profile the project

Make one pass over `git ls-files`, the package manifests, CI config, Dockerfiles and infrastructure as code. Write `<run-dir>/profile.json`:

- `language`, `package_manager`, `frameworks`, `test_runner`;
- `ci`, `deploy_target`, `workspace_packages`;
- `lifecycle`: `deployed`, `not-deployed` or `unknown`;
- `regulatory_scope`, from the team's regulatory-scope ADR (step 2).

Every judge reads `profile.json` instead of discovering the stack again.

In the same pass, write `<run-dir>/inventory.json`, the services this repository builds and runs. Every judge counts these, so two runs, or two models, check the same set. Step 1 isn't done until both files exist, so a resumed run without `inventory.json` starts here:

```json
{
  "services": [
    { "name": "api", "path": "apps/api", "kind": "server", "language": "typescript", "entrypoints": ["apps/api/src/main.ts"], "image": "apps/api/Dockerfile", "deploy": ["deploy/api.yaml"] }
  ],
  "excluded": [
    { "path": "apps/ctl", "reason": "an operators' CLI, not a running service" }
  ]
}
```

- Cross-check four sources: workspace packages with a start script, a server entrypoint or a `bin`; Dockerfiles; compose services; and deploy manifests. Each service any of them names goes in `services`, or in `excluded` with its reason.
- `kind` is `server` (it listens on a port), `worker` (it consumes a queue or a schedule) or `job` (it runs and exits, such as a migration). `language` is what its entrypoints are written in, so a JavaScript service among TypeScript ones counts too. `image` is its Dockerfile, when it has one. `deploy` lists the files that deploy it: manifests, Helm values, compose files and infrastructure as code, as paths in this repository, or as `<name>:<path>` in a linked one (below). A re-audit compares `image` and `deploy` with the previous run's, so a service mapped to another file needs a full audit.
- Libraries, CLIs, test fixtures and examples go in `excluded`.
- **Start from the last inventory.** When the newest complete run has `inventory.json`, copy it, add that run's `<stamp>` to `run.json` as `"inventory_from"`, and change only the services and `excluded` entries that the changed paths touch. In this checkout, those are what `git diff --relative --name-status <commit> -- .` prints in `<repo>` for that run's `commit`, plus that run's `dirty_paths` and this run's, all relative to `<repo>`. A file that was dirty then and restored since leaves no diff, but that inventory was listed from it. `--name-status` prints a submodule as one path, so a service added inside one would be missed. `git diff --relative --raw --no-abbrev --ignore-submodules=none <commit> -- .` finds them: each line is `:<old mode> <new mode> <old> <new> <status>` then a path, and a line with `160000` as either mode is a submodule, with its old and new commit. For each, add the paths inside it, prefixed by its path: what `git -C <submodule> diff --name-status <old> --` and `git -C <submodule> ls-files --others --exclude-standard` print, and the same for a submodule inside it. List the services under a submodule afresh when it was added since (its old mode is `000000`), its old commit isn't in it, it isn't checked out, or that run's `dirty_paths` lists it. Step 2 does the same for each linked repository once its `include` paths are confirmed, and adds or drops the copied mappings as it says there. Fill in every field of a service you add, or whose name, `path` or `image` you change, from the whole checkout, not only the changed paths. Which files count as entrypoints or deployment config is a judgment call, so an inventory listed afresh can differ on an unchanged commit, and the re-audit then needs a full audit. List the inventory afresh, without `inventory_from`, only when there's no earlier inventory, its commit isn't in this checkout, that run's dirty state is unknown (its `dirty` isn't `false` and it has no `dirty_paths`), or the user asks, in words like "list the inventory afresh". A fresh audit also starts from the last inventory, under the same rules.

If the repository is only a distributed client (an Electron app or a published CLI with no server), say that this version audits server-side services, and stop unless the user asks to go on.

## 2. Answer the scope questions

Run `$CL applicability-questions --out "<run-dir>/questions.json"`. Each question is an item's condition, with an `id` (copy it exactly; ids are opaque), its `text`, the `items` it gates, and `ask`.

Answer each one `yes`, `no` or `unknown`, with a `source` (`file`, `dependency`, `source`, `iac`, `user` or `previous-run`) and the evidence, following `references/applicability.md`. Only a strong, specific signal answers `no`; a weak signal or none is `unknown`, and `unknown` keeps the item in scope.

- **Reuse earlier answers.** `<repo>/.nsolid/checklist/applicability.yaml` keeps them. Ask again only when a new signal contradicts a kept answer.
- **Check whether the `nsolid` server is connected by its tools, not its name.** It is connected when tools named `mcp__nsolid__…` are available; when tools load on demand, search for `list_apps`. A failed server in the session's MCP list doesn't settle it: the plugin's own bundled server is also called `nsolid`, and another one, such as a local Console's, may be the one connected. When unsure, call `list_apps`; an answer means it's connected.
- **Ask the user the `ask` questions,** and, when the `nsolid` server is connected, which N|Solid tenant and app run this service. Production and staging are usually separate tenants. With no one to answer, an `ask` question stays `unknown` and the live tier doesn't run.
- **Ask where the deployment config lives** when the repository doesn't hold it: its docs or CI say the manifests, Helm values or infrastructure as code live in another repository, a cluster or a secrets manager, or `profile.json` has a `deploy_target` and no manifests are tracked. `applicability.yaml`'s `linked` keeps each repository's `name` and `include`. Reuse its local checkout path from a prior run's `profile.json` when it still exists; otherwise ask for the checkout.
  - For another repository, ask for a local checkout and the paths in it that belong to this service, such as `clusters/*/resources/api/**`: `*` matches within one directory, and `**` across directories. The path must be the checkout's top: `git -C <path> rev-parse --show-toplevel` prints it. Name it with two or more lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit, such as `infra`; evidence read there is `infra:<path>`.
  - Add it to `profile.json` as `"linked": [{ "name", "path", "include" }]`, and to `run.json` with its `"commit"` (`git -C <path> rev-parse HEAD`), `"dirty_paths"` and `"dirty"`, from the two commands of step 0 run at the checkout's top.
  - Where it holds a service's deployment config, add those paths to that service's `deploy` in `inventory.json`, as `<name>:<path>`.
  - When step 1 copied the last run's inventory, bring its linked mappings up to date once the repositories and their `include` paths are confirmed, before judging, in a fresh audit too. Remove each copied `<name>:<path>` whose repository isn't linked now or that no `include` matches now. Then add or drop mappings for the included paths that changed since that run: what `git -C <path> diff --name-status <commit> -- ':(glob)<include>'` prints at each checkout's top for the commit that run recorded there, plus the included ones among that run's `dirty_paths` for it and this run's. Look inside a submodule among them as step 1 says, with `git -C <path> diff --raw --no-abbrev --ignore-submodules=none <commit> -- ':(glob)<include>'`. Read every path an `include` lists, and map what deploys each service, when that run didn't have that `include`. For a service step 1 added, or whose name, `path` or `image` it changed, drop its copied linked mappings and map it again from every included path, even when its manifest didn't change. When the commit that run recorded for a repository isn't in its checkout, or that run's entry for it has no `dirty_paths` and its `dirty` isn't `false`, drop every copied `<name>:<path>` for it and map all its included paths again: no diff says which files changed, so a mapping to a deleted file would stay and a new manifest would go unread.
  - Add what can't be had as a checkout (a cluster, a secrets manager, a repository the user doesn't have) to `profile.json` as `"elsewhere": [{ "what", "where" }]`.
- **Read regulatory scope from the ADR,** found through `.nsolid/decisions.yaml` or by its source `urn:nodesource:profile:regulatory-scope` (or, in an ADR seeded by a pre-release build, a `source` ending in `:profile:regulatory-scope`), into `profile.json`'s `regulatory_scope` (each framework `yes`, `no` or `undetermined`). Don't ask for it. Without the ADR, leave it out: the report marks every regulatory tag undetermined and offers `ns-decision-records`.

Write `<run-dir>/facts.json`:

```json
{
  "checklist_version": "<from version.json>",
  "answers": {
    "applies_if:api-design-contract-management.graphql-query-depth-and-introspection-controlled": {
      "answer": "no",
      "source": "dependency",
      "evidence": "no GraphQL server or client in any workspace package.json"
    }
  }
}
```

Then update `applicability.yaml` with each answer, its source, the date and the checklist version, the tenant and app, and the linked repositories with only their `name` and `include`. Keep checkout paths in the ignored `profile.json` and `run.json` files, removing any previously saved `path` from `applicability.yaml`. Add the tenant and app to `run.json` as `"tenant"` and `"app"`, so the report says which N|Solid app it checked.

## 3. Scope

```bash
$CL applicable --facts "<run-dir>/facts.json" --fields id,section,priority,title,hash,nsolid_live_verifiable --out "<run-dir>/scope.json"
```

`scope.json` lists the items in scope and, under `excluded`, each excluded item with the answer that excluded it. It decides which groups to judge and which ids need a verdict.

If `scope.json` has `ignored_answers`, a kept answer named an item the checklist has since renamed or removed. Update `applicability.yaml`: move a renamed answer to its new id (`renamed to <id>`), and drop the others.

## 4. Judge, one group at a time

The groups are fixed, so two runs on the same content split the same way:

| Group | Sections |
|---|---|
| `code` | `architecture-codebase`, `api-design-contract-management` |
| `security` | `security-posture`, `authentication-authorization`, `secrets-management` |
| `delivery` | `dependency-supply-chain-security`, `testing-quality-assurance`, `deployment-release-engineering`, `container-cloud-native-infrastructure-hardening` |
| `runtime` | `performance-scalability`, `reliability-resilience-engineering`, `observability-monitoring-logging-alerting` |
| `operations` | `incident-response-disaster-recovery`, `vendor-support-escalation-matrix`, `documentation-runbooks` |
| `governance` | `compliance-governance`, `data-management-privacy`, `ai-agent-automation-bot-governance` |

A section that `scope.json` lists but this table doesn't is judged as a group of its own, named after the section.

For each group, write its items with one `--section` per section:

```bash
$CL applicable --facts "<run-dir>/facts.json" --section architecture-codebase --section api-design-contract-management --fields id,priority,title,rule,applies_if,checks --out "<run-dir>/items-code.json"
```

A judge reads that file, `profile.json` and `inventory.json`, judges each item against its `rule` and `checks`, and writes `<run-dir>/verdicts/<group>.json` in one piece:

```json
{ "group": "code", "facts_updates": {}, "verdicts": [ ... ] }
```

When the harness has a sub-agent tool, judge the groups in parallel, one sub-agent per group. Judge them one after another only when it has none. A group whose verdict file already exists is done, which is how a run resumes.

Each verdict:

| Field | Required | Values |
|---|---|---|
| `id` | always | an id from the group's items file |
| `outcome` | always | `pass`, `partial`, `fail`, `needs-execution`, `self-attested` |
| `confidence` | `pass`, `partial`, `fail` | `computable` (an unambiguous fact), `proxy` (presence or a keyword, not proof of correct use), `judgment` (you read the code and reasoned) |
| `summary` | always | one line, at most 200 characters. A `partial` or a `fail` says which part falls short |
| `evidence` | `pass` and `partial` (at least one); `fail` (at least one, unless `searched`) | `[{ "path", "lines"?, "note" }]`. `path` comes from `git ls-files`, relative, with `/`; from a linked repository it's `<name>:<path>`. `lines` is a string, such as `"12-40"`. `note` is at most 200 characters |
| `searched` | a `fail` with no evidence | an array of strings: the paths and globs, relative like `evidence` paths, where the missing artifact was looked for, for a fail by absence (no runbook, no SLO, no CI step) |
| `checks` | `pass`, `partial`, `fail`, `needs-execution` | one entry per item check, in order: `{ "result": "pass" \| "partial" \| "fail" \| "needs-execution" \| "not-applicable", "note"? }`. A `partial` check holds for some services or parts, not all. `note` is at most 200 characters |
| `action` | `needs-execution` | `{ "kind": "scanner" \| "tests" \| "compiler" \| "live-request" \| "drill" \| "ci", "command" }` |
| `question` | `self-attested` | what the report asks the team |
| `equivalent` | when you accept a tool equivalent | `{ "named", "used", "misses" }`, each at most 200 characters, for example ESLint's `no-sync` met by a Biome rule |

The outcome and the checks must agree: a `fail` has a `fail` or `partial` check; a `partial` has a `fail` or `partial` check and a `pass` or `partial` check; a `needs-execution` has no `fail` or `partial` check and at least one that needs execution; a `pass` has at least one `pass` check, and the rest are `pass` or `not-applicable`. Marking every check `not-applicable` doesn't pass an item; only facts take it out of scope. Use `needs-execution` for a check you couldn't run read-only (a compiler, a scanner, a drill); it never turns into a pass.

Judges follow these rules:

- **Never pass an item without evidence from this run.** No "probably fine" from context.
- **Partly met is `partial`.** Use it when the rule holds in part and nothing at its core is missing: a secondary check fails while the rest pass, or a practice holds for some services and not others. A security control missing from any service is a `fail`. The score counts a `partial` for half its weight, and a critical one isn't a critical gap: the report lists it apart.
- **Don't open secrets.** You may confirm that `.env`, a key or a credentials file is tracked (`git ls-files` shows it), but never read it. A verdict about a secret names where it is, never its value.
- **Read linked repositories where an item's artifact lives there.** For each one in `profile.json`, list its `include` paths with `git -C <path> ls-files -- ':(glob)<include>'`, one quoted pathspec per path, and read them like the repository's own files. `:(glob)` keeps `*` within one directory; without it, `clusters/*/api/**` also lists `clusters/prod/other-service/api/`, another service's config. Evidence and `searched` entries from it are `<name>:<path>`, the path relative to its top, such as `infra:clusters/prod/api/values.yaml`.
- **A user-confirmed location can need execution.** When the user confirmed an artifact's location in step 2, recorded under `profile.json`'s `elsewhere` or `linked`, and that location can't be read, judge that check `needs-execution`, with a `live-request` action whose command reads the deployed state (for example `kubectl get networkpolicy -n <namespace>`), and name the place in the summary. A claim in the repository's docs alone leaves a missing artifact as a fail by absence: cite the doc and record where you searched.
- **Every service means every service in `inventory.json`.** For a check about every service, container or entrypoint, walk the whole inventory: name the services that fail in the check's `note`, and cite evidence for each one that passes, its `deploy` paths included. Don't count a service the inventory doesn't list, and don't skip one because it's built differently from the rest.
- **No code in verdicts.** Summaries and notes are prose; the CLI rejects secret-shaped text.
- **An equivalent counts only if it enforces the same thing.** Record it in `equivalent`, naming what it misses. Without one, the check fails; it is not skipped.
- **Never invent an ADR** for a decision-record item that has none: report it missing.
- **Facts are the only way out of scope.** A judge never writes a `not-applicable` verdict. If it settles an `unknown` question, it adds `"<question id>": { "answer", "source", "evidence" }` to `facts_updates` instead.

After all groups: merge every `facts_updates` into `facts.json` and run step 3 again. When two groups settled the same question differently, keep it `unknown`, and add it to `run.json` as `"disagreements": [{ "question": "<question id>", "answers": [{ "group", "answer", "evidence" }] }]`; the report lists both answers.

### A second look at every critical gap

Then give every critical fail judged in this run a second look: each `fail` verdict whose item has `"priority": "critical"` in `scope.json`, except those in `verdicts/carried.json`. Before dispatching any judges, the main session saves those ids per group in `<run-dir>/second-look/<group>.json`, as `{ "selected": ["<item id>"], "checked": [] }`. On resume, keep that selection and any decisions already saved, including ids whose fail has since been overturned, and add any newly judged critical fail.

A judge that didn't write the verdict does this: when the harness has a sub-agent tool, one fresh sub-agent per group that has selected ids left to check; without one, the main session, once every group is done. Each judge owns only its group's verdict and second-look files. It reads the item's `rule` and `checks` in the group's items file, the verdict, `profile.json` and `inventory.json`, and tries to disprove the fail:

- Look for the missing artifact wherever it could be: every service in `inventory.json` and every linked repository, not only where the first judge looked.
- Read each failing check against its `pass_if`, and fail only what it asks for, not a stricter reading of it.
- When it finds what the first judge missed, prepare a complete replacement verdict according to the verdict table above: `outcome`, `summary`, `confidence`, every `checks` entry, `evidence`, and an `action` for `needs-execution`. A `pass` has no `fail` or `partial` check; a `partial` keeps one beside a `pass` or `partial` check; `needs-execution` has a check that needs execution and no `fail` or `partial` check. Keep any live result already obtained in this run. Otherwise the fail stands as it is.

For each selected id, atomically save a decision in that group's `checked` array before applying a replacement to its verdict file. The entry has `id`, `result` (`confirmed` or `overturned`), `outcome` after the look and `reason` (at most 200 characters); an overturned entry also keeps the complete replacement as `verdict`. Before applying a replacement, discard `score.json`, then atomically rewrite the verdict file, leaving the rest of the group as it is. On resume, apply saved replacements still missing from the verdict files first, then check the selected ids with no decision. A group is done only when every selected id has a decision and every replacement has been applied.

After all groups are done, only the main session atomically writes `<run-dir>/second-look.json`, combining their decisions with only these report fields:

```json
{ "checked": [{ "id": "<item id>", "result": "confirmed", "outcome": "fail", "reason": "no rotation in the repository, its docs or the linked repository" }] }
```

The report says how many held and lists each one overturned, so a reader can check the second judge too. The combined file alone doesn't prove completion: check the per-group records and their applied verdicts before scoring or rendering.

## 5. Report fields

```bash
$CL applicable --facts "<run-dir>/facts.json" --fields id,description,regulatory_frameworks,compliance,observe --out "<run-dir>/report-items.json"
```

Only the renderer reads this file. Don't open it.

## 6. Live tier

Always run:

```bash
$CL applicable --facts "<run-dir>/facts.json" --nsolid-verifiable --fields id,verify_hook,nodesource --out "<run-dir>/live-items.json"
```

When the `nsolid` MCP server is connected and you know the tenant and app, first call `list_apps` for that tenant and read its `truncated` flag and every cut notice in its content blocks. If it shows the app, it is confirmed. `list_apps` is bounded, so omission alone is not proof of absence: when it does not show the app, confirm it with app-scoped `find_agents`, passing the exact `app` argument for a nonempty name rather than interpolating it into a `where` expression (where quotes and backslashes would need escaping). Any matching agent confirms it even when that page fills its limit. An allowed app-scoped hook call can also run as a confirmation probe before assigning live verdicts; reuse its result below, and confirm only from positive evidence for that exact app, never from an empty response alone. For a known app whose name is empty, skip the probes and hooks as `not-checked`, write the scope error to `correlation.json`, and hand the check off to the Console: never send empty app filters or tenant-wide substitute queries. While the app isn't confirmed (no matching evidence, or the confirming tool is unavailable or fails), every hook is `not-checked` with a `note` saying the app wasn't confirmed, never `no-signal` or app-not-found, and `correlation.json` gets that as its `error` (below). Otherwise run each item's `verify_hook` under these rules:

- **Call only these read-only tools:** `agent_config`, `asset_usage`, `event_histogram`, `find_agents`, `find_package`, `fleet_snapshot`, `get_agent`, `get_alert`, `get_sbom`, `get_trace`, `heap_diff`, `list_alert_deliveries`, `list_alert_rules`, `list_alerts`, `list_apps`, `list_assets`, `list_audit_events`, `list_behaviors`, `list_ended_processes`, `list_events`, `list_runtimes`, `list_tenants`, `list_threads`, `list_vulnerabilities`, `profile_hotspots`, `query_metric`, `search_logs`, `search_spans`, `span_histogram`, `vulnerability_data`. A hook that needs any other tool gets `not-checked`, saying what would check it. Never call `take_heap_snapshot`, `test_alert_channel` or `take_cpu_profile`: they pause the app, page the team, or start a capture.
- **One call per distinct tool and arguments.** Collect every call the hooks need and make each once. A tool that takes an id needs the id from an earlier call in this run, or the hook is `not-checked`.
- **A tool the session doesn't offer is `not-checked`,** naming the permission it needs (`list_audit_events` needs `nsolid:audit-log`). A tool that fails makes its items `not-checked` with the error; the others go on.

Add the result to each verdict as `"live": { "status": "confirmed" | "no-signal" | "not-connected" | "not-checked", "tools": [...], "observed_at", "note" }`, with `note` at most 200 characters.

- `confirmed` needs real data from this run; a claim that rules out other results (such as exactly one Node.js version over the last day) also needs complete coverage of that whole scope, or it is `not-checked`.
- `no-signal` only when the app is confirmed, the call ran against that tenant and app, and it returned nothing for what the hook looks for with complete coverage and no truncation, partial-coverage or cut notice. The scorer counts it as a fail over whatever the judge decided, and on a critical item it becomes a critical gap, so an empty answer for any other reason (a wrong app name, incomplete coverage, a window too short for the signal) is `not-checked`, with the reason in `note`.

Then correlate deployed vulnerabilities. Call `list_vulnerabilities` with `tenant` and `app` set to the tenant and app and an explicit `limit` (at most 200), and save the call as `<run-dir>/vulnerabilities.json`: `{ "input": <the arguments you sent>, "response": [<the findings it returned>] }`. Keep `tenant` in `input`: the report names the tenant from it. For each finding, save only the fields the script reads, as they came: `advisory`, `app`, `evidence`, `kind`, `packages`, `severity` and `state`. It returns a bare list with no `truncated` or coverage field, so read every content-block cut notice. When the answer carries one, save every complete finding, leave out the one the cut broke, and add `"partial"` with a short reason, such as `output cut at 20,000 bytes`. The script can't run git, so first save the lockfiles git tracks, in `<repo>`. Then run the correlation script under the permission model, as written. It can read the repository and write only the run folder:

```bash
git -c core.quotePath=false ls-files -- ':(top,glob)**/package-lock.json' ':(top,glob)**/npm-shrinkwrap.json' ':(top,glob)**/pnpm-lock.yaml' ':(top,glob)**/yarn.lock' ':(top,glob)**/bun.lock' ':(top,glob)**/bun.lockb' > "<run-dir>/tracked-lockfiles.txt"
node --permission --allow-fs-read="<skill-dir>/checklist-correlate.cjs" --allow-fs-read="<repo>/<cdup>" --allow-fs-write="<run-dir>" "<skill-dir>/checklist-correlate.cjs" --vulnerabilities "<run-dir>/vulnerabilities.json" --repo "<repo>" --tracked "<run-dir>/tracked-lockfiles.txt" --out "<run-dir>/correlation.json"
```

`<cdup>` is what `git rev-parse --show-cdup` prints in `<repo>`: nothing when `<repo>` is the top of the repository, or `../../` for a package two levels down, whose lockfile can sit at the root. Write `<repo>` the same way in the grant and in every path of the command. Node's permission model compares paths as written, so a grant written another way, such as git's resolved path, another drive letter case or a path through a link, denies the script's reads. The script reads the nearest lockfile git tracks from `<repo>` up to the git root, which `<repo>/<cdup>` names: `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` or `yarn.lock`. It skips a lockfile that `tracked-lockfiles.txt` doesn't list, such as a stray `package-lock.json` in a pnpm workspace's package, and names it in `untracked_lockfiles`. When none is tracked, it reads none. When one directory holds two tracked lockfiles, `packageManager` in its `package.json` picks one. A tracked lockfile that can't be parsed, or that holds git conflict markers, makes the script exit 1 with an error naming it. It checks each installed package a finding names against it, and gives it a `match`: `same-version`, `other-version`, `not-in-lockfile`, `no-lockfile` when there is no lockfile it can read, or `runtime` for a Node.js advisory, which no lockfile pins. Each row keeps the finding's `evidence` (`installed`, `loaded` or `running`), and the report shows it. It counts deployed findings only: a resolved finding, or one for another app, goes under `skipped`. A listing that fills its limit is partial too, and the script adds that reason to `partial` itself. It prints a one-line summary. Don't open `correlation.json`: only the renderer reads it. The report keeps a partial listing's findings, shows the reason and never calls an empty partial list clean. For the rest of the lockfile, it points to `ns-audit-dependencies`. If the script exits 1, fix what its error names in `vulnerabilities.json`, the command or `tracked-lockfiles.txt`, and run it once more. Never edit the lockfile: when the error is about the lockfile itself, don't run it again. If it fails again, or the lockfile is at fault, write `correlation.json` yourself, with `tenant`, `app`, `"failed_step": "checklist-correlate"` and `"error"` (the script's error, verbatim), and go on with the audit: the report then says the correlation script failed.

If `list_vulnerabilities` fails, write `correlation.json` yourself, with `tenant`, `app`, `"failed_step": "list_vulnerabilities"` and `"error"` (the error message) in place of `findings`: the report then says the listing failed, not that N|Solid wasn't connected.

When the server isn't connected, or the tenant or app's identity is unknown, skip the hooks and write no `correlation.json`. The report says the live tier didn't run.

## 7. Score

```bash
$CL score --facts "<run-dir>/facts.json" --results "<run-dir>/verdicts" --out "<run-dir>/score.json"
```

`score` validates every verdict first. On `INVALID_RESULTS`, stderr names each item and field: judge only those items again and rewrite their group files. For each changed verdict, discard its second-look decision and the combined `second-look.json`, and discard `score.json`. If it is now a critical fail, add it to its group's selection; otherwise remove it. Complete the affected second looks and rebuild the combined file before resubmitting, at most twice. Then stop without a report and list the errors.

## 8. Render and save

```bash
node "<skill-dir>/render-checklist-report.cjs" "<run-dir>"
```

It saves the report in the run folder, completes `run.json`, and prints the chat summary.

## Present the report

Return the renderer's stdout verbatim as the complete final response: same wording, order, line breaks and report path. Add no preface, interpretation or follow-up offer. The saved file is the authoritative report; never rebuild it from partial output. If the renderer fails, say the audit is incomplete and why, and paste no reconstructed report.

## Errors

| Case | What to do |
|---|---|
| Exit 2 (`USAGE`, `UNKNOWN_FIELD`, `UNKNOWN_FILTER_VALUE`, `FILE_NOT_FOUND`) | A bug in this skill: stop, and show the command and the error verbatim |
| Exit 3 (`INTERNAL`), including `ERR_ACCESS_DENIED` in its message | A permission denial arrives this way when the CLI tried to leave the run folder. Stop, show the command and the error, and never rerun it without `--permission` |
| `VERSION_MISMATCH` | The vendored checklist changed mid-run: start a new run |
| `INVALID_FACTS` | Fix the named answers in `facts.json` and run step 3 once more. Then stop, list the errors, and save no report |
| `INVALID_RESULTS` | Judge the named items again, at most two rounds. Then stop, list the errors, and save no report |
| A group's verdict file is missing or isn't valid JSON | Run that group once more, then stop |
| The report can't be saved | Say the audit is incomplete; paste no reconstructed report |

## Guardrails

- Read the repository, and each linked one, through `git ls-files`, never the raw file tree.
- Never run the CLI or the correlation script without `--permission`, and never redirect their stdout into a file.
- Never pass an item without evidence, and never open a secret.
- Never call an MCP tool outside the list in step 6.
- The saved report is the result; the chat is the renderer's summary, verbatim.
- Tell the user that `.nsolid/checklist/applicability.yaml` can be committed so answers carry over, and that run files, the report included, are ignored by `runs/.gitignore`.
