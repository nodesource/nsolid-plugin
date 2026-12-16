---
name: ns-advanced-memory-leak-hunter
description: >-
  Performs an advanced N|Solid memory leak hunt comparing baseline vs peak heap evidence to isolate retained constructors, closures, and retainer paths. Use when the user reports recurring/staircase memory growth, elusive leaks, retained objects, closures holding references, or a standard heap sample/snapshot analysis was inconclusive. Prefer supplied baseline/peak assets; capture new samples only when needed.
---

### Phase 0: Reuse Evidence and Resolve Target
1. If the user already supplied both baseline and peak evidence, skip straight to Phase 4.
2. If no agent `id` is supplied, call `information-dashboard` (`q: "app=<appName>"`, `start: "5m"` when app is known) to resolve the required agent `id`; preserve the exact `appName` for downloads. Stop if no matching agent is connected.

### Phase 1: Establish the Baseline
1. Take an initial low-overhead heap sample using `heap-sampling` (`id: <agentId>`, `duration: 30`).
2. Run the wait script using the absolute path of the directory where you read this SKILL.md:
   ```
   node "<skill-dir>/wait.cjs" 30
   ```
3. Call `asset-summary` on the returned baseline asset ID. If not ready, run `node "<skill-dir>/wait.cjs" 10` and retry; use `assets-in-progress` only as a secondary queue clue. Cap retries at **12**; if still not ready, report the baseline asset ID and its pending state instead of continuing indefinitely.
4. From the baseline summary, note the top allocating constructors (e.g., `Object`, `Array`, `system / Map`).
5. Check `.nsolid/assets/index.json` and `.nsolid/assets/` for the same baseline asset ID. If it is already present locally, skip the download.
6. If the baseline asset is not present, save it locally:
   ```
   node "<skill-dir>/fetch-asset.cjs" <baselineAssetId> heapprofile <appName>
   ```

### Phase 2: Monitor RSS and Heap Growth
1. Call `metrics-historic` with `field: ["rss", "heapUsed", "heapTotal", "loopEstimatedLag"]`, `q: "app=<appName>"` or `q: "id=<id>"`, and `start: "1h"`.
2. Search for the "Sawtooth Pattern" (normal garbage collection) vs "Staircase Pattern" (unreleased memory).
3. Identify the moment where `heapUsed` stops dropping to its original baseline.

### Phase 3: Capture the Peak / Leak State
1. Once you confirm memory has substantially grown from the baseline, trigger a second analysis.
2. Capture the peak with `heap-sampling` for 60 seconds. Requires the resolved agent `id`. Do not use `track-heap-objects`: the resulting `heap-profile` asset is not supported by `asset-summary`. When closure/retainer suspicion exists, correlate the peak sample's allocator call stacks with the source using `runtime-code` (Phase 5) instead.
3. Wait for the operation to complete:
   ```
   node "<skill-dir>/wait.cjs" 60
   ```
   Then call `asset-summary` on the peak asset ID. If not ready, run `node "<skill-dir>/wait.cjs" 10` and retry; use `assets-in-progress` only as a secondary queue clue. Cap retries at **12**; if still not ready, report the peak asset ID and its pending state instead of continuing indefinitely.
4. Analyze the `asset-summary`.
5. Check `.nsolid/assets/index.json` and `.nsolid/assets/` for the same peak asset ID. If it is already present locally, skip the download.
6. If the peak asset is not present, save it locally:
   ```
   node "<skill-dir>/fetch-asset.cjs" <peakAssetId> heapprofile <appName>
   ```

### Phase 4: Delta Analysis
1. Compare the top allocators from the Peak profile (Phase 3) against the Baseline profile (Phase 1).
2. Report the delta — which constructors or functions experienced the most massive growth between the two profiles.
3. Propose exact code optimizations or point the user to the exact function causing the retained bytes.

### Phase 4b: Three Snapshots (what stays alive)
Heap samples show where memory is allocated, not what stays alive. When Phase 4 names a growing constructor but not what holds it, or the user asks for snapshots, compare three heap snapshots by object.

1. **Ask first.** Each `snapshot` pauses the process while it is written (about a second per 100 MB of heap). Get the user's approval for three of them.
2. Take three snapshots of the **same agent `id`** (`threadId: 0`), a few minutes apart, while the load that grows memory keeps running. Object ids only match within one process: if the process restarts between snapshots, start again. After each `snapshot`, run `node "<skill-dir>/wait.cjs" 40`.
3. Download each one. Never read a snapshot into context:
   ```
   node "<skill-dir>/fetch-asset.cjs" <snapshotAssetId> heapsnapshot <appName>
   ```
   **Console 7** (the MCP server offers `take_heap_snapshot` and `download_asset` instead of `snapshot`): find the process with `list_processes`, then call `take_heap_snapshot` (`agentId`, `threadId: 0`) three times, a few minutes apart. Each call returns the asset. For each one, call `download_asset` with its `assetId` and fetch the returned `url` within 5 minutes, without a token; the link works once:
   ```
   mkdir -p .nsolid/assets && curl -fsSL -o .nsolid/assets/S<n>.heapsnapshot "<url>"
   ```
   If the download fails, ask `download_asset` for a new link. `heap_diff` compares two snapshots on the server; the three-snapshot analysis below still needs the files.
