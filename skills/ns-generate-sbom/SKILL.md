---
name: ns-generate-sbom
description: >-
  Generates a runtime Software Bill of Materials (SBOM) from N|Solid for a running N|Solid Node.js app or process: what its processes actually installed and loaded, as CycloneDX. Use when the user asks for SBOM, software bill of materials, compliance evidence, SOC2/vendor review, dependency inventory, or transitive package report for a running application.
---

This skill reads SBOMs through the N|Solid MCP server (`nsolid`) and a bundled script. The script needs the server's settings: `NSOLID_API_URL` and `NSOLID_API_TOKEN` in the environment, or `~/.agents/.nsolid-auth.json` with `apiUrl` and `token` (plus `tenant` when the token can use several tenants).

## Instructions

### 1. Pick the Tenant
- Most N|Solid tools take a `tenant`. When the token can use one tenant it is the default; otherwise call `list_tenants` (it takes no `tenant`) once and use the tenant the user names. Set `NSOLID_TENANT` for the script.

### 2. Identify Target Application
- Determine the specific `app` name you need the SBOM for.
- If the app name is unknown, call `list_apps` for the apps and their process counts. An app missing from an omitted or truncated answer is not proven absent: pass the named app straight to `get_sbom`, or ask the user for its exact name.
- An app's SBOM covers its connected processes together. For one process instead, find its `agentId` with `find_agents` (`app`).

### 3. Know What It Contains
- N|Solid builds the SBOM from each process's own package inventory: CycloneDX 1.6, with every installed copy (`nsolid:path`), whether it was loaded (`nsolid:loaded`), the dependency graph, the advisories each copy matches, and the VEX statement in force on an advisory (`analysis`) where the team made one.
- A component that NCM has a report for also carries its package license (`licenses`) and its NCM risk level (`nsolid:ncm-risk`, the worst failing check outside quality); one that NCM has no report for carries neither, so a missing license means no data, not an unlicensed package. `ns-audit-dependencies` covers the project's declared dependencies.

### 4. Summarize
- Call `get_sbom` with the `app` (or `agentId`): how many packages and how many were loaded, the app's own dependencies, packages installed at several versions, the packages NCM rates high or critical (worst first), and in `advisories` the open advisories they match (malicious first, then by severity) with the fix.
- `notAffected` lists the advisories a VEX statement marks not affected, a false positive or fixed in place, each with its reason instead of the fix. Report them apart from the open ones, with their reason. They are not open: don't count them with the open ones or tell the user to upgrade for them.
- An open advisory can carry a statement too: an accepted risk, or under investigation or needs review. Give it with the fix.
- A statement on an advisory over several packages is labeled advisory-wide: the SBOM doesn't say which package's it is. `get_vulnerability` has each package's.
- For one package, `get_sbom` with `package` gives each installed copy, whether it was loaded, its advisories (those marked not affected apart, the same way), and why it is there.

### 5. Save It
- If the user asked to download or save the SBOM, run the bundled script (use the absolute path of the directory where you read this SKILL.md):
  ```
  node "<skill-dir>/fetch-nsolid-sbom.cjs" <appName> --html
  ```
  Add `--agent <agentId>` for one process.
- It writes `.nsolid/sbom/<appName>_sbom.cdx.json` (the CycloneDX document) and, with `--html`, `.nsolid/sbom/<appName>_sbom.html`, a page that lists the open advisories with their fix, those marked not affected apart with their reason, and every package. It prints a JSON summary with both paths: the package and loaded counts, `openAdvisories` and `openBySeverity` (the open ones), and `notAffected` (those a VEX statement marks not affected, a false positive or fixed in place).
- Default to `--html` (a human-readable compliance report alongside the document). Leave it out when the user only wants the machine-readable file.
- **Never read the saved files into context**: the printed summary is all you need.

### 6. Provide Output
- Give the user a high-level summary (total packages, how many were loaded, notable dependencies, open advisories by severity, and those marked not affected with their reason) and the saved paths.

## Guardrails
- DO NOT hallucinate dependencies. Only report what is in N|Solid's SBOM or summary.
- DO NOT report an advisory marked not affected, a false positive or fixed in place as open, or tell the user to fix it.
- DO NOT stage the output in a temporary file or `/tmp`: the script writes straight to `.nsolid/sbom/`.
- Save SBOMs only with the bundled `fetch-nsolid-sbom.cjs`, never by copying `get_sbom` output into a file.
