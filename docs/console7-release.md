# Console 7 release

How a Console 7 build of the plugin is checked, packed and published. It started as the
private preparation for [nsolid-plugin-private#3](https://github.com/nodesource/nsolid-plugin-private/issues/3),
whose launch content is merged into this branch.

## One branch publishes: this one

Only this branch, `nsolid-console-7`, publishes a Console 7 build. Its head is what gets
checked (step 6), packed (step 7), smoke-tested (step 8) and published (step 9), and
`v<version>` is tagged on that commit. The private repository never publishes to npm and
never tags a Console 7 version.

Why:

- **One version must name one skill set.** Both repositories pack to tarballs with the same
  names and version (`nsolid-plugin-<version>.tgz`, `nsolid-pi-plugin-<version>.tgz`), so
  only one of them may publish it.
- **The two install paths must agree.** Claude Code, Codex and Antigravity install
  skills from this repository. Their MCP wrapper's repair command,
  `npx -y nsolid-plugin@<version> setup`, runs the npm package. If npm held the private
  repository's build, the native plugin and the CLI that repairs it would come from
  different trees under one version.
- **npm takes each version once.** A publish from the private repository would use up the
  version, and this branch's build could not have it.
- **One tag, one tree.** Otherwise there are two `v<version>` tags, one per repository, on
  different trees.

## GA checklist

The checklist module is `@nodesource/checklist`, published on npm from
`nodesource/sourcerer` with a provenance attestation.

1. **Dependency.** Done: `packages/core/package.json` lists `@nodesource/checklist` in
   `dependencies` at `1.0.1`, an exact stable version (no range, tag, prerelease or
   `file:`), and the development tarball is gone. The project `.npmrc` sends the
   `@nodesource` scope to the public registry, so a user config that maps it elsewhere
   doesn't break `pnpm install`.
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
5. **Pins and sync.** Done for `1.0.1`. If the pin moves again: `pnpm install`, then
   `pnpm --dir packages/core run skills:sync`, and commit `package.json`,
   `pnpm-lock.yaml` and the vendored files together.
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
9. **Publish, once the launch is authorized.** Only from this branch's head
   (see "One branch publishes: this one"), in the clean clone of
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
declares no package-backed asset, and exits 2 on unknown arguments. It passes since the pin to `1.0.1`. CI does not run it.

Keep this check limited to its existing manifest rules. For future one-off GA
requirements, add a checklist item here rather than another script.

A passing `release:check` only means those local checks pass. It does not show that the
module is published to the registry, that the launch is authorized, that public and
private branches are reconciled, or that the release is ready to deploy.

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
