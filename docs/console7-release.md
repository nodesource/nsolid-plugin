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

### One branch publishes, and it's the public one

This repository never publishes to npm. At launch:

1. Merge this branch's launch content into the public `nsolid-console-7`. That is the
   reconciliation above, done in one direction, so the public branch ends up with both
   sides.
2. On that public head, run the checks (step 6 of the GA checklist), pack (step 7) and
   smoke the tarballs (step 8).
3. Publish that head (step 9), and tag `v<version>` on it. Never tag a Console 7 version
   in this repository.

Why:

- **One version must name one skill set.** Both branches pack to tarballs with the same
  names and version (`nsolid-plugin-2.0.0-console7.0.tgz`,
  `nsolid-pi-plugin-2.0.0-console7.0.tgz`) but different contents. This branch ships 27
  skills and adds the checklist. The public branch ships 25 skills and six commits this
  branch never merged.
- **The two install paths must agree.** Claude Code, Codex and Antigravity install
  skills from the public repository. Their MCP wrapper's repair command,
  `npx -y nsolid-plugin@<version> setup`, runs the npm package. If npm held this
  branch's build, the native plugin and the CLI that repairs it would come from
  different trees under one version.
- **npm takes each version once.** A publish from here would use up `2.0.0-console7.0`,
  and the public build could not have it.
- **One tag, one tree.** Otherwise there are two `v2.0.0-console7.0` tags, one per
  repository, on different trees.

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

The checklist module is `@nodesource/checklist`; that name is settled, and the
module isn't published yet. Today `packages/core`
depends on the unpublished `0.1.0-dev.8` tarball in `packages/core/vendor/` as a
devDependency, on purpose.

Once NodeSource has published `@nodesource/checklist`, and only then:

1. **Dependency.** In `packages/core/package.json`, remove the tarball devDependency and
   add the module to `dependencies` at the published exact stable version (no range, tag,
   prerelease or `file:`). Delete the tarball. See `packages/core/vendor/README.md`.
2. **Name.** None to change: the vendor entries in
   `packages/core/scripts/skill-assets.manifest.json` and the module resolver already use
   `@nodesource/checklist`.
3. **Node floor.** Already done: `engines.node` is `>=22.13.0` in
   `packages/core/package.json` and the root `package.json`, and `README.md` states the
   same requirement. The module declares that floor and the skill's `--permission` calls
   need it. Keep the three aligned if the floor moves again.
4. **Plugin version.** The Console 7 build is `2.0.0-console7.N`, starting at
   `2.0.0-console7.0`. If that version is already on npm by then, take the next `N`, and
   update `bundle.json`, both package manifests and every `nsolid-plugin@<version>` pin
   under `skills/` in the same change (README, "Releasing a Console 7 build").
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
   npx pnpm@10 install --frozen-lockfile
   mkdir "$work/out"
   npx pnpm@10 --dir packages/core pack --pack-destination "$work/out"
   npx pnpm@10 --dir packages/pi-plugin pack --pack-destination "$work/out"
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
9. **Publish, once the launch is authorized.** Only from the public `nsolid-console-7`
   head (see "One branch publishes, and it's the public one"), in the clean clone of
   step 7. Core first, with pnpm 10, under the `console7` dist-tag only:
   ```bash
   npx pnpm@10 --filter ./packages/core publish --tag console7 --no-git-checks
   npx pnpm@10 --filter ./packages/pi-plugin publish --tag console7 --no-git-checks
   ```
   Never publish a Console 7 build under `latest` or `next`, and always pass
   `--tag console7`. Both packages set `publishConfig.tag` to `console7` as a second
   guard. It only holds with pnpm 10 and older: they hand the tarball to `npm publish`,
   which honors the field. pnpm 11 and later publish on their own and ignore it. Then
   check that `npm view nsolid-plugin dist-tags` and `npm view nsolid-pi-plugin dist-tags`
   show the new version under `console7` and `latest` unchanged.

### `release:check`

`pnpm release:check` reads `packages/core/package.json` and the vendor entries in the
manifest. It fails while the vendored module is dev-only, not listed, pinned to a
range, tag, prerelease or `file:`/URL specifier, or while `engines.node` admits Node.js
below 22.13 or matches no version at all. It also fails if the manifest is malformed or
declares no package-backed asset, and exits 2 on unknown arguments. **It fails today, as expected**, with one blocker: the dev-only tarball.
The Node floor is already `>=22.13.0`. CI does not run it.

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
  (version, integrity, `engines`, `dependencies`), `npm view nsolid-plugin dist-tags` and
  `npm view nsolid-pi-plugin dist-tags` showing the build on `console7` and `latest`
  unchanged, the git tag and commit published, and the smoke-test results per harness.
