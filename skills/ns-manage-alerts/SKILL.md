---
name: ns-manage-alerts
description: >-
  Defines, reviews, tunes and triages N|Solid alert rules and alerts. Use when the user wants to be alerted or paged on something (CPU, memory, event loop lag, latency, crashes or a crash loop, a process killed or lost, an app that stops reporting, blocked loops, new or known exploited vulnerabilities, a dependency's new behavior or a release regression), asks what alerts exist, which are firing or whether a rule is working, wants to acknowledge or silence an alert or end a silence early, switch a rule off, or wants a noisy rule fixed. Writes rules in N|Solid's expression language and checks what each would have caught before saving it.
---

This skill works through the N|Solid MCP server (`nsolid`). Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names. Saving rules, acknowledging or silencing alerts and ending a silence need the `nsolid:manage-alerts` permission; without it those tools are missing, and the skill can still review and draft.

`list_alert_rules` takes only `tenant` and returns a bare array without a limit or cursor; a name missing from a cut or failed result is unverified, not proof the name is free or the service is uncovered.

## Start a Newly Connected Service's Baseline

When setting up alerts for a newly connected service, call `list_alert_starters`.
It takes no arguments; do not pass `tenant`.
It returns the same starters the web editor offers, each with an id, title,
reason (`why`) and a `spec` in `set_alert_rule`'s terms. Read the current list;
do not keep copies of starter definitions or reconstruct their thresholds.

- Call `list_alert_rules` first. Check both names and coverage: a tenant-wide
  rule may already cover the service. Offer the useful missing starters and
  explain their reasons; do not install the whole list automatically.
- Review each chosen `spec` with the user. Starters are enabled, cover every
  process or app, have no notification channels, and take no diagnostics.
  Agree on the intended coverage and whether to record alerts only or use
  existing channels from `list_alert_channels`.
- For one service, add an app expression in `scope` for metric/event rules.
  For finding/behavior rules, combine the original `where` with the app
  expression using parentheses. Use the expression language's escaped string
  syntax for the app name. Choose an unused rule name for service-specific
  rules; a name already in use replaces the whole rule.
- Preview what it would have caught using step 3 below, and show the final
  spec. Once the user authorizes saving, pass that spec with the selected
  `tenant` to `set_alert_rule`; do not pass the starter's id, title or why.
  Keep each metric's letters, windows, conditions and hold times unless the
  user asks to tune them. Report any warnings from the save.
- Without `set_alert_rule`, review and draft only. The web editor can open a
  selected starter at `/t/{tenant}/alerts/rules/new?starter={id}`. If
  `list_alert_starters` is unavailable on an older server, explain that the
  baseline catalog needs a server update; do not invent replacement starters.

## Defining a Rule

### 1. Turn the Request into a Rule Kind
- **Metric rule**: a measurement crossing a line for a while ("CPU over 80% for 5 minutes", "p99 latency over 500 ms", "heap over 1.5 GB"). `metric.name` (`cpu_percent`, `used_heap_size`, `rss`, `loop_estimated_lag`, `loop_utilization`, `http_server` with `field: "p99"`, …; `list_metrics` lists what the tenant reports, an app's own OpenTelemetry metrics included under their stored names: `orders.created` is `orders_created`), `agg` (default `max`; `rate` for a counter's increase per second; `change` for how much it moved over the window), `condition` over `value` in the metric's unit (`value > 80`, `value > 500ms`, `value > 1.5GiB`), `forMinutes` (how long it must hold), `keepFiringForMinutes`, `groupBy` `agent` (each process) or `app`.
  - **A window:** `windowMinutes` (1 to 1440, default 1) judges a longer stretch. "RSS climbing for an hour" is `rss` with `agg: "change"`, `windowMinutes: 60`, `value > 200MiB`.
  - **A ratio:** `per` names a second metric, and `value` becomes the ratio: `used_heap_size` per `heap_size_limit` with `value > 0.9` is "heap at 90% of its limit".
  - **Latency histograms:** `http_server` and `http_client` take `field` `p50`, `p95`, `p99` or `count` (the requests: `agg: "sum"` for a total, `agg: "rate"` per second). `p95` and `count` come only from the latency histograms N|Solid 6.3.11 and OpenTelemetry's HTTP instrumentation send.
  - **Attributes:** `where` narrows the metric to the points whose attributes match (`attr["http.route"] == "/orders"`); `attributes` makes an alert per attribute value as well as per process or app (`["http.route"]`: one per route, at most 5 keys). `list_metric_attributes` names a metric's keys and values.
  - **Status filters read both status keys:** 5xx is `attr["http.response.status_code"].startsWith("5") || attr["http.status_code"].startsWith("5")`. OpenTelemetry's older HTTP instrumentation (`http.server.duration`) sends `http.status_code` instead of `http.response.status_code`, and replicas of one app can send different keys during a rolling upgrade, so a filter on one key can miss errors. A point that lacks a key doesn't match on it, and a point with both counts once. Next to another condition, put the status filter in parentheses, since `&&` binds tighter than `||`: `attr["http.route"] == "/orders" && (attr["http.response.status_code"].startsWith("5") || attr["http.status_code"].startsWith("5"))`.
  - **A 5xx share:** "5xx share over 5% per route" is `http_server`, `field: "count"`, `agg: "rate"`, `per: "http_server.count"`, the 5xx filter above as `where`, `attributes: ["http.route"]`, `groupBy: "app"` (the default, `agent`, judges each process's routes apart), `value > 0.05`: `where` narrows the requests, not their `per`, except a part joined by `&&` that reads only `attributes` keys (`attr["http.route"] == "/orders"` with `attributes: ["http.route"]` judges `/orders` alone). When the server has no `list_metric_attributes`, or `set_alert_rule` doesn't list `where` and `attributes` under `metric`, the Console is older than these rules: say it needs an update, and don't save the rule without its filter.
  - **Several metrics:** `metric.values` in place of `metric.name` reads up to five metrics, `A` to `E`, each its own way, and the `condition` chains the letters with `&&`, `||`, `!` and parentheses, each letter in its own metric's unit. "CPU over 80% while the loop is saturated" is `values: {A: {name: "cpu_percent", agg: "avg", windowMinutes: 5}, B: {name: "loop_utilization"}}` with `condition: "A > 80 && B > 0.9"`.
    - `agg`, `field`, `windowMinutes`, `per` and `where` go in each value: given beside `values`, they are refused. `attributes` goes beside `values`, once for every letter.
    - The condition must use every letter: each one costs a read on every evaluation.
    - A process or app with no value for a letter (it doesn't report that metric) makes that letter's comparisons false: `A > 80 && B > 0.9` doesn't hold without B, and `A > 80 || B > 0.9` holds on A alone.
    - Letters compare with numbers only. Comparing two letters or doing arithmetic on them (`A > 1.5 * B`, `C / D > 0.85`) isn't supported yet: for a ratio, give one value a `per`.
  - **Silence:** `noData: "fire"` makes a group that reported in the last hour and has gone quiet hold, instead of resolving. "Tell me when checkout stops reporting" is `cpu_percent`, `value < 0` (never true on a value), `noData: "fire"`, `forMinutes: 5`, `groupBy: "app"`, scoped to the app. A process that exited, or was lost, is gone rather than quiet: use an event rule for those.
  - Agents report every 5 s by default. For agents set to report less often than once a minute, make the window at least that long.
- **Event rule**: something that happens ("a process crashes", "the loop blocks over a second"). `event.where` over agent events: `type == "exit" && exitCode != 0`, `exitSignal == "SIGABRT"`, `type == "loop_blocked" && blockedFor > 1s`, `type == "lost"` (a process gone 15 minutes without an exit: SIGKILL, the out-of-memory killer, its host lost; the alert comes 15 minutes after it was last heard from). `resolveAfterMinutes` closes it after a quiet spell. `count` with `withinMinutes` fires only once that many matching events of a group came within the window ("3 exits in 10 minutes": `count: 3`, `withinMinutes: 10`); until then it is pending.
- **Finding rule**: new vulnerability findings. `finding.where`, e.g. `severity >= "high" && evidence >= "loaded"`, `knownExploited` (CISA lists its CVE as exploited in the wild), `kind == "malicious"`, `kind == "end-of-life"`, `"express" in via`, or `vex == "none"` for findings nobody has judged yet. Only findings that open after the rule is saved alert.
  - A finding the tenant stated doesn't affect the app (not affected, a false positive, fixed in place), or an accepted risk, never alerts. An alert open when such a statement is made resolves, and its summary says who made it and why. A finding that needs review (an accepted risk's review date came, or a statement made on one version met another) alerts again.
- **Behavior rule**: a dependency doing something new, a release regression, or dependency drift. `behavior.where`, e.g. `kind == "capability" && severity >= "high"`, `kind == "regression" && severity >= "medium"`, `kind == "drift" && severity >= "high"`, `versionChange`.
- `expression_help` (contexts `agent`, `event`, `finding`, `behavior`; it takes no `tenant`) lists every field when the request needs one this skill doesn't name.

### 2. Scope It
- `scope` limits metric and event rules to some processes, as an agent expression: `app == "checkout"`, `"canary" in tags`, `hostname.endsWith(".prod")`. Finding and behavior rules take no scope: put `app == "…"` in their `where`.
- Check the scope matches what the user means: `find_agents` with the same expression as `where` lists the processes it covers.

### 3. Check What It Would Have Caught
Before saving, show the user what the rule would have done:
- **Metric rule:** `query_metric` with the same metric, `agg`, `field`, the rule's `scope` as `app` or `where`, the rule's `where` as `attributesWhere`, its `attributes` and `groupBy` (`agent` when the rule leaves it out), and `from: "-24h"` (or `-7d`). Say how often and for how long the series crossed the line, and whether `forMinutes` would have held it back. A rule that would have fired all day is noise; one that never would have may be too loose. `query_metric` can read lower than the rule for a latency percentile (it pools a step's requests, while the rule judges each export) and for a short burst (a wider bucket, such as the ratio preview's below, can average it away). For `change`, compare each window's start and end. With `values`, query each letter the way its value reads it, and say how often they crossed their lines together (for `&&`) or either did (for `||`).
  - **A ratio (`per`)** takes two queries, divided group by group and bucket by bucket. The first reads the metric as above, with the rule's whole `where` as `attributesWhere`. The second reads the total, the `per` metric (`per: "http_server.count"` is `metric: "http_server"`, `field: "count"`). Keep the same `app` or `where`, `agg`, `attributes`, `groupBy`, `from`, `to` and `step` in both, with `from` and `to` as fixed times, and a `step` that gives at most 40 buckets (`"1h"` for 24 hours, `"6h"` for 7 days): `query_metric` averages a longer series down to 40 points or fewer, and the two queries' buckets no longer line up.
  - The status filter (`attr["http.response.status_code"].startsWith("5") || attr["http.status_code"].startsWith("5")`) goes in the first query only, both keys of it: left in the total, every share reads 100%. The total's `attributesWhere` keeps only the `&&` parts of the rule's `where` that read only `attributes` keys, and is left out when there are none. With `attributes: ["http.route"]`, a `where` of `attr["http.route"] == "/orders" && (…the status filter…)` leaves `attr["http.route"] == "/orders"` for the total: the parentheses are one part, dropped whole.
  - With a `where`, a group or bucket that is in the total and not in the first query is 0, not missing data. Each query returns its 10 highest series by default: when `omittedSeries` shows in either, raise `maxSeries` (at most 50) or narrow both the same way before comparing, since a group cut from a result isn't 0.
- **Event rule:** `list_events` with the same `where` (and the scope's app) over the last day or week: how many events would have fired it, from how many processes. With `count`, `event_histogram` with the same filters and `step` set to the window (`"10m"`) shows whether that many ever came within one.
- **Finding rule:** `list_vulnerabilities` with the same `where`: what is open now. These would not alert (only new ones do), but they show the rule matches what the user expects.
- **Behavior rule:** `list_behaviors` with the same `where`.
- Adjust the threshold, hold time or scope with the user until the picture is right.

### 4. Pick Channels and Diagnostics
- `list_alert_channels` names the channels (Slack, Teams, PagerDuty, webhooks). Use the names the user wants; if there is no fitting channel, say that someone who manages integrations adds one in the web UI. A rule with no channel still records alerts.
- Webhook channels: each delivery carries `x-nsolid-event`, `x-nsolid-idempotency-key` (deliveries are at least once: deduplicate on it), `x-nsolid-timestamp` and, with a signing secret, `x-nsolid-signature` (`v1=` and the hex HMAC-SHA256 of `<timestamp>.<body>`), with the user agent `nsolid-alerts/1`. Receivers verify against the raw body and refuse old timestamps.
- `severity`: `info`, `warning` (default) or `critical`.
- `diagnose` makes a firing process capture evidence: `profile` (CPU), `heap_sampling` or `snapshot` (pauses the process). Only rules grouped by `agent` take one: an app's alert is about no one process. A small hourly budget per app (`diagnosePerAppPerHour`, default 2) keeps an incident from profiling the whole fleet; `diagnoseDurationMs` (default 10000) sets how long a profile or sampling runs. Suggest `profile` for CPU and latency rules and `heap_sampling` for memory rules; `snapshot` only when the user asks. A process that profiles continuously isn't asked for a `profile`: the alert keeps its continuous profiles instead.

### 5. Save
- Show the rule as you'll save it (name, kind, condition, scope, channels, diagnostics), and save it with `set_alert_rule` once the user agrees. A name that exists is replaced whole: check `list_alert_rules` first, say so when the user is changing a rule rather than adding one, and pass back every field it shows (they are in `set_alert_rule`'s terms), changing only what the user asked. `enabled` left out keeps the rule's state; a new rule is on.
- Arguments are checked strictly: a misspelled or unknown key is refused with its name. Fix it rather than dropping it.
- A channel that doesn't exist is refused. The saved rule comes back with `warnings`, such as a metric no process reported in the last 7 days (a misspelled name, or an app that hasn't started) or a disabled channel: tell the user.
- Names use letters, digits, `.`, `_` and `-`: `checkout-p99-latency`.

## Reviewing and Tuning
- `list_alert_rules` lists rules with their condition, scope, channels, diagnostics and `health`, which tells a quiet rule from a broken one:
  - `ok`, with what the last check saw: the groups with a value and how many held (`groups`, `holding`), or for an event rule when an event last came and last matched (`checkedAt`, `matchedAt`);
  - `no-data`: no process in scope reports the metric (a misspelled name, an empty scope);
  - `failing`: its last check failed, and `lastError` says why;
  - `stale`: rules haven't been checked for 3 minutes; `waiting`: just saved; `off`: switched off.
- A noisy rule: `list_alerts` with `rule` shows how often it fired; `query_metric` over the rule's window shows the pattern (a threshold under normal peaks, a hold time shorter than the spikes). Propose the change, preview it as in step 3, and save it with the same name.
- A rule that never fires when it should: check its `health` first, then compare its condition and scope with the metric or events at the time it should have fired.
- Did the notifications go out: `list_alert_deliveries` (`status: "dead"` for deliveries that stopped without confirmed success) shows each delivery's attempts and last error (`lastError`). A delivery whose recorded reason says it was intentionally not sent (for example, its firing reached no one or the destination changed) is expected: report it as not sent on purpose, not as a failure. For any other, report its last error as recorded.
- To stop a rule for a while, `set_alert_rule_enabled` with `enabled: false` switches it off and keeps it (its open alerts resolve). `delete_alert_rule` deletes it and its alerts, only when the user asks for that. Its firing alerts resolve; whether the close is sent to anyone is separate and follows the delivery rules under Triage.

## Triage
- `list_alerts` (firing first; `state: "firing"` for only those) shows each alert's rule, what it is about, the value, and whether someone acknowledged or silenced it. An alert of a rule on several metrics has no `value`: its summary gives each letter's (`A cpu_percent avg over 5m is 92.1, B loop_utilization max is 0.95`).
- `get_alert` with the `fingerprint`: the event or value that fired it (each letter's in `evidence.values`), the diagnostic its rule took (an `assetId`: read it with `profile_hotspots` or `heap_summary`), the continuous profiles kept from around it, its history and its notifications.
- Hand the investigation to the skill that fits: `ns-cpu-spike-analysis`, `ns-memory-spike-analysis`, `ns-analyze-event`, `ns-analyze-vulnerabilities` or `ns-analyze-behaviors`.
- `ack_alert` marks it acknowledged until it fires again; `silence_alert` with `minutes` suppresses new firing notifications during the silence (it still changes state). Resolutions for silenced alerts are a beta, off by default. Only where it is turned on does a firing recorded as having reached a destination before the silence still send that destination its resolve, if the destination is unchanged and still on the rule when it resolves (for deletion, check just before the rule was removed). For these beta resolves, a firing with no delivery record (such as one from before deliveries were recorded) gets none, so don't treat it as notified. If you can't confirm whether the beta is on, explain both cases instead of guessing. Acknowledge or silence only when the user asks.
- `unsilence_alert` ends a silence early, only when the user asks. Read `get_alert` first for who silenced it (`silencedBy`) and until when (`silencedUntil`): none, or a time already past, means there is no silence to end, so say so instead. If `get_alert` is refused, say the silence's details are unavailable, and still get the same go-ahead. Confirm before ending it unless the user already explicitly asked to end that alert's silence. Ending a silence sends no notification right away and doesn't change the alert's state. With that beta on, a firing that began while silenced sends no resolve, even after the silence ends. The beta-on exception is a firing from a worker that did not yet record silenced firings: once the silence ends, its resolve may still go to all enabled channels, so don't promise silence if you can't confirm which behavior applies. With it off, no resolve notification is queued while silenced; after unsilencing, normal resolve delivery may resume, though not immediately and not guaranteed. Tell the user that later firings may notify the rule’s enabled channels, PagerDuty included. The firing already under way may also send a resolve when it ends, if eligible under the resolution rules above.

## Present the Result
- For a new or changed rule: the rule as saved, what it would have caught (step 3), and where it notifies.
- For triage: what is firing, since when, what the evidence shows, and the next step.

## Guardrails
- Never save, change, switch off, delete, acknowledge, silence or end a silence without the user's say-so. Show the rule first when creating or changing one; ending a silence the user explicitly asked to end needs no rule shown and no second confirmation.
- Never add `diagnose: "snapshot"` unasked: it pauses the application.
- Do not invent channels: use only names `list_alert_channels` returned.
- A rule on blocked loops shorter than the agents report makes N|Solid lower the `blockedLoopThreshold` of the processes in its scope to match (of every process, when the scope is on packages); mention it when saving one.
