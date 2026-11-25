# Console 7 release preparation (private)

Tracks private preparation for [nsolid-plugin-private#3](https://github.com/nodesource/nsolid-plugin-private/issues/3).
This document covers part of that issue. It does not close it, and it does not choose
how the open PR stack gets integrated.

## What this preparation did

- Applied two fixes from the public `nsolid-console-7` branch, as working-tree changes
  rather than a branch merge:
  - `58cd2bc5b66363282b7db0bf83387ddbb2f24f7c`: on macOS, wait for the process group to be
    reaped before runtime cleanup (`packages/core/src/mcp/mcp-runtime-runner.ts` and its tests).
  - `f33a015eef061861c2950fece791228ab7487f76`: source code lookup passes the script's
    original `threadId` and its exact path (four skills under `skills/`).
- Kept every private-only change: 30-second captures, the OpenTelemetry capture guards,
  the VEX and eBPF content, and the audit code.
- Added `pnpm release:check`, a read-only check of local GA blockers (below).

## Divergence still to reconcile

The public `nsolid-console-7` branch (checked at `75d497b81d337e936af86d5a9aa91c1dfc5b31cb`)
and this private repository still differ beyond the two fixes above. That reconciliation
is still outstanding and must happen before GA. Merges between the branches are fine, but
resolve every conflict deliberately so that no change that exists on only one side gets
dropped. Audit PRs #56 to #59 are in progress separately and are not part of this
document.

### Event-source lookup companion

The `ns-analyze-event` source lookup now handles sourcemap-resolved blocked-loop
frames: read original user-owned sources in the matching workspace first; when
fetching from the running process, use the `bundled at` script and line plus its
`scriptId` when present, preserving the event's process and thread. Frames without
a bundled position keep their exact script and line.

Apply the identical `skills/ns-analyze-event/SKILL.md` change to the public
`nsolid-console-7` branch when public pushes are authorized. Keep the skill identical
across both plugins and record that companion in the Console API event-sourcemap
PR's companion list. This private preparation does not publish that companion or
claim public/private parity is already restored.

## GA checklist

The checklist module comes from sourcerer. Its final package name is
[sourcerer#2](https://github.com/nodesource/sourcerer/issues/2), and publishing it is
[sourcerer#1](https://github.com/nodesource/sourcerer/issues/1). Today `packages/core`
depends on the unpublished `0.1.0-dev.6` tarball in `packages/core/vendor/` as a
devDependency, on purpose.

Once sourcerer has published the module under its final name, and only then:

1. **Dependency.** In `packages/core/package.json`, remove the tarball devDependency and
   add the module to `dependencies` at the published exact stable version (no range, tag,
   prerelease or `file:`). Delete the tarball. See `packages/core/vendor/README.md`.
2. **Name.** If the final name differs from `@nodesource/checklist`, update the vendor
   entries in `packages/core/scripts/skill-assets.manifest.json` and the module resolver.
3. **Node floor.** Raise `engines.node` in `packages/core/package.json` to `>=22.13.0`,
   which the module declares and the skill's `--permission` calls need. Align the root
   `package.json` and the Node.js requirement in `README.md` (and other package docs, as
   they apply) in the same change.
4. **Plugin version.** No release version is chosen yet. When it is, update every
   `nsolid-plugin@<version>` pin under `skills/` in the same change.
5. **Pins and sync.** `pnpm install`, then `pnpm --dir packages/core run skills:sync`, and
   commit `package.json`, `pnpm-lock.yaml` and both vendored files together.
6. **Checks.** All must pass:
   ```bash
   pnpm release:check
   pnpm --dir packages/core run skills:check
   pnpm plugin:check
   pnpm lint && pnpm typecheck && pnpm build && pnpm test
   ```
7. **Pack.** This is a pnpm workspace, and `nsolid-pi-plugin` depends on
   `nsolid-plugin` as `workspace:*`. Only `pnpm pack` replaces that with the real
   version; `npm pack` does not, so do not use it. The `prepack` scripts build and
   materialize skills, so pack from a clean temporary clone, not your working checkout:
   ```bash
   work=$(mktemp -d)
   git clone --quiet . "$work/repo" && cd "$work/repo"   # or a fresh checkout of the release commit
   pnpm install --frozen-lockfile
   mkdir "$work/out"
   pnpm --dir packages/core pack --pack-destination "$work/out"
   pnpm --dir packages/pi-plugin pack --pack-destination "$work/out"
   ```
   Then inspect the packed manifests (`tar -xOzf <tarball> package/package.json`):
   `nsolid-pi-plugin` must list `nsolid-plugin` in `dependencies` at the exact version
   being released (no `workspace:` specifier), `nsolid-plugin` must list the checklist
   module in `dependencies`, and neither may ship a `file:` specifier. Check the file
   lists with `tar -tzf <tarball>`.
8. **Tarball install smoke.** In another empty temporary directory, outside any repo,
   run `npm init -y`, then `npm install "$work"/out/*.tgz`, installing both tarballs
   together so Pi's dependency resolves to the local `nsolid-plugin` tarball. Confirm
   `npx nsolid-plugin checklist` resolves the module instead of answering
   `CHECKLIST_UNAVAILABLE`. This step publishes nothing.

### `release:check`

`pnpm release:check` reads `packages/core/package.json` and the vendor entries in the
manifest. It fails while the vendored module is dev-only, not listed, pinned to a
range, tag, prerelease or `file:`/URL specifier, or while `engines.node` admits Node.js
below 22.13 or matches no version at all. It also fails if the manifest is malformed or
declares no package-backed asset, and exits 2 on unknown arguments. **It fails today, as expected**, with two blockers: the dev-only tarball
and the `>=22.3.0` floor. CI does not run it.

Keep this check limited to its existing manifest rules. For future one-off GA
requirements, add a checklist item here rather than another script.

A passing `release:check` only means those local checks pass. It does not show that the
module is published to the registry, that the launch is authorized, that public and
private branches are reconciled, or that the release is ready to deploy.

## No early publication

Private candidate preparation, including a candidate version bump on a private branch,
is fine. Until the launch is authorized, do not push to the public repository, publish
to npm, or add an automatic publish workflow. A publish from a development branch would
ship skills pinned to an unpublished checklist module.

## Before and after publishing

- **Clean-install smoke tests.** On a clean machine or container with no repo checkout,
  install and run the plugin on every supported harness, and on each confirm
  `nsolid-plugin checklist` resolves the module instead of answering
  `CHECKLIST_UNAVAILABLE`, and that a skill that uses the MCP server starts.
  - **Pi and OpenCode** install from npm packages, so the packed tarballs (step 8) are
    what they get.
  - **Claude Code, Codex and Antigravity** install the repository root natively (GitHub
    marketplace or `agy plugin install`), not a tarball. A tarball smoke test proves
    nothing for them: smoke each with its own native install from a local checkout or
    local marketplace of the release commit.
- **Publish evidence.** After the authorized publish, record in issue #3: the
  `npm view <package>@<version>` output for the plugin and for the checklist module
  (version, integrity, `engines`, `dependencies`), the git tag and commit published, and
  the smoke-test results per harness.
