# nsolid-plugin

N|Solid Plugin installs NodeSource AI skills and MCP servers into Claude Code, Codex CLI, OpenCode, Antigravity CLI, and Pi Agent. The repo keeps one canonical skill source, a shared core CLI/setup package, a real Pi package, and generated native plugin artifacts for Claude, Codex, and Antigravity. OpenCode remains CLI-only until its plugin distribution model is clearer.

## Supported harnesses

| Harness | Plugin model | Trigger |
|---|---|---|
| **Claude Code** | Root GitHub marketplace/plugin + `.claude-plugin/plugin.json` | Native plugin install, then explicit setup |
| **Codex CLI** | Root GitHub marketplace/plugin + `.codex-plugin/plugin.json` | Native plugin install, then explicit setup |
| **OpenCode** | CLI direct install (user-level skills + MCP config) | `nsolid-plugin setup --harness opencode` (auth + writes config); `nsolid-plugin install --harness opencode` refreshes it |
| **Antigravity CLI** | Root GitHub plugin + `plugin.json` | Console 7: `nsolid-plugin install --harness antigravity` after setup (`agy plugin install <repo-url>` installs `main`, the Console 6 build) |
| **Pi Agent** | npm package + `pi.skills` | `pi install npm:nsolid-pi-plugin@console7`, `nsolid-plugin setup --harness pi`, then `pi install npm:pi-mcp-adapter` |

No harness relies on npm `postinstall` hooks. See `openspec/changes/cross-harness-plugin-installer/design.md` and `openspec/changes/cross-harness-plugin-installer/specs/installation-and-auth.md` for the full design rationale.

## What it includes

