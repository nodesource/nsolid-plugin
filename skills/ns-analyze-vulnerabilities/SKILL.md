---
name: ns-analyze-vulnerabilities
description: >-
  Analyzes live runtime vulnerabilities in the packages connected N|Solid Node.js processes run, from N|Solid. Use when the user wants to know which CVEs are actually present in running apps, active exploitable/live vulnerabilities, malicious packages, zero-day exposure, supply-chain risk in production, Node.js runtime advisories, production package risk, or to review, make or withdraw a VEX judgment on a live finding. For static npm-audit-style project dependency scans, use ns-audit-dependencies instead.
---

This skill reads vulnerability findings through the N|Solid MCP server (`nsolid`) and can make or withdraw a VEX statement after the person's explicit confirmation. Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names (production and staging are usually separate tenants).

### 1. High-Level Overview
- Call `list_vulnerabilities`: open findings, most severe first. Each names its advisory (GHSA, a malicious-package report MAL, or a Node.js core advisory NODE-CORE), the app, severity, the vulnerable packages with the version that fixes them, the app's own dependencies that bring each in (`via`), and the runtime evidence: `installed`, `loaded` (required by the app) or `running` (seen in CPU profiles). A finding whose CVE CISA lists as exploited in the wild carries `knownExploited`: the CVE, when CISA listed it, its remediation due date, and whether ransomware campaigns use it.
- The list leaves out findings the tenant has stated don't affect their app (VEX statements: not affected, a false positive, fixed in place). `vex` says what was stated about the others: `accepted_risk` (affected and not being fixed now, until a review date), `under_investigation`, or `needs_review`, with `vexReview` saying why (an accepted risk's review date has come, or a statement made on one version met another).
- Narrow large fleets with `app`, `severity` (at least), or `where`, e.g. `severity >= "high" && evidence >= "loaded"`, `knownExploited`, or `vex == "none"` for findings nobody has judged yet (`expression_help` with context `finding` lists the fields; it takes no `tenant`).
- `list_vulnerabilities` returns a bare list of at most `limit` findings (default 50, maximum 200), with no `truncated` or coverage field; a result that fills its limit or carries a cut notice is partial, so report the findings shown without treating omitted findings as absent, calling an app clear or ranking apps from incomplete coverage.
- Summarize which app has the most critical issues, when coverage supports the ranking. Lead with malicious packages (MAL-…) when there are any, then known exploited findings in loaded or running code: attackers use those now, whatever their severity.
- Report accepted risks and findings under investigation apart from the ones nobody has judged, with who accepted each and its review date. A finding that `needs_review` belongs with the open ones: its statement no longer holds.
- Before saying an app has nothing to fix, `vulnerability_data` (it takes no `tenant`) shows whether the advisory data is current: when the OSV mirror and CISA's catalog were last checked, and any sync error. Say so when it is stale. Current data alone doesn't make the all-clear: it also needs the app's complete list, as above.
- For the Node.js runtime itself, `list_runtimes` gives each Node.js version in use: its core advisories, the release that fixes them, and whether its line is at or near end of life.

### 2. Detail Per App
- For one advisory, call `get_vulnerability`: its details and references, every app it was found in, and each installed copy — where it is installed, whether it was loaded, the processes that have it, and the shortest chain from the app's own dependency down to it. The first package in a chain is the one to upgrade or replace. Each app's finding carries its `vex`: the statements in force on its packages, with who made each, when, the status and reason, and an accepted risk's review date.
- For one package, `get_sbom` with the `app` and `package` gives every installed copy and why it is there; `find_package` shows which processes and apps run which versions of it.
- For who judged a finding and how that changed, `list_vulnerability_statements` takes its advisory id or alias and optional `app`. It returns newest-first history, including superseded judgments and withdrawals (`status: null`), with actor, time, note, functions and `madeOn` evidence. Pass `nextCursor` back as `cursor` for another page (`limit` defaults to 25, at most 500). An oversized page is refused whole: retry the same request and cursor with a lower `limit`, or use authorized REST access if `limit: 1` still fails. Use `get_vulnerability` for what is in force now; history alone is not current state. If history is unavailable or denied, say so rather than inferring that none exists.

