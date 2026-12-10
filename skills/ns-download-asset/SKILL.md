---
name: ns-download-asset
description: >-
  Downloads a raw N|Solid diagnostic asset (heap snapshot, CPU profile, heap profile, or heap tracking file) from N|Solid to local disk by asset ID. Use when the user asks to download, save, export, or pull an asset file locally, or needs the raw file for external tools such as snapshot-parser, Chrome DevTools, or diffing. Do not use for analyzing assets — ns-analyze-asset covers that.
---

This skill downloads N|Solid assets with a bundled script, finding them through the N|Solid MCP server (`nsolid`). The script reuses a file already downloaded, or downloads with the API settings when they are set (`NSOLID_API_URL` and `NSOLID_API_TOKEN`, or `~/.agents/.nsolid-auth.json` with `apiUrl` and `token`). Without them, the server's `download_asset` tool gives it a link that works once, without a token, so it works whether you are signed in to the server with OAuth or with an API token.

## Instructions

### 1. Pick the Tenant

- Most N|Solid tools take a `tenant`. When you can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names.

### 2. Identify the Asset

- The asset ID comes from the user or from `list_assets` (filter with `agentId`, `kind`: `cpu_profile`, `heap_sampling`, `heap_snapshot` or `heap_profile`).
- If the user gives only an app name + asset type, find the app's processes with `find_agents` (`app`), call `list_assets`, and confirm which asset to download before proceeding.
- An asset whose status is `expired` has no file any more: say so. Files are kept for the tenant's retention (`expiresInDays` in `list_assets`; `asset_usage` shows the tier).

### 3. Resolve the App Name

- Resolve `appName` from the user or the asset's process (`find_agents` or `get_agent`), and pass it to the script: it names the file after it.

### 4. Download

Run the bundled script with the asset ID first (use the absolute path of the directory where you read this SKILL.md):

```sh
node "<skill-dir>/fetch-nsolid-asset.cjs" <assetId> <appName>
```

It reuses a file already in `.nsolid/assets/`, or downloads with the API settings. Only when it exits with code 2 does it need a link: call `download_asset` with the `assetId`. It returns a `url` that works once, within 5 minutes (`expiresAt`), and the asset's `kind`. Pass the `url` to the script on stdin right away, never as an argument:

```sh
node "<skill-dir>/fetch-nsolid-asset.cjs" <assetId> <appName> --kind <kind> --link-stdin <<'EOF'
<url>
EOF
```

In PowerShell, pipe it: `'<url>' | node "<skill-dir>/fetch-nsolid-asset.cjs" <assetId> <appName> --kind <kind> --link-stdin`.

If the script fails, call `download_asset` again for a new link: a link works once, even when its download broke off. The script names the file by the asset's kind: `.cpuprofile`, `.heapprofile` (heap sampling), `.heapsnapshot` or `.heaptimeline` (heap tracking, which Chrome DevTools' Memory panel opens). A heap snapshot or a heap tracking file needs permission to take them; if `download_asset` is refused, report that.

### 5. Report

- Output the file path under `.nsolid/assets/`, the size printed by the script, and that the asset is registered in `.nsolid/assets/index.json`.
- Never open or read the raw file into context.
- If the user wants the file kept on N|Solid past its retention, `pin_asset` keeps it until unpinned, within the tenant's pinned budget. Offer it; don't pin unasked.

## Guardrails

- Never download assets via direct HTTP calls, `curl`, or ad hoc shell — only the bundled `fetch-nsolid-asset.cjs`.
- The link is a credential. Give it only to the script, on stdin: never as a command argument, and don't write it into files or reports.
- Never read raw asset contents into the AI context — the file is for external tools and the user.
- The script dedupes by asset ID (existing files are reused): run it before asking for a link, and do not re-download unnecessarily.
- Do not fabricate analysis from the downloaded file — analyzing assets is `ns-analyze-asset`'s job.
