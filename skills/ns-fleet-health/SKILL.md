---
name: ns-fleet-health
description: >-
  Gives a health check of the Node.js processes N|Solid watches: what is hot or growing, what is crashing or blocking its event loop, what is alerting, and new vulnerabilities, risky Node.js versions and suspicious dependency behavior. Use when the user asks how production (or an app) is doing, what needs attention, for a daily or weekly briefing, or to find processes matching a condition such as "high memory on Node 20".
---

This skill reads N|Solid through its MCP server (`nsolid`). Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and check each tenant the user cares about (production and staging are usually separate tenants).

### 1. Scope
- The whole tenant by default, or the app the user names. `list_apps` with `seenSince: "-1d"` lists the apps seen in the last day (50 by default, at most 200 with `limit`), with their processes by status and the app, N|Solid and Node.js versions in use. Without `seenSince`, it looks back 7 days.

### Bounded Lists
- Read `total`, `returned`, `truncated`, `more`, `totalAtLeast`, `appsOmitted`, any `outputCut` notice and every cut notice in the content blocks before drawing conclusions. `more: true` means the entries are a sample, not the whole set; `totalAtLeast` is a lower bound, not a total. List results stay within 20,000 serialized UTF-8 bytes, so fewer entries may fit than the requested limit. An omitted app or process is not proof that it is absent or healthy; say when the briefing covers only part of the tenant.
- Narrow with arguments the tool takes. `list_apps` has no app filter or cursor; for a named app, use the app-scoped calls below. Full lists that cannot be narrowed through MCP need the Console or REST API. Cursor-paginated lists refuse an oversized page whole: retry the same request and cursor with a lower `limit`; if limit 1 still fails, read that record through REST.

