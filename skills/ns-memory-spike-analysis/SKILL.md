---
name: ns-memory-spike-analysis
description: >-
  Diagnoses memory growth, heap spikes, RSS increases, OOMs, and suspected leaks in Node.js apps using supplied heap evidence or N|Solid heap sampling/snapshots from N|Solid. Use when the user reports memory leak, heap growing, high RSS, out-of-memory, heap snapshot/profile analysis, or wants memory root-cause triage.
---

This skill reads N|Solid data through the N|Solid MCP server (`nsolid`) and bundled scripts. The scripts need no settings of their own: the download script uses the API settings when they are set, and otherwise takes a link from the server's `download_asset` tool that works once, without a token.

### 1. Use Provided Evidence First
- Parse the prompt for app name, agent ID, asset ID, local heap file path, heap summary, constructor table, retained-size output, or OOM context before calling tools.
- If the user already provided an asset ID, local file path, or structured heap summary, analyze that evidence first instead of starting with `query_metric`.
- If the prompt is a telemetry alert for a specific app, use that as the starting signal for live analysis of that same app.
- If the user explicitly says read-only, offline, or "analyze this file", do not capture a new heap asset unless they later approve it.

### 2. Pick the Tenant
- Most N|Solid tools take a `tenant`. When you can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user or alert names. Pass the same tenant to every tenant-scoped call.

### 3. Find the Bottleneck Only If You Still Need a Target
- If no agent is known, call `fleet_snapshot` with `where: 'app == "<appName>"'` and `sort: "used_heap_size"`, and keep the exact app name.
- Call `query_metric` with `metric: "used_heap_size"`, `app: "<appName>"` and `from: "-15m"`; then `total_heap_size` and `rss` the same way. Each series is one process.
- Identify the `agentId` consistently growing in memory.
- Read its `source` in `fleet_snapshot`. One with `source: "opentelemetry"` reports through OpenTelemetry with no N|Solid agent: it can't take a heap sample or snapshot and has none to reuse. Explain from its metrics, and say a capture needs the N|Solid agent.
- A process can be fine on its main thread while a worker leaks: `list_threads` with the `agentId` shows each thread's heap.
- If processes of the app are dying instead (out of memory), `list_ended_processes` with `app` shows how each ended (an abort, `SIGABRT`, with the fatal error) and its peak heap; `get_agent` gives one's exit stack.
- Skip this step when the provided evidence already names the exact asset, process, or local file to inspect.

### 4. Reuse Existing Assets Before Capturing
- If the prompt includes an asset ID, call `heap_summary` first.
- If the prompt includes a local `.heapprofile`, `.heapsnapshot` or `.heaptimeline` path, resolve its asset ID from `.nsolid/assets/index.json` and call `heap_summary`. **Never read the raw heap file into context** — it is large and token-wasteful.
- `list_assets` with the `agentId` and `kind` (`heap_sampling` or `heap_snapshot`) shows assets already taken of the process.
- If the current evidence is already enough to identify the culprit, explain it and stop there. Do not capture a second asset unless the user asks.