4. Run the bundled analyzer on the three files. It needs no dependencies, and it puts the files in the order they were taken if they are passed out of order:
   ```
   node "<skill-dir>/heap-whisperer.mjs" --analyze <S1.heapsnapshot> <S2.heapsnapshot> <S3.heapsnapshot> --json
   ```
5. Read the JSON, not the snapshots:
   - `suspects` lists the leaks, largest first. For a `kind: "class"` suspect, `count` objects were born between S1 and S2 and are still alive at S3, and `heldBytes` is what they hold. `holds` lists the classes kept alive through it. A `kind: "container"` suspect existed before S1 and grew in every snapshot (`sizeTrend`).
   - `path` is the retainer path, from the outermost variable down to the leaked object. A step with `times` greater than 1 is a repeated link, such as a list of timers.
   - `holder.variable` is the variable that keeps the chain alive, with `holder.url` and `holder.line` when known. `holder.callback` is the function on the path that the user's code created (a listener, a timer callback). `hint` says what to look for.
   - An empty `suspects` with `unexplainedGrowth: 0` means nothing kept growing between the snapshots: do not name a leak. If `unexplainedGrowth` is above 0, the heap grew without a class or container to explain it; suggest snapshots further apart.
6. Take `holder.url` and `holder.line` (or `holder.callback`) to Phase 5 to read the code.

### Phase 5: Runtime Code Extraction & Optimization
1. If the summary provides a `location` (containing `scriptId`, `line`, `column`) and a known `url` (file path) for the leaking function, extract its source.
2. Call `runtime-code` passing the agent `id`, `threadId`, `scriptId`, and `path`.
   - Extraction will fail if `scriptId` is `0`.
   - If the process runs in Docker, try tweaking the path up to two times. If it still fails, ask the user to provide the source code.
3. **Human in the loop**: Present the problematic code and root cause to the user. Ask: *"I've isolated the cause of the memory leak in this function. Would you like me to propose a fix?"*
4. Only after user approval, propose an optimized rewrite and use the `ns-validate-optimization` skill to verify the fix.

### Phase 6: Write a Report
1. Compose the full report as markdown using this structure:
   ```markdown
   # Memory Leak Hunt Report — <appName>
   **Date**: <ISO date>
   **Agent ID**: <id>

   ## Summary
   <Brief description of the leak — leaking constructor, growth rate, root cause>

   ## Baseline (Phase 1)
   **Asset ID**: <baselineAssetId>
   | Constructor | Self Size | Count |
   |-------------|-----------|-------|
   | <name> | <size> | <count> |

   ## Peak (Phase 3)
   **Asset ID**: <peakAssetId>
   | Constructor | Self Size | Count |
   |-------------|-----------|-------|
   | <name> | <size> | <count> |

   ## Delta Analysis
   | Constructor | Baseline Size | Peak Size | Growth |
   |-------------|--------------|-----------|--------|
   | <name> | <size> | <size> | +<delta> |

   ## Survivors (Phase 4b, if snapshots were taken)
   | Leak | Born S1→S2, alive at S3 | Holds | Held by |
   |------|-------------------------|-------|---------|
   | <name> | <count> | <heldBytes> | <holder.variable> (<holder.url>:<holder.line>) |

   ## Root Cause
   <Explanation of the leaking constructor/closure>

   ## Recommendation
   <Proposed fix>

   ## Assets
   - Baseline heap profile: `.nsolid/assets/heapprofile-<appName>-<baselineAssetIdPrefix>.heapprofile`
   - Peak heap profile: `.nsolid/assets/heapprofile-<appName>-<peakAssetIdPrefix>.heapprofile`
   ```

### 7. Write the Report to Disk
- Ask the user if they want to save the report to disk.
- If the user confirms, write the final report as a markdown file (`.md`) under `.nsolid/assets/` — for example `.nsolid/assets/memory-analysis-<appName>.md`.

## Guardrails
- **No early assumptions**: Never declare a memory leak from a single snapshot. Always compare baseline to peak, or three snapshots of one process.
- **Snapshots pause the process**: take them only with the user's approval, and never read a `.heapsnapshot` into context; pass it to `heap-whisperer.mjs`.
- **Reuse what exists**: Do not capture a new baseline or peak sample if the user already supplied the needed assets.
- **Wait times**: Memory tools block the thread. Do not spam endpoints while an asset is in progress.
- Never use the MCP `asset` tool to download raw assets (still exposed by older console versions); always use the bundled `fetch-asset.cjs`.
- **Unsupported asset types**: `asset-summary` does not support `heap-profile` assets (`track-heap-objects`). Never capture them in this workflow — baseline and peak must always be heap samples.
