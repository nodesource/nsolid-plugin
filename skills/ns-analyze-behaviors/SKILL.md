---
name: ns-analyze-behaviors
description: >-
  Investigates what N|Solid's behavioral watch found: npm packages that newly run programs, compile code, use the network, start threads or touch the file system in production, packages that start running at all, release regressions and dependency drift. Use when the user asks about supply-chain attacks at run time, a compromised or suspicious dependency, what a package started doing, a behavior alert, or dependencies that changed without a release.
---

This skill works through the N|Solid MCP server (`nsolid`). Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names.

The watch learns what each app's packages do from its CPU profiles, and reports a package doing something it never did before in that app, once the app has a history without it.

### 1. List What It Found
- `list_behaviors` (open ones, most severe first), with `app` when the user names one, `kind` (`capability`, `package`, `regression`, `drift`) or `where`, e.g. `severity >= "high"`, `capability == "network"`, `versionChange`.
- Each behavior names the app, the package and its versions, what it `does`, its severity, the modules and functions involved, when it was first and last seen, and how many profiles showed it against how many before did not.
- `versionChange` means it arrived with a new version of the package while earlier versions never did it. That is how a compromised release of a dependency shows at run time, and it weighs a step more.
- `notInScan` compares two things for one package version. Its profiles showed it calling into a built-in module for running programs (`node:child_process`, `node:cluster`) or compiling code (`node:vm`). The scan of its published code found no import of that module. It isn't about an import of the program run or of the code compiled. N|Solid marks it only when the scan read all of that version's code and found no computed import and no `eval`, so neither of those explains it. It weighs a step more too, and the package version fails `observed-not-in-scan` in `app_packages`.
- `compiled` means at least one of the observed calls came from code compiled from a string (`new Function`, `eval`): the shape of an injected payload, which is how a remote code execution runs what it was handed. It doesn't say which of the listed modules and functions those calls were: the others may be ordinary calls, so don't put them all down to generated code. Nor does it say which package compiled that code: the calls count for the nearest package below it on the stack, the one that called it, and another package may have compiled it and handed it over (a callback, an option). It weighs a step more too.

### 2. Judge Each One
- **New capability** (`process`: runs programs; `code`: compiles code; `network`; `threads`; `fs`): is it expected of that package? A logging library that starts spawning processes, or a date library that starts using the network, is suspicious; a database driver using the network is not.
  - `package_calls` with the `app` and `callee` (e.g. `node:child_process`, `node:net`) shows which packages call that built-in, with which version and function, and since when.
  - `compare_release_calls` for the app's release that brought it shows the call against the release before, and the package upgrades that came with it.
  - `find_package` with the package name shows which apps and processes run which versions of it.
  - `list_vulnerabilities` with `where: '"<package>" in packages'` shows whether the version is a known malicious or vulnerable release (`MAL-…` reports are malicious packages).
  - For a `notInScan` behavior, `app_packages` with the `app` shows the version failing `observed-not-in-scan`, and the behavior's `modules` in `list_behaviors` are the ones it was seen using. What can explain it: the app or another package hands it a function from that module (a callback or an option); a loader the scan doesn't follow (such as `module.constructor._load`); or code on disk that isn't the published package's, patched into the image or written at run time. The last is a strong sign. A `drift` behavior backs it only when it is for the same app and the same package version, and the change came before or while this behavior was seen. Drift of that package in another app or deployment doesn't add to it.
  - If that version's checks also include `risk/uses-dynamic-require` or `risk/uses-eval`, they don't explain the mark: the scan changed since the behavior was marked, or the checks are for another of its versions. Confirm the exact version and when it was scanned before drawing anything from them.
  - For a `compiled` behavior, ask whether that package, or one handing it functions, compiles code by design (a template engine, a schema validator or an expression evaluator does) and whether the calls fit what it compiles. An expected compiled call doesn't explain the behavior's other calls: judge each of them on its own. Such packages rarely run programs or reach the network from that code. With `notInScan` or `versionChange` as well, treat it as a likely compromise only while the calls stay unexplained or other evidence backs it: a template engine's new version may read its partials through `node:fs` by design.
- **New package** (running at all for the first time): which dependency brought it in (`get_sbom` with the `app` and `package` gives the chain) and whether that was expected.
- **Regression**: a package taking more of the CPU in a release; `compare_releases` shows the rest of that release. Hand it to `ns-analyze-release`.
- **Drift**: dependency versions that changed with no new release (a rebuilt image of the same version, or a change on disk under a running process). Ask whether the build pins its lockfile; an unexpected change under a running process deserves an incident.

### 3. Recommend
- Suspicious and unexplained: treat it as a possible compromise. Pin or roll back the package to the last version that didn't do it, check the lockfile, and look at the package's recent releases and maintainers. Say how urgent it is from its severity and what it does.
- Explained and expected: say why, and offer to accept it.
- **Accepting:** `accept_behavior` with the `behaviorId` takes it into the app's baseline: the watch won't raise it again for that app, and alerts on it resolve. Only with the user's explicit approval, one behavior at a time. It needs the permission titled "Accepting behaviors" (`nsolid:hide-security-vulnerabilities`, an operator's); without it the tool isn't offered.

### 4. Alerting
- To be told about new ones, `ns-manage-alerts` sets a behavior rule, e.g. `kind == "capability" && severity >= "high"`.

### 5. Present the Report
- `# Behavior Analysis — <app-or-fleet>`
- `## Summary`, `## Findings` (each behavior: package and versions, what it does, since when, how sure), `## Assessment` (suspicious or expected, and why), `## Recommendation`.

### 6. Write the Report to Disk
- Ask the user if they want to save the report to disk.
- If the user confirms, write it as markdown under `.nsolid/reports/`, for example `.nsolid/reports/behaviors-<app>.md`.

## Guardrails
- Sampling only sees code that was on the CPU: a behavior seen in few profiles is weaker evidence. Say how many profiles showed it.
- Never accept a behavior without the user's explicit approval.
- Do not call a package compromised without evidence; say what is unexplained and what would settle it.
