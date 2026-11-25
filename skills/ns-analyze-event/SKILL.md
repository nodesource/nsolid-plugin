---
name: ns-analyze-event
description: >-
  Investigates an existing N|Solid event or N|Solid alert and correlates the relevant evidence from N|Solid. Use when the user provides or references an event or alert such as a blocked event loop, a process exit or crash, an uncaught exception, a new vulnerability, a new package behavior, a stack trace, or span data. Also use when the user asks why an agent dropped, disconnected or reconnected, even without a specific event or alert. Routes follow-up to CPU, memory, vulnerability, or tracing workflows when needed.
---

This skill reads N|Solid data through the N|Solid MCP server (`nsolid`). Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the event or user names.

**No event, just a drop or reconnect.** When the user asks why an app or process dropped, disconnected or reconnected without giving an event or alert, skip parsing: resolve the app or process they name with `find_agents` to get its actual `agentId` (ask only for the missing app or process when they named neither), then go straight to **Lifecycle** in step 2. Use the time window they gave for `list_events`, or say which recent window you used (such as `-1h`) when they gave none; `agent_sessions` takes no `from`/`to`.

### 1. Parse the Event
- Recognize the payload's shape before anything else:
  - **An N|Solid alert notification** (a webhook body, or a Slack, Teams or PagerDuty message made from one): `event` (`firing`, `resolved`), `alert.rule`, `alert.severity`, `alert.summary`, `alert.group` (the `agentId` or `app`), `alert.value`, `alert.since`, `alert.fingerprint`, `alert.evidence`.
  - **An N|Solid agent event** (from `list_events`): `type` (`loop_blocked`, `loop_unblocked`, `exit`, `lost`, `connect`, `disconnect`, `reconfigure`, `packages_changed`), `agentId`, `app`, `ts`, `blockedForMs`, `exitCode`, `exitSignal`, `error`, `frames`. A `lost` event marks a process that went away without an exit (SIGKILL, the out-of-memory killer, its host lost), placed when it was last heard from, 15 minutes before it was declared lost.
  - **An N|Solid console event**: `event`, `type`, `severity`, `app`, `agent`, `time`, and `args`. If `args` is a JSON string, parse it before doing anything else.
- If the payload already includes a stack trace, span data, trace identifiers, or other direct evidence, analyze that payload before reaching for more tools.
- For an alert, `get_alert` with its `fingerprint` gives the event that fired it, the diagnostic the rule took (a CPU profile, heap sampling or snapshot, with its `assetId`), the continuous profiles kept around it (`kept`), and its history.
- Identify whether the event is best treated as performance, security, lifecycle, or error oriented.

### 2. Branch by Event Type
- **Performance** (a blocked event loop, event loop lag, high CPU; console `process-blocked`):
  - Call `event_stacks` with the `agentId` or `app` and `from`/`to` around the event: where the loop blocked, grouped by frame, with how often and how long. To read a frame, follow the workspace-first source lookup under **Errors** below, including the bundled-position rule for mapped frames.
  - Call `query_metric` for `cpu_percent`, `loop_estimated_lag` and `used_heap_size` with `agentIds: ["<agentId>"]` (a list) or `app`, and `from`/`to` around the event time.
  - Call `list_assets` with the `agentId` for nearby profiles, the alert's diagnostic and continuous profiles included. If one covers the event, read it with `profile_hotspots` (CPU) or `heap_summary` (heap).
- **Security** (a finding alert; console `new-vulnerability-found`):
  - Call `list_vulnerabilities` for the affected app.
  - Call `get_vulnerability` with the advisory: the installed copies, whether each was loaded, and the dependency chain that brought it in.
- **New behavior** (a behavior alert: a package that newly runs programs, compiles code, uses the network, starts threads or touches files; a release regression; dependency drift):
  - Call `list_behaviors` for the app. A regression's release comparison is in `compare_releases`; a new capability or drift in a dependency may be a supply-chain problem, so hand it to `ns-analyze-vulnerabilities`.
- **Lifecycle** (an exit, a disconnect, repeated restarts; console `agent-exit`):
  - Call `list_events` with the same `app` or `agentId`, `types: ["exit", "lost", "disconnect", "connect"]` and `from`/`to` around the event (or the window chosen above).
  - Call `list_ended_processes` with the `app`: how each process ended (an exit code and signal, an abort, or lost without a word), how long it lived, and its peaks. `get_agent` gives one process's exit error and stack.
  - For drops and reconnects, `agent_sessions` with the `agentId`: its command-stream sessions, newest first (20, or `limit` up to 200), with connect and close times, the close reason, gateway, peer, host and N|Solid version. A session that closed and was followed by a new one is a reconnect; report the reason and gateway it shows. A closed session does not prove a crash: to learn how the process ended, inspect its `exit` or `lost` event or `list_ended_processes`, and do not treat a normal exit or a `lost` event alone as proof of a crash.
  - For "how often", `event_histogram` with the `app` and `types: ["exit", "lost"]` counts them per bucket over a day or a month: one restart, or a crash loop.
  - A lost process left no exit: look at its last minutes instead (`query_metric` for `rss` and `used_heap_size` with `agentIds: ["<agentId>"]`, up to its last report). Memory climbing to the end suggests the out-of-memory killer.
  - Call `query_metric` with explicit metrics (`used_heap_size`, `rss`, `cpu_percent`) and `agentIds: ["<agentId>"]` before the event to spot resource spikes. Running out of memory shows as an abort (`SIGABRT`) with the heap at its limit.
