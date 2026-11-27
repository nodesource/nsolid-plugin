# Vendored checklist module

`nodesource-checklist-0.1.0-dev.8.tgz` is a development build of NodeSource's checklist
module, whose decision pack names its entries `urn:nodesource:…` and is licensed
CC BY 4.0. It is **not published** to npm. Its package
name is `@nodesource/checklist`.

The plugin pins this exact tarball so that the `checklist` subcommand and the contract
tests in `test/unit/checklist-contract.test.ts` run the same artifact. It is a
**devDependency**, `file:vendor/nodesource-checklist-0.1.0-dev.8.tgz`, and the lockfile records
the tarball's sha512 integrity
(`xg9PNKNUi1gstYzaPlhrywfM1uGgvEe64kM4bY6ArNXi/8QbNIJIz45e1rGrghRG7ulVYBEBa7xr7F/D1sUuRQ==`).

## License

The checklist module is © NodeSource. Its code is licensed under the
[MIT License](https://opensource.org/license/mit). The checklist content
embedded in it (the checklist items and the troubleshooting guide) is licensed
under [CC BY-ND 4.0](https://creativecommons.org/licenses/by-nd/4.0/legalcode.en).
Anyone may use that content, commercially too, and share it unchanged with
credit to NodeSource. Nobody may publish a modified version. Adapting it for
internal use is fine. The links above have the full license texts. The skills
that ship a copy of `checklist.mjs` carry the same notice in their
`vendor/README.md`.

The module's decision pack, `pack.json`, is © NodeSource too, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en): anyone
may use, share and adapt it, commercially too, with credit to NodeSource.
`ns-decision-records` ships it as `vendor/checklist-decision-pack.json`, with
that notice in its `vendor/README.md`. So the plugin's license is
`MIT AND CC-BY-ND-4.0 AND CC-BY-4.0`.

## Replaced at GA

When NodeSource publishes the checklist module, remove this tarball and move the package
from `devDependencies` to `dependencies`, pinned to the published exact version, then run
`pnpm install`. The module declares `engines: node >=22.13` (the lockfile records it), while
`packages/core` says `>=22.3`: in the same change, raise `packages/core`'s floor to 22.13,
which the skill's `--permission` calls need anyway, or install on Node 22.3 to 22.12 warns
and gets a module that may not run. Nothing else in the plugin should need to change: the subcommand resolves
`@nodesource/checklist/checklist.mjs` and the tests use that same resolver.

## Refreshing the tarball

1. Build the package in the checklist's source repository, from a clean checkout at the commit to ship:
   `pnpm --dir web install --frozen-lockfile`, then
   `npm run build:package -- --version <new version>`. It writes
   `dist/nodesource-checklist-<new version>.tgz`, with the commit in `description`.
2. Replace this directory's tarball with the new one.
3. Bump the version in the file name **and** in `packages/core/package.json`.
4. Run `pnpm install` from the repo root and commit the updated lockfile. Confirm the
   lockfile records the new sha512 integrity.
5. Run `pnpm --dir packages/core run skills:sync` and commit the vendored copies it
   updates with the rest.

## Why a devDependency

A `file:` dependency can't be published: the consumer has no `vendor/` to resolve it
against. A local `npm pack` and `npm install` of the plugin with the tarball in
`dependencies` failed with `ENOENT` looking for
`node_modules/<package>/vendor/nodesource-checklist-0.1.0-dev.5.tgz`, and listing `vendor/`
in `files` didn't help, since the specifier is resolved against the package source. So
until the module publishes, it stays a devDependency: a publish from this branch never
ships the `file:` specifier, and in a published build `nsolid-plugin checklist` answers
`CHECKLIST_UNAVAILABLE` (exit 3) instead of breaking the install. The skill doesn't depend
on it at runtime: it runs the copy synced into its own folder.