- 27 Node.js operations skills for memory leaks/spikes, CPU spikes, event loop delays, traces, logs, saved N|Solid assets, vulnerability analysis, dependency behavior in production, release comparison, alert rules, agent configuration, fleet health, dependency audits, production-readiness checklist audits, package and Node.js upgrades, benchmarks, SBOM generation, optimization validation, switching NodeSource organizations, and architecture decision records (seeded from the production-readiness decision pack).
- Four MCP servers: `nsolid-console`, `ns-benchmark`, `ncm`, and `nsolid` (preview; see [N|Solid](#nsolid-preview)).
- Explicit OAuth setup against NodeSource accounts. You need a NodeSource account with access to the target N|Solid organization.

## Structure

```text
nsolid-plugin/
├── packages/
│   ├── core/                 # Shared CLI/setup/fallback logic + npm CLI package
│   └── pi-plugin/            # Pi Agent package
├── .claude-plugin/           # Claude marketplace + plugin manifest
├── .agents/plugins/          # Codex marketplace manifest
├── .codex-plugin/            # Codex plugin manifest
├── skills/                   # Canonical N|Solid skills and root plugin payload
├── skill-assets/             # Shared helper sources copied into skills/package artifacts
├── bundle.json               # Canonical skill + MCP server descriptor
├── plugin.json               # Antigravity root plugin manifest
└── pnpm-workspace.yaml
```

## Skill distribution model

Skills are canonical in the repository-root `skills/` directory. The repo root is also the GitHub-installable plugin payload for Claude, Codex, and Antigravity. Pi and the npm CLI package receive materialized skills during package `prepack`.

| Harness | Skill owner | Installer responsibility |
|---|---|---|
| **Claude** | Root plugin | Native marketplace/plugin install; `setup` for auth + bridge |
| **Codex** | Root plugin | Native marketplace/plugin install; `setup` for auth + bridge |
| **Antigravity** | Root plugin | Console 7: direct install (`nsolid-plugin install`); `setup` for auth + bridge |
| **Pi** | Pi npm package (`pi.skills`) | Pi package owns skills; `setup` writes auth/MCP config |
| **OpenCode** | CLI direct install | `setup` authenticates, prepares the bridge, and writes MCP config/skills; `install` refreshes the direct config as a fallback |


## Authentication

The plugin uses OAuth to authenticate with NodeSource's accounts service. Authentication is explicit: plugin install paths do not open a browser. Run:

```bash
nsolid-plugin setup --harness <harness>
```

On setup:

1. Your browser opens `accounts.nodesource.com/sign-in` for login (only if credentials are missing or expired).
2. A local HTTP server starts on port **8765** (fallback: 8766–8770) to receive the callback.
3. The OAuth callback provides a `serviceToken`, `consoleId`, `saasToken`, and `consoleUrl`.
4. For an organization with an N|Solid Console 6 console, an `mcpUrl` is derived by combining the callback's `consoleId` (the org UUID) with the trusted environment suffix of `consoleUrl` (e.g. `saas.nodesource.io`, `staging.saas.nodesource.io`), giving `https://<organizationId>.mcp.<suffix>/`. An organization created in N|Solid Console 7 has no Console 6 console: its credentials are stored without `mcpUrl`, and the `nsolid-console` server is left out.
5. Credentials are stored at `~/.agents/.nodesource-auth.json` with mode `0600`.
6. The shared **MCP bridge runtime** (`mcp-remote`, exact pinned version) is provisioned at `~/.agents/nsolid-plugin/runtime/mcp-remote/<version>/` so MCP servers start without touching npm. The first `setup` needs network access for this one-time npm install; subsequent runs detect the valid runtime and skip npm entirely.

If a browser does not open automatically (headless CI, devcontainer, agent host, etc.), the CLI prints the sign-in URL to stderr — open it manually in any browser to complete the flow. Nothing sensitive (no tokens) is printed there.

**What is stored:** `serviceToken`, `organizationId`, `saasToken`, `consoleUrl`, `mcpUrl` (only with a Console 6 console), `expiresAt`, `permissions`, and the `accountsUrl` auth origin used to mint/validate the token.

**Token lifecycle:** Expired credentials trigger re-authentication during explicit setup/login. Runtime MCP wrappers fail with an actionable, version-pinned `Run: npx -y nsolid-plugin@<plugin-version> setup --harness <harness>` message if credentials are missing/expired **or the MCP bridge runtime is missing/corrupt**; the `nsolid` server, which needs only the runtime, names `setup --harness <harness> --skip-login`. Credentials are shared across harnesses — which also means there is only ever one authenticated NodeSource org at a time. If you belong to more than one org, use `nsolid-plugin switch-org --harness <harness>` to force a fresh sign-in and pick a different one; see [Switching organizations](#switching-organizations) below.

**`mcpUrl` derivation:** Always built from the org's UUID (`consoleId`/`organizationId`), never from `consoleUrl`'s hostname label — a console may be reachable at a friendly display alias (e.g. `acme-stage.saas.nodesource.io`), but the underlying MCP ingress route is only ever provisioned under the org's UUID, so using the alias verbatim produces a dead endpoint. `consoleUrl` is only consulted for its environment suffix (`saas.nodesource.io`, `staging.saas.nodesource.io`, etc.), which must be the exact suffix or a dot-delimited deeper suffix — a hostname where `saas` is merely a substring of a larger label (e.g. `foo-saas.nodesource.io`) is rejected. This gives `https://<organizationId>.mcp.<suffix>/`, always over `https`. Computed and stored on every fresh OAuth completion (`setup`, `switch-org`); a stored/explicit `credentials.mcpUrl` — including a legitimate custom operator override — still always takes priority over re-deriving. If `consoleUrl` doesn't match a recognized NodeSource pattern, the organization has no Console 6 console (it was created in N|Solid Console 7): the sign-in is stored without `mcpUrl`, never with a guessed production URL, `nsolid-console` is left out of installs, and its wrapper says the organization has no Console 6 console.

## N|Solid (preview)

The new N|Solid backend replaces the console. Its MCP server is `nsolid`; the current console's stays `nsolid-console`, so the two can be installed side by side while organizations move over. The skills that read N|Solid data use its MCP server and scripts: CPU, memory and leak analysis, capturing, analyzing and downloading assets, events, traces, runtime vulnerabilities and SBOMs. Seven use what only the new backend has: `ns-manage-alerts` (alert rules, checked against what they would have caught, and triage), `ns-analyze-release` (what a release changed, and marking releases and uploading sourcemaps from CI), `ns-analyze-behaviors` (dependencies doing something new in production), `ns-configure-agents` (desired configs, previewed and time-boxed), `ns-fleet-health` (a briefing of what needs attention), `ns-analyze-logs` and `ns-activity-report` (how a team uses N|Solid, as a page to share). `ns-node-upgrade` also checks the Node.js versions production runs. Benchmarks (`ns-benchmark`) and package health (`ncm`) still use NodeSource credentials. N|Solid has settings of its own, not NodeSource credentials:

| Setting | Environment | `~/.agents/.nsolid-auth.json` |
| --- | --- | --- |
| MCP server URL | `NSOLID_MCP_URL` | `mcpUrl` |
| API URL (the skills' scripts) | `NSOLID_API_URL` | `apiUrl` |
| API token (MCP: only for a server that takes tokens) | `NSOLID_API_TOKEN` | `token` |
| How MCP signs in: `oauth` or `token` | `NSOLID_MCP_AUTH` | `mcpAuth` |
| Tenant, when the token can use several | `NSOLID_TENANT` | `tenant` |

The environment wins over the file. The token is an N|Solid API token. An MCP server that signs people in with OAuth (N|Solid's, when it runs with its own sign-in) refuses API tokens. Set `NSOLID_MCP_AUTH=oauth` (or `"mcpAuth": "oauth"`) and the MCP server never gets the token, even with one set for the skills' scripts, which call the API and still need it; the MCP client (mcp-remote for the plugins, the harness's own client for direct installs) opens the browser to sign in on first use. Through the plugins, mcp-remote signs in as the "N|Solid plugin": its client id is the Client ID Metadata Document that NodeSource serves at `https://console.nodesource.com/oauth/nsolid-plugin.json`, since the hosted N|Solid Console doesn't let clients register themselves. `token` sends the token as `Authorization: Bearer`, and needs one. Only when neither is set (an empty `NSOLID_MCP_AUTH` counts as unset, a file without a `mcpAuth` property too) does the MCP server get the token when there is one and sign in with OAuth otherwise, as before. Any other value — including `"mcpAuth": null` or `""`, or a variable of spaces — or `token` without a token stops the MCP server from starting rather than guessing; the message does not repeat the value. So does a `~/.agents/.nsolid-auth.json` that is not valid JSON or not a JSON object, even when the environment sets everything (the file may hold the `mcpAuth` you meant): the MCP wrapper exits, and a direct install reports it; the message does not quote the file. A direct install in those cases reports the error, configures the other servers, and leaves an existing `nsolid` entry, which may be your own, as it was, and does not newly record it as installed. Re-running the install after switching to OAuth removes an `Authorization` header an earlier install wrote to the `nsolid` entry, and keeps headers of your own. For Pi, see [Pi Agent](#pi-agent): the sign-in there is a command you run. Reading needs the `read` scope. Capturing profiles, heap samples, heap snapshots and heap tracking needs `operate`, or a token limited to the permissions it uses (`nsolid:generate-cpu-profile`, `nsolid:generate-heap-sample`, `nsolid:generate-heap-snapshot`). Downloading a heap snapshot needs the permission to take one. Reading a process's source code (`get_source_code`) needs `nsolid:source-code`, which tenant admins hold by default, and is offered only where N|Solid has the source viewer on for the tenant; some other tools also appear only where their feature is on. The plugin's scripts label their requests (`x-nsolid-client-name: nsolid-plugin`), so N|Solid's usage reports tell them apart. URLs must use https, except for `localhost`. Without these settings the `nsolid` MCP server is left out of direct installs, and its wrapper says how to configure it. The `nsolid` server needs no NodeSource sign-in: an install configures it without one, and `nsolid-plugin setup --harness <harness> --skip-login` prepares the MCP bridge runtime and the `nsolid` server without opening the NodeSource sign-in.

The scripts the N|Solid skills share live in `skill-assets/`: `nsolid-api.cjs` (settings and requests), `fetch-nsolid-asset.cjs` (downloads to `.nsolid/assets/`), `workspace-delta.cjs` (reads a profile's frame from the workspace before asking the running process), `report-output.cjs` (timestamps a report and saves it without overwriting another) and the report renderer. `ns-generate-sbom` saves CycloneDX documents, and a page to read them, under `.nsolid/sbom/`.

With the N|Solid server, `ns-cpu-spike-analysis` also writes an HTML report (`.nsolid/reports/`), and `ns-analyze-asset` offers the same for any CPU profile: an interactive flame graph, time by package, the heaviest functions, and the process's CPU and heap around the profile, in one file that opens anywhere without network. `ns-activity-report` writes what the N|Solid Activity page shows the same way: who used N|Solid and from which clients, the features and pages, and the AI assistants and MCP tools, with a bar a day; `--no-people` leaves names out, and its token needs the Audit log permission (`nsolid:audit-log`). With `--artifact`, both also write a copy for Claude artifacts. The renderer, `skill-assets/nsolid-report.cjs`, is built in the N|Solid Console's repository (`packages/viz`) and copied here; rebuild it there rather than editing it.

## Per-harness install

Requirements: Node.js `>=22.13.0`, the target harness CLI, and a NodeSource account with access to your N|Solid organization.

Install the CLI once. This build is published under the `console7` dist-tag, so name it in every install: without it, npm installs the `latest` release, which is not built for N|Solid Console 7.

```bash
npm i -g nsolid-plugin@console7
```

Or invoke commands without a global install:

```bash
npx -y nsolid-plugin@console7 setup --harness <harness>
npx -y nsolid-plugin@console7 install --harness <harness>
```

The setup step requires a NodeSource account and writes shared credentials to `~/.agents/.nodesource-auth.json`; it also prepares the shared MCP bridge runtime used by the Claude/Codex/Antigravity wrappers (first run downloads it via npm, later runs are offline and idempotent). For OpenCode and Pi, `setup` alone completes onboarding — auth, bridge runtime, skills, and MCP config in one step. The install step is needed only for fallback/repair installs and satisfies the same runtime precondition before copying assets.

### Direct CLI install

`nsolid-plugin install --harness <harness>` is not a native harness plugin install. It directly adds N|Solid skills and MCP server config to the selected harness, and satisfies the MCP bridge runtime precondition first (same as `setup`). Run `setup` first so MCP server credentials are available:

```bash
nsolid-plugin setup --harness <harness>
nsolid-plugin install --harness <harness>
```

Without a global install, use `npx -y nsolid-plugin@console7 setup --harness <harness>` and `npx -y nsolid-plugin@console7 install --harness <harness>`.

Use direct CLI install as the primary install path for OpenCode. For Claude Code, Codex CLI, and Antigravity CLI, prefer the native plugin commands below and keep `nsolid-plugin install` for fallback or repair. For Pi Agent, skills come from `nsolid-pi-plugin`; the CLI writes Pi MCP config only.

### Claude Code

```bash
claude plugin marketplace add NodeSource/nsolid-plugin#nsolid-console-7
claude plugin install nsolid-plugin@nodesource
npx -y nsolid-plugin@console7 setup --harness claude
```

`#nsolid-console-7` installs this Console 7 build; without it, Claude reads `main`, the Console 6 build. If you added NodeSource's marketplace from `main` before, remove it first with `claude plugin marketplace remove nodesource`: both builds use the marketplace name `nodesource`, and this one has every MCP server the Console 6 build has.

Claude installs plugins through marketplaces. The repository root includes `.claude-plugin/marketplace.json`, so GitHub install works directly. If marketplace/local plugin install is unavailable, `nsolid-plugin install --harness claude` is the fallback direct installer and does not open a browser.

### Codex CLI

```bash
codex plugin marketplace add NodeSource/nsolid-plugin --ref nsolid-console-7
codex plugin add nsolid-plugin@nodesource
npx -y nsolid-plugin@console7 setup --harness codex
```

`--ref nsolid-console-7` installs this Console 7 build; without it, Codex reads `main`, the Console 6 build. If you added NodeSource's marketplace from `main` before, Codex asks you to remove it first: `codex plugin marketplace remove nodesource`, then run the commands above.

Codex is marketplace-owned. A NodeSource-owned Git/local marketplace can be used as fallback if OpenAI curation is unavailable. Authentication remains explicit through `nsolid-plugin setup --harness codex` (or `npx -y nsolid-plugin@console7 setup --harness codex`).

Codex starts MCP servers without your shell's environment variables, so `NSOLID_MCP_AUTH` set in the shell never reaches them. To sign Codex in to N|Solid with OAuth, set `"mcpAuth": "oauth"` in `~/.agents/.nsolid-auth.json`, then run `nsolid-plugin setup --harness codex`. Setup fails, and names each key of `[mcp_servers.nsolid]` in `~/.codex/config.toml` that could still send the API token (`bearer_token`, `bearer_token_env_var`, `http_headers_helper`, an `Authorization` header in `http_headers` or `env_http_headers`, or an `NSOLID_MCP_AUTH` other than `oauth` in its `env`). Remove those keys and run setup again.

### OpenCode

```bash
nsolid-plugin setup --harness opencode
nsolid-plugin install --harness opencode
```

OpenCode does not use this repository as a native plugin. `nsolid-plugin setup --harness opencode` authenticates AND writes the direct config in one step: it copies skills to `~/.config/opencode/skills/` and writes MCP servers to `~/.config/opencode/opencode.jsonc` under the top-level `mcp` key. It does not use shared `~/.agents/skills/`, avoiding cross-harness skill leakage and Pi package-owned skill collisions. `nsolid-plugin install --harness opencode` re-runs that same direct config — including after a `switch-org`, where the harness you pass to `--harness` is refreshed on the spot.

### Antigravity CLI

```bash
npx -y nsolid-plugin@console7 setup --harness antigravity
npx -y nsolid-plugin@console7 install --harness antigravity
```

For Console 7, use the direct install above. `agy plugin install https://github.com/NodeSource/nsolid-plugin.git` installs `main`, the Console 6 build: Antigravity documents no way to install a branch, and installing this build natively is not verified yet. If you installed the Console 6 plugin natively, remove it first with `agy plugin uninstall nsolid-plugin`.

A native install stages skills/MCP wrappers under `~/.gemini/config/plugins/nsolid-plugin/`. Install does not start auth.

### Pi Agent

```bash
# 1. Install the Pi package (skills are package-owned)
pi install npm:nsolid-pi-plugin@console7

# 2. Authenticate and write Pi MCP config
nsolid-plugin setup --harness pi

# 3. Install pi-mcp-adapter so Pi can use the configured servers
#    (on Pi 0.99 and later it reads ~/.pi/agent/mcp.json, Pi's own MCP config)
pi install npm:pi-mcp-adapter
```

For local development before using a published Pi package:

```bash
pnpm plugin:materialize
pi install ./packages/pi-plugin --no-approve
nsolid-plugin setup --harness pi
pi install npm:pi-mcp-adapter
/reload
pnpm plugin:clean
```

The package declares its skills via `pi.skills`, so Pi owns/lists them from the package. Package activation is side-effect free: it does not authenticate, copy user-level skills, or write MCP config. `nsolid-plugin setup --harness pi` is the explicit step that writes `~/.pi/agent/mcp.json`. Pi does not natively support MCP, so an adapter extension is required for the MCP-backed skills to have working tools.

`~/.pi/agent/mcp.json` is in Pi's own format, which pi-mcp-adapter translates and in which `auth` may only name a Pi provider: it skips entries with any other `auth`, such as the `"auth": false` that earlier versions of this plugin wrote. Setup therefore writes no `auth`, and drops `"auth": false` from the entries it writes; other entries, and other values, are left as they are. Servers that take a token get it as a header, which also keeps pi-mcp-adapter from trying OAuth on them. For N|Solid under OAuth (`NSOLID_MCP_AUTH=oauth`, or no API token), the `nsolid` entry has no headers, so pi-mcp-adapter detects that it uses OAuth, but it does not sign you in by itself: run `/mcp-auth nsolid` in Pi (or set `settings.autoAuth` to `true` in `~/.pi/agent/mcp-adapter.json` to have it start the sign-in when a tool needs it). If the entry keeps headers of your own, they turn that detection off: pi-mcp-adapter then uses OAuth for it only when OAuth is set explicitly, with `"nsolid": { "auth": "oauth" }` under `"mcpServers"` in `~/.pi/agent/mcp-adapter.json`. Setup keeps the headers and, since it neither reads nor writes that file, warns that sign-in may not work (shown by the CLI, not with `--quiet`). If the override is not set, add it yourself or remove the headers, then run `/mcp-auth nsolid`.

> **Using `@0xkobold/pi-mcp` instead?** It is an alternative adapter, but it reads `~/.0xkobold/mcp.json` in a different (`servers[]`) format and does **not** pick up the config this plugin writes (`~/.pi/agent/mcp.json`). You would need to create and maintain a separate `~/.0xkobold/mcp.json` manually. Prefer `pi-mcp-adapter` for automatic setup.

## Verify install

```bash
nsolid-plugin doctor --harness <harness>
```

In Claude Code, Codex CLI, OpenCode, and Antigravity CLI, check the harness UI for N|Solid entries with `/skills` and `/mcp`. In Pi Agent, run `pi list` and confirm `nsolid-pi-plugin` and `pi-mcp-adapter` are installed.

## Development

### Build

```bash
pnpm build          # Build all packages
pnpm -r build       # Same thing
```

### Test

```bash
pnpm test           # All tests (unit + integration)
pnpm test:unit      # Unit tests only
pnpm test:integration  # Integration tests only
```

### Lint

```bash
pnpm lint           # Lint all packages
```

### Bundle and plugin asset sync checks

```bash
pnpm --filter ./packages/core bundle:check   # Check if core bundle.json is in sync
pnpm --filter ./packages/core bundle:sync    # Copy root bundle.json into core
pnpm plugin:check                                    # Check generated manifests/configs and verify no package skill copies are committed
pnpm plugin:sync                                     # Regenerate manifests/configs and remove materialized package skill copies
pnpm plugin:materialize                              # Copy root skills into the Pi package for pack/release
pnpm plugin:root                                     # Refresh root marketplace/plugin manifests from bundle.json
pnpm plugin:root:check                               # Fail if committed root manifests drift from bundle.json
```

Run `pnpm plugin:check` in CI and before release. The source tree keeps one canonical skill copy under root `skills/`; package-local `skills/` directories are materialized only for npm package release and cleaned afterward by package sync scripts.

### Releasing

The native plugin installs from `main`, and its MCP wrapper prints `npx -y nsolid-plugin@<version> setup` as the repair command. So the version on `main` must be a release that is on npm.

1. Set the new version in `bundle.json`, `packages/core/package.json`, `packages/pi-plugin/package.json` and any `nsolid-plugin@<version>` a skill runs. Then run `pnpm plugin:sync`, `pnpm plugin:root` and `pnpm --filter ./packages/core bundle:sync`. The version-consistency test fails if any of them differs. Select packages by path: the workspace root is also named `nsolid-plugin`.
2. Publish before merging, so the repair command `main` will print already works. Once the PR is approved and up to date with `main`, publish both packages from a clean checkout of its head under the `next` dist-tag, core first: `pnpm --filter ./packages/core publish --tag next --no-git-checks`, then `pnpm --filter ./packages/pi-plugin publish --tag next --no-git-checks`. (`--no-git-checks` because pnpm otherwise publishes only from `main`.) Publish the Pi package with pnpm, not npm: it depends on `nsolid-plugin` as `workspace:*`, which pnpm turns into the exact version and npm would publish as it is.
3. On a machine without `~/.agents/nsolid-plugin/runtime/`, check that `npx -y nsolid-plugin@<version> setup --harness <harness>` installs the runtime and the MCP servers connect. If the branch has to change after publishing, publish a new patch version instead of merging files that differ from what npm has.
4. Merge, tag the merge commit `v<version>`, and move `latest`: `npm dist-tag add nsolid-plugin@<version> latest` and `npm dist-tag add nsolid-pi-plugin@<version> latest`.
5. Publish anything that isn't on `main` (an experiment or a preview) under its own dist-tag, such as `npm publish --tag experimental`. Never under `latest`.

### Releasing a Console 7 build

This branch, `nsolid-console-7`, builds the plugin for N|Solid Console 7. Its versions carry a `-console7.N` suffix, such as `2.0.0-console7.0`, and they are published only under the `console7` dist-tag, so an install that names no version or tag keeps resolving `latest`, the release from `main`. That is why every install command in this README names `@console7`, and why the commands the CLI prints name its exact version. Steps 1 and 3 above apply as written. The others change:

- **Version.** Count builds of one release in the suffix: `2.0.0-console7.0`, then `2.0.0-console7.1`. Never reuse a version that is on npm. The version-consistency test fails if the version has no `-console7.N` suffix.
- **Publish, instead of step 2.** Only this branch publishes a Console 7 build, from its head after the merge. [docs/console7-release.md](docs/console7-release.md) ("One branch publishes: this one") says why. Pushing the tag `v<version>` runs `.github/workflows/publish.yml`, which checks, packs and smoke-tests the build, then stages both packages on npm under the `console7` dist-tag. A maintainer approves each with 2FA, core first. Step 9 of that document has the details, including the one-time trusted publisher setup on npmjs.com. Never publish a Console 7 build under `next` or `latest`. Afterwards, check that `npm dist-tag ls nsolid-plugin` and `npm dist-tag ls nsolid-pi-plugin` show the new version under `console7` only.
- **Merge, instead of step 4.** Merge into `nsolid-console-7` first, then tag `v<version>` on the merge commit while it's still the branch's tip: the tag is what publishes, and the workflow refuses any other commit. Never move `latest` or `next` to a Console 7 version.

### Pins to bump when cutting a release

The opt-in, offline `pnpm release:check` checks the core package manifest: that the checklist package is an exact-pinned runtime dependency and that the Node floor is at least 22.13. It cannot verify publication; that and the other manual GA gates are in [docs/console7-release.md](docs/console7-release.md).

`pnpm --dir packages/core run skills:check`, which CI runs, fails the release until both of these match:

- **The plugin's own version.** Skills call the CLI as `npx -y nsolid-plugin@<version>`, and every such pin under `skills/` must equal `packages/core/package.json`'s version. When you bump that version, update the pins in the same commit.
- **The checklist package.** `ns-audit-checklist`, `ns-decision-records` and the incident skills (`ns-analyze-event`, `ns-analyze-tracing`, `ns-cpu-spike-analysis`, `ns-memory-spike-analysis`) ship files from NodeSource's checklist package (`@nodesource/checklist`, pinned to an exact version in `packages/core/package.json`): `vendor/checklist.mjs` in `ns-audit-checklist` and each incident skill, and `skills/ns-decision-records/vendor/checklist-decision-pack.json`. Nothing bumps that pin on its own, so a checklist fix reaches users only through a plugin release. Before each release, check whether `@nodesource/checklist` has published a newer version. If it has, set the new exact version, run `pnpm install` and `pnpm --dir packages/core run skills:sync`, and commit `package.json`, `pnpm-lock.yaml` and the vendored files together.

## Troubleshooting

### Run the doctor command

```bash
nsolid-plugin doctor --harness <harness>
nsolid-plugin doctor --harness <harness> --json    # machine-readable
```

The output shows green/yellow/red status for credentials, skills, MCP servers, and the MCP bridge runtime. For harnesses whose MCP servers run through the plugin wrapper (native plugin installed for Claude/Codex/Antigravity), a missing or corrupt bridge makes the report unhealthy; for OpenCode/Pi the bridge line is informational.

### MCP bridge runtime missing or corrupt

Wrapper message:

```text
[nsolid-plugin] MCP bridge runtime is not ready. Run: npx -y nsolid-plugin@<plugin-version> setup --harness <harness>
```

Fix: run the suggested `setup` command once. The repair command is pinned to the plugin version that generated the wrapper, so rerunning it repairs exactly the wrapper that printed it. This is different from an expired token (`credentials are expired`): the bridge runtime lives at `~/.agents/nsolid-plugin/runtime/mcp-remote/<version>/` and survives `uninstall`/`logout`. If `setup` itself reports `MCP runtime setup failed`, npm could not install the runtime (network/registry) — stored credentials remain valid, fix network access and rerun the same command. npm is resolved from the Node.js installation that serves the harness (never from PATH, `npm_execpath`, or the project). MCP wrappers never download dependencies during harness startup; there is intentionally no `npx` fallback.

### Permission denied writing config

- **macOS/Linux:** `sudo chown -R $USER ~/.claude.json` (replace with the relevant harness config path).
- **Windows:** Run as Administrator, or `icacls C:\Users\<you>\.claude.json /grant %USERNAME%:F`.

### Port conflict during auth (8765)

Close the application using the port, or let the fallback (8766–8770) try automatically. If all fail, free a port in the 8765–8770 range.

### OAuth timed out / cancelled

Re-run the setup command. No cleanup is needed — the local callback server cleans up automatically.

### Stale or broken symlinks

Re-run install. It is idempotent and replaces broken symlinks with correct ones.

### Config backup and restore

Every harness MCP config is backed up automatically before the installer changes it:

```text
~/.agents/.config-backup/<harness>/<timestamp>.<ext>
```

Restore the latest backup:

```bash
nsolid-plugin restore --harness <harness>
```

List available backups:

```bash
nsolid-plugin restore --harness <harness> --list
```

Restore a specific backup:

```bash
nsolid-plugin restore --harness <harness> --backup ~/.agents/.config-backup/<harness>/<file>
```

### Install vs setup

`nsolid-plugin setup --harness <harness>` authenticates with NodeSource and may open a browser; for direct-config harnesses (OpenCode, Pi) it also writes that harness's MCP config in the same step. `nsolid-plugin install --harness <harness>` never opens a browser; it directly writes N|Solid skills and MCP config for a harness and is used to (re)run a direct config — for example after `switch-org`. Claude, Codex, and Antigravity should normally use native GitHub plugin install from the repository root. OpenCode uses the single-step `setup`, and `install` to refresh its config. Pi is package-owned: `pi install npm:nsolid-pi-plugin@console7` installs skills, while `nsolid-plugin install/setup --harness pi` writes Pi MCP config.

### Switching organizations

```bash
nsolid-plugin switch-org --harness <harness>
```

Credentials are one shared file (`~/.agents/.nodesource-auth.json`), not per-harness, so only one NodeSource org is authenticated at a time. `switch-org` forces a fresh OAuth round-trip even when current credentials are still valid, so NodeSource's sign-in flow can show its org picker again (it only appears when your account belongs to more than one org). The new org applies globally — to every installed harness, not just the one passed to `--harness`. The harness you run it for is refreshed immediately: its direct MCP config (OpenCode/Pi) or its reconnect-ready native plugin picks up the new org. Other direct-config harnesses (OpenCode, Pi, and fallback-installed Claude/Codex/Antigravity) pick up the new org on their own next `setup`/`install` run; native-plugin harnesses get it on their next MCP reconnect. If the org switch itself succeeds but the selected harness's config refresh fails, the CLI reports a partial success (org already changed, credentials kept) with a nonzero exit and the retry command, rather than claiming the switch failed. The command's own output tells you which follow-up applies to the harness you ran it for. An `ns-switch-org` skill is also installed alongside the others, so this can be triggered from inside a harness instead of a separate terminal.

### Verbose logging

For detailed, timestamped logs written to stderr:

```bash
nsolid-plugin install --harness <harness> --verbose
NSOLID_PLUGIN_VERBOSE=1 nsolid-plugin doctor --harness <harness>
```

Tokens and auth headers are redacted automatically.

### Manual uninstall / cleanup

```bash
nsolid-plugin uninstall --harness <harness>
```

Credentials are preserved.

### Pi MCP not working

Pi does not natively support MCP. Install an adapter:

```bash
pi install npm:pi-mcp-adapter
```

`pi-mcp-adapter` auto-reads `~/.pi/agent/mcp.json`. The alternative `@0xkobold/pi-mcp` reads a separate `~/.0xkobold/mcp.json` in a different format — it does not pick up the NodeSource config automatically.

## License

The plugin's license is `MIT AND CC-BY-ND-4.0 AND CC-BY-4.0`. Its own code is MIT. The vendored checklist module (`checklist.mjs`) is MIT code, and the checklist content embedded in it is CC BY-ND 4.0. The checklist decision pack (`checklist-decision-pack.json`) is CC BY 4.0. The `README.md` in each `vendor/` folder (`skills/*/vendor/`) gives the notice.
