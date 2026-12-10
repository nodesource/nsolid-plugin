---
name: ns-configure-agents
description: >-
  Changes how N|Solid agents run, safely: tracing on or off, continuous CPU profiling (V8 or eBPF), the metrics interval, the blocked-loop threshold, trace sampling, snapshot redaction, tags. Use when the user wants tracing turned on for an app, continuous profiling for a while, a different metrics interval, asks why a process has a setting, or asks for a named config's history: who changed it and what it held before. Previews every change, prefers changes that expire, and explains where each running value came from.
---

This skill works through the N|Solid MCP server (`nsolid`). Most N|Solid tools take a `tenant`: when the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names. Changing configuration needs the `nsolid:dynamic-configuration` permission; without it the change tools are missing, and the skill can still explain and preview.

N|Solid keeps agents at **desired configs**: each targets processes by an expression (or an app, tags or one agent), has a priority, and can expire. Processes started later get them too, and N|Solid confirms each change from the agent's own report. That beats changing one process once, which a restart forgets.

### 1. Understand What Runs Now
- `list_desired_configs`: the configs the tenant keeps, with their targets, settings (as `config`) and priority; ones with `expiresAt` are temporary overrides.
- `agent_config` with an `agentId`: what that process reports, what it should have and which config set each key, what is still to apply, and whether it has converged. Use it to answer "why does this process have that setting?"
- `desired_config_history` with a config's `name`: its 50 newest saves and deletes, each with the settings, target, priority, expiry, who made it and when. Deleted configs keep their history. Read it before changing or deleting a named config, to see who set it and what it held before. No tool restores an earlier version: to go back to one, make it a new change and preview and apply it as below.

### 2. Shape the Change
- `preview_desired_config` and `set_desired_config` accept exactly one of `settings` or its alias `config`, never both.
- Settings: `tracingEnabled`, `traceSampleRate` (0 to 1), `contCpuProfile` (continuous V8 CPU profiling), `ebpfProfiling` (continuous eBPF CPU profiling), `interval` (metrics, ms), `blockedLoopThreshold` (ms), `pauseMetrics`, `promiseTracking`, `redactSnapshots`, `assetsEnabled`, `tags`. Turning `contCpuProfile` or `ebpfProfiling` on needs the tenant's continuous-profiling feature: where N|Solid has it off, the save is refused, and processes stay off whatever a config says.
- **One CPU profiler at a time.** `contCpuProfile` and `ebpfProfiling` never run together on a process. A config or reconfigure that turns both on is refused. When configs disagree (an app's turns V8 on, a process's eBPF), the more specific one wins and the other profiler is turned off, even on a process started with it; at the same level, V8 wins. So turning one on can turn the other off: say so in the preview.
- **eBPF needs the host's support.** The kernel samples the process from outside, so eBPF needs the privileges to load its programs and a kernel that has them. A process without them reports `unsupported`, and turning it on there shows as drift rather than a change; say which processes those are.
- Target: `app`, `tags`, one `agentId`, or `where`, an expression over what a process is (`app == "checkout" && hostname.endsWith(".prod")`, `nodeVersion >= "22"`; `expression_help` with context `selector` lists the fields; it takes no `tenant`). Every process of the tenant needs `allAgents: true` and the user's explicit agreement.
- A `where` expression is limited to 4,000 characters, 256 nodes, 32 levels of depth, 500 characters per string literal and 200 values per `in` list.
- **Prefer an expiring override** for anything diagnostic: `expiresInMinutes` makes it stop applying, and the processes go back to what they had. Tracing or continuous profiling "for the next hour" is an override of 60 minutes.
- `priority`: higher wins where configs disagree.
- Names use letters, digits, `.`, `_` and `-`: `checkout-tracing-1h`.

### 3. Preview
- `preview_desired_config` with the same inputs: how many connected processes match and which would change, without saving. Show it to the user.
- Call out what the change costs or stops: tracing and continuous V8 profiling add overhead in the process (eBPF samples it from outside, without V8's); switching profilers drops the other's continuous profiles from then on; turning off metrics, tracing or assets stops that data; `redactSnapshots: false` makes later heap snapshots carry the application's strings, which can include secrets and personal data.

### 4. Apply
- With the user's agreement, `set_desired_config`. Connected processes are reconfigured now, new ones when they connect.
- Check it took effect: `agent_config` on one of the processes shows whether it converged.
- `reconfigure_agent` changes one running process once; N|Solid sets back any key a desired config manages, and a restart forgets it. Use it only when the user wants exactly that.

### 5. Undo
- An override ends by itself. To end a config sooner, or remove a permanent one, `delete_desired_config` with its name, with the user's agreement: processes go back to what their own startup settings and the remaining configs give them.

### 6. Present the Result
- What changed, on which processes (count and app), until when, and how to undo it; or, for a question, which config set the value and why.

### 7. Connecting Agents and Their Tokens
No MCP tool covers this: it is for the tenant's admins, in the web UI's **Connect agents** page or the API (an admin API token).
- **How agents connect:** `GET /v1/tenants/<tenant>/connection` lists the hostnames that reach the tenant, whether the gateways use TLS, and how many agents are connected. The page gives the environment for a shell, Docker, Compose or Kubernetes.
- **Ingest tokens** (`NSOLID_SAAS`): `GET /v1/tenants/<tenant>/ingest-tokens` lists them, each with `rotationDueAt` when it has a schedule, `agentsConnected`, and `replacedBy` once rotated.
- **Rotating safely:** `POST /v1/tenants/<tenant>/ingest-tokens/<id>/rotate` (optionally `{"graceDays": 7}`) issues a successor for the same deployment, shown once. Deploy it in place of the old one. The old token keeps working until no connected agent presents it, and stops at its grace deadline at the latest, so the switch has no gap. `PUT .../ingest-tokens/<id>/schedule` with `{"rotateEveryDays": 90}` sets a schedule.
- Never paste a token into chat or a file the user didn't ask for: it is a credential.

## Guardrails
- Never save, change or delete a config without showing the preview and getting the user's agreement.
- Never target every process (`allAgents: true`) unless the user asked for exactly that.
- Never turn off `redactSnapshots`, metrics or assets without spelling out the consequence first.
- Prefer expiring overrides for diagnostics, so nothing stays switched on by accident.