### 5. Capture Memory Data Only With Missing Evidence or User Approval
- Before calling a capture tool, read the process's `source` (from `fleet_snapshot`, or `get_agent` with the given `agentId`), even when step 3 was skipped. If it is `opentelemetry`, do not capture: explain from its metrics and say a capture needs the N|Solid agent.
- **Preferred (Low Overhead)**: `take_heap_sampling` with the `agentId`, `durationMs: 30000` and `threadId: 0` (a worker's id for a worker). Add `sampleInterval` or `stackDepth` only when asked. It waits for the sampling and returns its `assetId`. When the user asks for another duration, convert it to milliseconds exactly (45 s → `45000`). If that value doesn't fit the tool's `durationMs` schema, say so and ask for a valid duration; don't round or clamp it.
- **Alternative (Full Freeze)**: `take_heap_snapshot` with the `agentId` and `threadId: 0`. The application pauses while it is written. Only use it if explicitly requested.
- **For memory that grows slowly** (over minutes or hours): a heap sampling keeps only what is still alive from its own window, so a slow leak barely shows in one. Suggest two heap snapshots a few minutes apart instead, compared with `heap_diff` (step 8). Each pauses the app: take them only once the user agrees.
- Capture only when no reusable evidence was provided and the user approves, unless the prompt is an explicit live alert/investigation.
- If a capture is refused with `API error 409`, treat that as this process having no N|Solid agent: stop capturing and explain from its metrics.
- If the tool is refused because the tenant used its monthly allowance (`quota_exceeded`), say so and continue with the evidence you have.
- Any other capture that didn't succeed (timed out, errored or not finished): don't repeat that capture. Follow its reply and the permitted `list_commands` and `list_assets` reads it names. When recovering that attempt, continue only with the completed asset whose `requestId` matches the recorded command. If no reply arrived, check `list_commands` (same tenant, `agentId`) first when permitted, then the permitted asset read for that command (same agent and capture kind). If unresolved or those reads are unavailable, report the known command ID/status or that no command was identified, and stop this capture's dependent steps.

### 6. Summarize the Asset
- Call `heap_summary` with the `assetId`.
- If it says the asset is not analyzed yet, run the bundled wait script (use the absolute path of the directory where you read this SKILL.md) and ask again, up to **12** times:
  ```
  node "<skill-dir>/wait.cjs" 5
  ```
- Once `heap_summary` returns the summary, analyze it directly. Do not answer that telemetry alone is insufficient after a successful heap summary.

### 7. Save the Full Asset
- Use the app name recorded from the prompt or discovery; the summary does not include it.
- Run the bundled download script with the asset ID first. It reuses a file already in `.nsolid/assets/`, or downloads with the API settings:
  ```
  node "<skill-dir>/fetch-nsolid-asset.cjs" <assetId> <appName>
  ```
- Only when it exits with code 2, call `download_asset` with the `assetId` and pass the `url` it returns on stdin right away, never as an argument, with the `kind` it returns (the link works once, within 5 minutes, even when its download breaks off: if the script fails, ask for a new one; in PowerShell, pipe it: `'<url>' | node ...`):
  ```
  node "<skill-dir>/fetch-nsolid-asset.cjs" <assetId> <appName> --kind <kind> --link-stdin <<'EOF'
  <url>
  EOF
  ```
- It writes `.nsolid/assets/heapprofile-<appName>-<assetIdPrefix>.heapprofile` for a heap sampling (`.heapsnapshot` for a snapshot) and registers it in `.nsolid/assets/index.json`. It is idempotent and reuses an existing download.

### 8. Identify the Culprit
- Heap sampling: the functions and packages holding the most live bytes (`selfBytes`, `totalBytes`, by `package`). The app's own code is `(app)`.
- Heap snapshot: the classes with the most bytes and objects. With an earlier snapshot of the same process, `heap_diff` (the later as `assetId`, the earlier as `baseId`) shows which classes grew. Read `countDelta` as well as `sizeDelta`: a leaking class can be small itself while the strings or arrays it holds lead the size ranking (`RenderedPage` +703 objects behind `(string)` +2.8 MB, say).
- Explain your findings to the user.
- If the current evidence is insufficient to isolate the allocator, say exactly what specific allocator, class, retaining path, or retained-size detail is still missing from the summary.

### 9. Present the Result
- Structure the final answer around:
  1. Summary of the memory issue.
  2. Top allocators (functions and packages) or classes from the summary.
  3. Root cause hypothesis.
  4. Recommendation.
  5. Full asset reference if downloaded.
  6. What would have prevented this: run the bundled script with the symptom that fits the diagnosis, and include its output as it is:
     ```
     node "<skill-dir>/checklist-prevention.cjs" <symptom> --app "<appName>" --tenant "<tenant>"
     ```
     - `high-or-climbing-memory-usage`: memory that grows, a leak or a plateau.
     - `process-oom-killed-unexpectedly`: an `OOMKilled` status or a kernel out-of-memory message shows the out-of-memory killer ended the process. A `lost` process whose memory climbed to the end, or a `SIGKILL`, only suggests it, since host loss, an operator's `kill -9`, an orchestrator or a forced shutdown fits too: then name the out-of-memory killer as a hypothesis, and use `high-or-climbing-memory-usage`.
     - `javascript-heap-out-of-memory-crash`: the process aborted with "JavaScript heap out of memory" (`SIGABRT`, the heap at its limit).

     `--app` is the app you diagnosed. The script shows the latest audit's verdicts only when that audit is the app's: the app it recorded from N|Solid, or else the one app the repository named at the commit the audit recorded (its `nsolid.mappedApp` VS Code setting, else `package.json`'s `nsolid.app` or `NSOLID_APP` in its env or compose files, else `package.json`'s `name`), never the app the checkout names now. When those files had uncommitted changes as the audit ran, or it didn't record which files had, that commit may not name the app it saw, so no verdicts show. Names compare exactly, so pass the app as N|Solid names it. `--tenant` is the tenant you passed to N|Solid's tools, by id (when you used the default, `list_tenants` gives its id). The audit's live results count only when it ran them against that tenant: otherwise each verdict is the source check's, which judges the code and so holds for any tenant. When the app's repository is checked out somewhere other than this workspace, point `--repo` at it. Otherwise it lists the items without verdicts and says why. If it fails, leave the section out.

### 10. Write the Report to Disk
- Ask the user if they want to save the report to disk.
- If the user confirms, write the final report as a markdown file (`.md`) under `.nsolid/assets/` — for example `.nsolid/assets/memory-analysis-<appName or date>.md`.

### 11. For Elusive or Recurring Leaks
- If the leak shows a staircase pattern, retainers, or closures, consider using the `ns-advanced-memory-leak-hunter` skill for multi-phase baseline-vs-peak delta analysis.

## Guardrails
- Capturing takes as long as `durationMs`; the tools wait for it. Do not start a second capture on the same process while one runs.
- Do not turn a user-supplied asset review into a fresh capture workflow unless the user asked for that or approved it.
- Prioritize `take_heap_sampling` over `take_heap_snapshot` to minimize production impact.
- After a successful `heap_summary`, analyze that summary instead of falling back to a generic telemetry-only conclusion.
- Download assets only with the bundled `fetch-nsolid-asset.cjs`, and never read them into context. A link from `download_asset` is a credential: pass it on stdin, never as a command argument, and don't write it into files or reports.
