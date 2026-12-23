---
name: ns-analyze-tracing
description: >-
  Analyzes N|Solid/OpenTelemetry tracing evidence from N|Solid for request latency, HTTP errors, and service dependencies. Use when the user asks about slow endpoints, API timeouts, distributed traces/spans, N+1 queries, await chains, microservice latency, cascading failures, or trace IDs. Query N|Solid only when no trace data was provided.
---

This skill reads traces through the N|Solid MCP server (`nsolid`). Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names.

### 1. Use Provided Trace Data First
- Treat the prompt as primary evidence. Parse any provided trace ID, span list, app name, endpoint name, status code, duration, or error stack before calling tools.
- If the user supplied a trace tree/export or any other host-provided trace data, treat it as authoritative: map that hierarchy directly and **do not fall through to live enrichment**, not even `get_trace` when the export includes its trace ID (steps 2–5 are only for when no sufficient host data is present).
- If the user supplied only a trace ID, call `get_trace` with it: the services and who called whom (with counts, times from the caller's side, failures, and the databases, outside hosts and DNS they called), then every span as a tree with durations, services and errors.
- If `get_trace` says the trace was not found (it aged out or the ID is wrong) or returns another error, say the trace could not be read and ask the user for the trace data or a different trace ID.

### 2. Discover Services Only When Needed
- **Skip this step if sufficient host-provided trace data is present**, or when the user names the service or app.
- Call `list_apps` for the app names. A span's `service` is its app's name. An app missing from an omitted or truncated answer is not proven absent: pass the named app straight to the tools that take it, or ask the user for its exact name.
- The N|Solid server doesn't collect AWS Lambda functions; if the user asks about a serverless function, say so.

### 3. Find Slow Requests Only If No Trace Was Supplied
- Call `search_spans` with `rootOnly: true` (one span per request), `order: "slowest"`, the `service`, and `from`/`to` (default the last hour). That finds requests where they enter. A service behind another (an API a frontend calls) starts no traces, so `rootOnly` finds nothing for it: use `where: 'kind == "server"'` instead, one server span per request it handled.
- Narrow by duration with `minDurationMs`, or a range with `where`, e.g. `duration > 1s && duration < 5s`. Narrow by endpoint with `name` where spans name their route, as OpenTelemetry SDKs do (`where: 'name.startsWith("GET /api")'`). N|Solid names its HTTP spans by method only (`HTTP GET`), with the URL in an attribute: narrow those with `where: 'attr["http.url"].contains("/api/orders")'`.
- `query_metric` with `metric: "http_server"` (the p99 by default), the service as `app`, `groupBy: "app"` and the same `from`/`to` as the span search shows how latency moved over time. With `attributes: ["http.route"]` as well it is one series per route, and `attributesWhere: 'attr["http.route"] == "/orders"'` keeps one route (`list_metric_attributes` with the same `app` and `from`/`to` names the routes). `query_metric_heatmap` with the same `attributesWhere`, `app` and `from`/`to` (without `app`, it adds up every process in the tenant) shows where the requests' durations fell in each time step: a slow group of requests shows up there even when the p99 hides it.
- When these per-route reads give nothing, find out which of these it is before reporting it:
  - **The Console is older than these reads:** `list_metric_attributes` or `query_metric_heatmap` isn't among the server's tools, or `query_metric` doesn't list `attributes` and `attributesWhere` or refuses them as unrecognized keys. This says nothing about the app's telemetry: say the Console needs an update for per-route metrics, and use `query_metric` without those arguments and `span_histogram` instead.
  - **The app sends no latency histograms:** the tools answer, but `list_metric_attributes` returns no `attributes` for `http_server`, while `query_metric` without `attributes` and `attributesWhere` has a series. Only the latency histograms N|Solid 6.3.11 and OpenTelemetry's HTTP instrumentation send have attributes; N|Solid's latency summaries have none. Say per-route latency isn't reported, not that there was no traffic.
  - **Nothing matched:** `list_metric_attributes` returns keys, but the filtered read has no series. Check the key and value in the filter against that list; when they are right, no request matched in that range among the processes that send histograms.
- `span_histogram` with the same filters as `search_spans` (but no `order` or `limit`, which it doesn't take) gives, per time bucket, the requests, how many failed, and their p50 and p99: when a slowdown or a wave of errors started, for one endpoint.

### 4. Find Failing Endpoints Only If No Trace Was Supplied
- Call `search_spans` with `where: 'attr["http.status_code"].startsWith("5")'` for HTTP server errors, or `status: "error"` for spans that recorded an error, with the `service` and time range.
- For each route's server errors per second, call `query_metric` with `metric: "http_server"`, `field: "count"`, `agg: "rate"`, `app: "<service>"` (the service you are investigating), the investigation's `from`/`to` (left out, it reads the last hour), `groupBy: "app"`, `attributes: ["http.route"]` and `attributesWhere: 'attr["http.response.status_code"].startsWith("5") || attr["http.status_code"].startsWith("5")'`. Keep both status keys: OpenTelemetry's older HTTP instrumentation (`http.server.duration`) sends `http.status_code`, and replicas of one app can send different keys during a rolling upgrade; a request is counted once either way. To keep one route as well, put the status filter in parentheses: `attr["http.route"] == "/orders" && (… || …)`. Keep both `app` and `groupBy: "app"`: without `app`, other apps' routes come back too, and without `groupBy` each route is split into one series per process. `omittedSeries` in the answer means routes were left out: raise `maxSeries` (10 by default, at most 50). It also works for apps that don't trace, as long as they send the latency histograms N|Solid 6.3.11 and OpenTelemetry's HTTP instrumentation send. When it returns no series or is refused, step 3 tells an older Console, missing histograms and no matching requests apart.

### 5. Check Coverage Before Claiming Absence
- **Skip this step if sufficient host-provided trace data is present.**
- Spans exist only while an app's agents trace (`tracingEnabled`, in each agent's configuration from `get_agent`). Turning tracing on is a configuration change: suggest it, don't make it unasked.
- Zero spans under a filter don't prove an app has no tracing (an app whose requests take 200 ms returns nothing under `duration > 1s`). Before saying an app has no traces, query it alone (`service`) with the same time range and no other filters. Only an empty unfiltered result justifies "no tracing in this range"; if it returns spans, report that tracing exists but none matched the filters.

### 6. Triage the Trace
- Call `get_trace` with the slowest or failing request's `traceId`.
- The calls between services show where the time went from each caller's side, and which calls failed. The span tree shows parent and child spans: a slow parent with one slow child, sequential awaits that could run in parallel, the same query repeated (N+1), or a slow outside host.
- A long tree stops and ends with `… N more spans`: it lists the first part of the trace, not all of it. The header (duration, span and error counts) and the calls between services still cover every span, so read totals and the slow calls from them, and say the tree is partial. If the header says `(truncated)`, the trace has more spans than the server returns, and even the header covers only part of it.
- If `get_trace` returns an error, stay with the `search_spans` evidence and say the span tree was not available.
- Compare each client span with the server span it called. When the client waited much longer than the server worked (229 ms against 21 ms, say), the time went in the caller, most often its blocked event loop: `event_stacks` with the caller's `app` shows where its loop blocked.
- To see what each span did, call `get_trace` again with `attributes: true`, or `attributeKeys` for just the ones you need (`["http.route", "db.query.text", "db.statement", "http.status_code"]`): the repeated query of an N+1 shows in its `db.query.text` (`db.statement` from older instrumentations), and each failing span shows its error message.
- `search_logs` with the `traceId` gives the logs written during that request.

### 7. Propose Architectural Fixes
- Once you identify a bottleneck, explain the strongest supported cause.
- Propose topological changes like adding Redis caching, parallelizing independent `Promise.all` requests, batching repeated queries, or using message queues.

### 8. Present a Report
- Emit the analysis directly in chat as markdown:
  - `# Tracing Analysis — <service/app/endpoint>`
  - `## Summary`
  - `## Evidence`
  - `## Findings`
  - `## Recommendations`
  - `## Validation Plan` when a fix is proposed
  - `## What would have prevented this`, when the finding is slow or hanging requests: the output of the bundled script, as it is (use the absolute path of the directory where you read this SKILL.md), with the symptom that fits:
    ```
    node "<skill-dir>/checklist-prevention.cjs" <symptom> --app "<app>" --tenant "<tenant>"
    ```
    - `slow-response-times-under-load`: latency that degrades under real concurrent load.
    - `high-p99-latency-with-low-average-cpu`: the slowest requests are slow while the process's average CPU stays low.
    - `requests-hanging-or-timing-out`: requests hang or time out with no clear error.

    `--app` is the app where the time went, the slow span's `service`. The script shows the latest audit's verdicts only when that audit is the app's: the app it recorded from N|Solid, or else the one app the repository named at the commit the audit recorded (its `nsolid.mappedApp` VS Code setting, else `package.json`'s `nsolid.app` or `NSOLID_APP` in its env or compose files, else `package.json`'s `name`), never the app the checkout names now. When those files had uncommitted changes as the audit ran, or it didn't record which files had, that commit may not name the app it saw, so no verdicts show. Names compare exactly, so pass the app as N|Solid names it. `--tenant` is the tenant you passed to N|Solid's tools, by id (when you used the default, `list_tenants` gives its id). The audit's live results count only when it ran them against that tenant: otherwise each verdict is the source check's, which judges the code and so holds for any tenant. When the app's repository is checked out somewhere other than this workspace, point `--repo` at it. Otherwise it lists the items without verdicts and says why. Leave the section out for an error-only finding, or if the script fails.
- Ground every claim in supplied trace data or N|Solid's spans and traces. State when the span tree covered only part of the trace.

### 9. Write the Report to Disk
- Ask the user if they want to save the report to disk.
- If the user confirms, write the final report as a markdown file (`.md`) under `.nsolid/assets/` — for example `.nsolid/assets/tracing-analysis-<appName-or-endpoint>.md`.

### 10. Validate (only if the user deployed a fix)
- If the user deployed one of the proposed fixes, re-run `search_spans` with the same filters used in step 3 on the affected endpoint, over a time range after the deployment.
- Compare the post-deployment durations against the pre-fix baseline you recorded. State the delta explicitly (e.g. "the slowest requests dropped from 1200 ms to 80 ms").
- Do not run this step unless the user reports a deployment — it is not a background check.

## Guardrails
- Do not search randomly; narrow with duration, status or the endpoint first.
- A slow top-level span may be caused by a slow child span: confirm it in the trace tree before asserting it.
- When the span tree ends with `… N more spans` or the header says `(truncated)`, the tree is partial: report the repeated spans it shows, never a critical path read from it alone.
- Filter out expected long-polling or WebSocket connections when hunting for latency regressions.