### 2. Gather the Picture
Run what fits the question; for a full briefing, all of it:
- **Hot processes:** `fleet_snapshot` with `sort: "cpu_percent"`, then `sort: "used_heap_size"` and `sort: "loop_estimated_lag"` (limit 5 each; add `where: 'app == "<app>"'` for one app). Note anything far from its peers.
- **Growing memory:** `query_metric` with `metric: "used_heap_size"`, `groupBy: "app"` and `from: "-24h"`: a series that only climbs needs a look (`ns-memory-spike-analysis`).
- **Latency:** `query_metric` with `metric: "http_server"` (the p99) and `groupBy: "app"`. For a slow app, keep `groupBy: "app"` and the time range, and add `attributes: ["http.route"]` and that `app` for one series per route of it (without `app`, every app's routes share the 10 series `maxSeries` allows). The same call with `field: "count"`, `agg: "rate"` and `attributesWhere: 'attr["http.response.status_code"].startsWith("5") || attr["http.status_code"].startsWith("5")'` gives each route's server errors per second. Keep both status keys: OpenTelemetry's older HTTP instrumentation (`http.server.duration`) sends `http.status_code`, and replicas of one app can send different keys during a rolling upgrade; a request is counted once either way. `list_metric_attributes` (with the same `app` and time range) lists the keys and values a metric was stored with. Only the latency histograms N|Solid 6.3.11 and OpenTelemetry's HTTP instrumentation send have attributes, so with `attributes` or `attributesWhere`, a process that reports only N|Solid's latency summaries has no series. That is not the same as no traffic. When `list_metric_attributes` isn't among the server's tools, or `query_metric` doesn't list `attributes` or refuses it as an unrecognized key, the Console is older than these reads: say it needs an update for latency by route, not that the app lacks the telemetry.
- **Crashes and restarts:** `list_ended_processes` with `byApp: true` and `from: "-24h"` (25 apps by default): how many processes of each app ended and how the latest did, lost ones (gone without an exit: killed, or the host lost) included. In `byApp` mode, beyond `tenant` and `byApp`, it takes only `from`, `to` and `limit`; `app`, `host` and `ending` are refused, so for one app pass `app` without `byApp`. `truncated` or `totalAtLeast` means some apps were left out, so an app missing from the list isn't zero. `event_stacks` with `type: "exit"` groups exits by error; `event_histogram` with `types: ["exit", "lost"]` shows when they came.
- **Blocked event loops:** `event_stacks` (default `loop_blocked`) over the last day: where loops blocked, how often and how long.
- **Alerts:** `list_alerts` with `state: "firing"`. `list_alert_rules` shows each rule's `health`: a rule that is `no-data`, `failing` or `stale` protects nothing, so name it under Needs attention.
- **Vulnerabilities:** `list_vulnerabilities` with `severity: "high"` (and `where: 'evidence >= "loaded"'` for the ones whose code is in use); malicious packages first, then findings marked `knownExploited` (CISA lists them as exploited in the wild), whatever their severity: `where: "knownExploited"`. The list leaves out findings stated not to affect their app. Mention accepted risks (`vex: "accepted_risk"`) apart, as known; a finding whose `vex` is `needs_review` goes under Needs attention. `list_vulnerabilities` returns a bare list of at most `limit` findings (default 50, maximum 200), with no `truncated` or coverage field; a result that fills its limit or carries a cut notice is partial, so report the findings shown without treating omitted findings as absent or calling an app clear.
- **Node.js runtimes:** `list_runtimes`: versions at or near end of life, and core advisories with the release that fixes them (`upgradeTo`). Each version names at most 20 apps, and `appsOmitted` counts the rest: an app it doesn't name may still run that version.
- **New behaviors:** `list_behaviors`: dependencies doing something new, release regressions and drift.
- **Agent credentials** (admins, on request): the web UI's Connect agents page, or `GET /v1/tenants/<tenant>/ingest-tokens`, shows ingest tokens due for rotation (`rotationDueAt`) and rotated ones still in use; rotation is covered in `ns-configure-agents`.
- **How the team uses N|Solid** (admins, on request): the web UI's Activity page, or `GET /v1/tenants/<tenant>/activity?by=area|tool|clientName|person`, shows which features, pages and AI assistants and tools people use; `ns-activity-report` writes it as a page to share. It is off where N|Solid hasn't enabled it for the tenant.
- **Custom conditions:** `fleet_snapshot` takes an expression mixing metrics and what a process is, e.g. `rss > 1GiB && nodeVersion < "22"`, `cpu_percent > 80 && "canary" in tags`. `expression_help` with context `fleet` lists the fields (it takes no `tenant`). `save_view` keeps a useful expression under a name for people and tools (with the user's agreement).

### 3. Prioritize
- Order by impact: crashes and firing critical alerts, then malicious or loaded high-severity vulnerabilities and end-of-life runtimes, then resource and latency outliers, then the rest.
- Say plainly when everything looks fine, and name any check whose list was partial: it can't support "fine".

### 4. Present the Briefing
- `# Fleet Health — <tenant or app> — <date>`
- `## Needs attention`: each item with its evidence and the skill to follow up with (`ns-cpu-spike-analysis`, `ns-memory-spike-analysis`, `ns-analyze-event`, `ns-analyze-vulnerabilities`, `ns-analyze-behaviors`, `ns-analyze-release`, `ns-node-upgrade`, `ns-manage-alerts`).
- `## Watching`: smaller signals.
- `## Healthy`: what was checked and found fine, briefly.
- Ground every claim in a tool's output, with the numbers.

### 5. Write the Briefing to Disk
- Ask the user if they want to save it.
- If the user confirms, write it as markdown under `.nsolid/reports/`, for example `.nsolid/reports/fleet-health-<date>.md`.

## Guardrails
- Read only, but for one thing: saving a useful expression as a view (`save_view`), and only with the user's agreement. Captures, acknowledgements and configuration changes belong to the follow-up skills, with the user's agreement.
- Keep tool calls bounded: small limits, the last day by default.
