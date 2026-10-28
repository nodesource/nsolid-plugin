# Vendored checklist module

`nodesource-checklist-0.1.0-dev.5.tgz` is a development build of sourcerer's checklist
module (built from `nodesource/sourcerer@c7d3785`). It is **not published** to npm. The
package name, `@nodesource/checklist`, is a placeholder until
[sourcerer#2](https://github.com/nodesource/sourcerer/issues/2) settles the final name.

The plugin pins this exact tarball so that the `checklist` subcommand and the contract
tests in `test/unit/checklist-contract.test.ts` run the same artifact. It is a
**devDependency**, `file:vendor/nodesource-checklist-0.1.0-dev.5.tgz`, and the lockfile records
the tarball's sha512 integrity
(`DygPfYD64BlYYMJZqOpf8drpBAH7WnGJ2Vwh4PJ77DItVqgZPYYSNEqiwM3ZROzgfHErymUNBd1qOzhXbOOC1w==`).

## Replaced at GA

When sourcerer publishes the checklist module, remove this tarball and move the package
from `devDependencies` to `dependencies`, pinned to the published exact version, then run
`pnpm install`. The module declares `engines: node >=22.13` (the lockfile records it), while
`packages/core` says `>=22.3`: in the same change, raise `packages/core`'s floor to 22.13,
which the skill's `--permission` calls need anyway, or install on Node 22.3 to 22.12 warns
and gets a module that may not run. Nothing else in the plugin should need to change: the subcommand resolves
`@nodesource/checklist/checklist.mjs` and the tests use that same resolver.

## Refreshing the tarball

1. Build the checklist module in sourcerer.
2. Run `npm pack` in its package directory.
3. Replace this directory's tarball with the new one.
4. Bump the version in the file name **and** in `packages/core/package.json`.
5. Run `pnpm install` from the repo root and commit the updated lockfile. Confirm the
   lockfile records the new sha512 integrity.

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