- **Errors** (an uncaught exception, an exit with a stack):
  - Parse the stack (`error` and `frames`, or console `args.stack`).
  - `event_stacks` with `type: "exit"` and the `app` groups exits by stack: whether the same error keeps killing processes.
  - Read the stack's **user-owned** frames in the workspace first, with the bundled helper (use the absolute path of the directory where you read this SKILL.md):
    ```
    node "<skill-dir>/workspace-delta.cjs" <json-file-or-stdin>
    ```
    with `{"targetAppName": "<app>", "runtimePath": "<the frame's script>", "lineHint": <its line>, "contextLines": 40}`. It checks the workspace is that app and maps container paths such as `/app/server.js` to workspace files. `event_stacks` gives the latest process's main module (`latest.main`), which shows where the app was deployed.
  - Only when the workspace isn't the app and the process still runs, call `get_source_code` with the stack's process (`latest.agentId` from `event_stacks`, or the event's `agentId`), its `threadId` (`latest.threadId` when the stack ran on a worker thread, or the event's), and the frame's script as `path`, exactly as the stack gives it, and `line`; a plain stack trace alone is not enough to fetch code. For a sourcemap-resolved frame with `bundled at <script>:<line>:<column>`, pass that bundled script as `path`, its bundled `line`, and its `scriptId` when present (including `0`), not the original-source location, which has no V8 script. Without a bundled position, keep the frame's exact script and line; do not guess or rewrite paths. It is offered only with N|Solid's source-code permission, an admin one, on a tenant where the source viewer is on, and never over a browser sign-in to the MCP server (a sign-in carries read and operate permissions at most). When the tool is missing or refuses, say which (a sign-in, no permission, or the feature is off for the tenant) and ask for the file or read it from the checkout instead.

### 3. Recommend the Right Next Step
- If the issue needs deeper work, point to the most relevant follow-up skill: `ns-cpu-spike-analysis`, `ns-memory-spike-analysis`, `ns-analyze-vulnerabilities`, or `ns-analyze-tracing`.

### 4. Present the Result
- Structure the final answer around:
  1. Summary of what happened.
  2. Evidence inspected from the event payload and any tool calls.
  3. Root cause hypothesis.
  4. Most pragmatic next step.
  5. What would have prevented this, when the route in step 2 matches a symptom: run the bundled script with it (use the absolute path of the directory where you read this SKILL.md), and include its output as it is:
     ```
     node "<skill-dir>/checklist-prevention.cjs" <symptom> --app "<app>" --tenant "<tenant>"
     ```
     - **Performance**: `high-cpu-or-rising-event-loop-delay`.
     - **Lifecycle**, when an `OOMKilled` status or a kernel out-of-memory message shows the out-of-memory killer ended the process: `process-oom-killed-unexpectedly`.
     - **Lifecycle**, when memory climbed to the end (a `lost` process, or a `SIGKILL`) but nothing confirms the out-of-memory killer: name it only as a hypothesis, since host loss, an operator's `kill -9`, an orchestrator or a forced shutdown fits too, and use `high-or-climbing-memory-usage`. Without a memory climb either, leave the section out.
     - **Lifecycle**, when it aborted with the heap at its limit (`SIGABRT`, "JavaScript heap out of memory"): `javascript-heap-out-of-memory-crash`.

     `--app` is the event's app. The script shows the latest audit's verdicts only when that audit is the app's: the app it recorded from N|Solid, or else the one app the repository named at the commit the audit recorded (its `nsolid.mappedApp` VS Code setting, else `package.json`'s `nsolid.app` or `NSOLID_APP` in its env or compose files, else `package.json`'s `name`), never the app the checkout names now. When those files had uncommitted changes as the audit ran, or it didn't record which files had, that commit may not name the app it saw, so no verdicts show. Names compare exactly, so pass the app as N|Solid names it. `--tenant` is the tenant you passed to N|Solid's tools, by id (when you used the default, `list_tenants` gives its id). The audit's live results count only when it ran them against that tenant: otherwise each verdict is the source check's, which judges the code and so holds for any tenant. When the app's repository is checked out somewhere other than this workspace, point `--repo` at it. Otherwise it lists the items without verdicts and says why. Leave the section out for other routes, or if the script fails.

### 5. Write the Report to Disk
- Ask the user if they want to save the report to disk.
- If the user confirms, write the final report as a markdown file (`.md`) under `.nsolid/assets/` — for example `.nsolid/assets/event-analysis-<appName>-<classification>.md`.

## Guardrails
- Do not give a generic answer before checking the event type and the relevant evidence.
- Do not ask for a new capture until you have checked whether assets already exist, the alert's diagnostic included.
- Do not ignore stack, trace, or span data that is already present in the event payload.
- Never fetch or present dependency or Node.js-internal source as the code to fix; read user-owned frames, from the workspace first.
- If the event lacks enough data, say exactly what is missing.
