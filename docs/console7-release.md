# Console 7 release

How a Console 7 build of the plugin is checked, packed and published.

## One branch publishes: this one

Only this branch, `nsolid-console-7`, publishes a Console 7 build. Its head is what gets
checked (step 6), packed (step 7), smoke-tested (step 8) and published (step 9), and
`v<version>` is tagged on that commit. Claude Code, Codex and Antigravity install the
plugin from this branch, and their MCP wrapper's repair command,
`npx -y nsolid-plugin@<version> setup`, runs the npm package, so both must come from
the same tree. npm takes each version once.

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
9. **Publish, once the launch is authorized.** Merge into `nsolid-console-7`, then tag
   the merge commit `v<version>` while it's still the branch's tip, and push the tag:
   ```bash
   git tag v<version> <commit>
   git push origin v<version>
   ```
   The tag runs `.github/workflows/publish.yml`. It checks that the tag matches both
   packages' version and that the commit is the tip of `nsolid-console-7`: native installs
   take the tip, so npm gets the same code. It runs step 6's checks,
   packs (step 7), checks the packed manifests, runs step 8's install smoke test and keeps
   the tarballs as the run's `packages-<version>` artifact. Then a second job, the only one
   with an OIDC token, checks the branch's tip again and stages those tarballs on
   npm under the `console7` dist-tag, with provenance: `nsolid-plugin` first, then
   `nsolid-pi-plugin`. A staged package isn't installable yet. A maintainer approves each
   one with 2FA, `nsolid-plugin` first, under Staged Packages on npmjs.com, or with
   `npm stage list` and `npm stage approve <stage-id>`. Then check that
   `npm view nsolid-plugin dist-tags` and `npm view nsolid-pi-plugin dist-tags` show the new
   version under `console7` and `latest` unchanged.

   The workflow has no npm token. npm's trusted publishing accepts it because each
   package's trusted publisher on npmjs.com names this repository and `publish.yml`. An
   owner of each package sets that up once, on npmjs.com: the package's settings, Trusted
   publishing, GitHub Actions, repository `nodesource/nsolid-plugin`, workflow
   `publish.yml`, allowed to stage only.

   npm takes each version once, so don't re-run a run that staged `nsolid-plugin` and then
   failed. First approve the staged `nsolid-plugin`, and check that
   `npm view nsolid-plugin@<version> version` prints the version: `nsolid-pi-plugin` depends
   on that exact version, and can't be installed while it's still staged. Then check that
   the tag is still the branch's tip:
   `git ls-remote https://github.com/nodesource/nsolid-plugin.git refs/heads/nsolid-console-7 refs/tags/v<version>`
   must print the same commit on both lines. If it doesn't, the branch has moved since the
   run, so the artifact is no longer what branch installs get: don't publish
   `nsolid-pi-plugin` by hand, and release the new tip as the next version instead. If it
   does, publish the rest by hand from the run's artifact with a maintainer's npm login:
   `npm publish ./nsolid-pi-plugin-<version>.tgz --access public --tag console7`. It has no
   provenance attestation. If the run failed before staging anything, fix the cause, delete
   the tag, and tag the fixed commit with the next version.

   Never publish a Console 7 build under `latest` or `next`, and always pass
   `--tag console7`. Both packages set `publishConfig.tag` to `console7` as a second
   guard, and the workflow checks it.

### `release:check`

`pnpm release:check` reads `packages/core/package.json` and the vendor entries in the
manifest. It fails while the vendored module is dev-only, not listed, pinned to a
range, tag, prerelease or `file:`/URL specifier, or while `engines.node` admits Node.js
below 22.13 or matches no version at all. It also fails if the manifest is malformed or
declares no package-backed asset, and exits 2 on unknown arguments. It passes since the pin to `1.0.1`. CI does not run it.

Keep this check limited to its existing manifest rules. For future one-off GA
requirements, add a checklist item here rather than another script.

A passing `release:check` only means those local checks pass. It does not show that the
module is published to the registry, that the launch is authorized, or that the release
is ready to deploy.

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
- **Publish evidence.** After the authorized publish, record in the release PR: the
  `npm view <package>@<version>` output for the plugin and for the checklist module
  (version, integrity, `engines`, `dependencies`), `npm view nsolid-plugin dist-tags` and
  `npm view nsolid-pi-plugin dist-tags` showing the build on `console7` and `latest`
  unchanged, the git tag and commit published, and the smoke-test results per harness.