### 3. When It Was First Seen
- Each finding's `openedAt` is when N|Solid first matched it in that app. A finding resolves when the vulnerable version goes, and reopens if it comes back.

### 4. Propose and Implement
- When evidence supports a VEX judgment rather than an upgrade, read `get_vulnerability` and draft the status, justification, note, functions, action and review date as appropriate. A missing CPU sample does not prove the code never runs.
- Use the finding's canonical advisory id from the read result for confirmation and the mutation call; show the supplied alias too when relevant. If an alias names several findings, ask which canonical advisory the person means before proceeding. The API still matches aliases even for a canonical id: if the read results leave overlapping identities or the intended finding ambiguous, stop and clarify before writing.
- `set_vulnerability_statement` records that judgment and `withdraw_vulnerability_statement` withdraws it. They need **Triage security findings** on the chosen tenant and are never for NodeSource support on a customer's tenant. If unavailable or refused, explain the missing capability or permission; do not bypass it with an API script. A person with the permission can use **Mark as…** on the Security page.
- Before either action, show the person the exact tenant, app, advisory and package scope. For a judgment show all its proposed fields; for a withdrawal show the current statement, who made it and the effect on counts and alerts. Without `package`, the operation affects every applicable package at execution time; name one to limit it. Ask for confirmation of that exact operation. Analysis, a report request or approval of a different judgment is not confirmation. Decline, cancellation or no answer means no mutation call.
- Only after approval, call the chosen tool with those arguments and `confirmed: true`. This flag is the client's assertion, not proof of a human click or a permission grant. A changed target, scope or judgment needs a new confirmation. The client must actually collect the person's response in its UI or conversation; do not claim the server verified that response.
- After success, report the returned finding and statements and verify with `get_vulnerability` (the default list omits settled findings). A withdrawal adds history with `status: null`, not a deletion. After timeout, cancellation or a broken connection, read current state and history before proposing another action; do not automatically retry or assume failure. Repeating a judgment adds history; withdrawing with none in force returns 404.
- When the remedy is an upgrade, locate the target `package.json` in the user's workspace.
- Propose an update to a patched version: of the vulnerable package when the app depends on it directly, otherwise of the dependency at the top of its chain.
- Wait for user approval if the update represents a major breaking change. Otherwise, implement the fix.

### 5. Verify
- After an upgrade, use `get_vulnerability` for the known advisory to check whether the vulnerable version is still present, including in findings with an earlier settled VEX judgment. Absence from the default `list_vulnerabilities` does not prove remediation: that list hides settled judgments.
- After a VEX action, verify the judgment with `get_vulnerability` and its `vex.state`. A judgment that hides the finding from the default list does not prove the vulnerable code was removed or the finding resolved; report the judgment separately from remediation.
- N|Solid reads each process's packages when it connects and every 6 hours, so a fix shows once the new version is deployed and running. If results do not change, say that verification needs the redeploy; `refresh_agent` with `what: "packages"` asks a running process for its packages now, when the token may act.

### 6. Present a Report
- Emit the analysis directly in chat as markdown:
  - `# Runtime Vulnerability Analysis — <appName-or-fleet>`
  - `## Summary`
  - `## Evidence`
  - `## Findings`
  - `## Remediation Plan`
  - `## Verification`
- Ground every CVE, package, version, and severity in `list_vulnerabilities`, `get_vulnerability`, `get_sbom`, or provided evidence.

### 7. Write the Report to Disk
- Ask the user if they want to save the report to disk.
- If the user confirms, write the final report as a markdown file (`.md`) under `.nsolid/assets/` — for example `.nsolid/assets/runtime-vulnerability-analysis-<appName>.md`.

## Guardrails
- NEVER suggest bumping a major version without explicitly warning the user about potential breaking changes.
- ALWAYS base your analysis on the actual output from the N|Solid tools.
- A malicious package is critical whatever else is true: say so first, and recommend removing it, not upgrading it.
- A known exploited vulnerability in loaded code comes before a higher-severity one that no one is known to exploit.
- An accepted risk isn't fixed: say who accepted it and when it is to be looked at again, never that the app is safe from it.
- Only analyze the application requested, or the one with the most severe findings if none is specified.
