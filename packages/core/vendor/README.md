# Vendored checklist module

`nodesource-checklist-0.1.0-dev.6.tgz` is a development build of sourcerer's checklist
module (built from `nodesource/sourcerer@5a69eb0`, the `nsolid-7-adr` branch, which adds `get` and `symptom`). It is **not published** to npm. The
package name, `@nodesource/checklist`, is a placeholder until
[sourcerer#2](https://github.com/nodesource/sourcerer/issues/2) settles the final name.

The plugin pins this exact tarball so that the `checklist` subcommand and the contract
tests in `test/unit/checklist-contract.test.ts` run the same artifact. It is a
**devDependency**, `file:vendor/nodesource-checklist-0.1.0-dev.6.tgz`, and the lockfile records
the tarball's sha512 integrity
(`YAz8xULZ8fSy4H/J6LpEvsja013sM/e5/liRjeh2aXtwAjnU/sNqUJkK2QfDCV4kINvtGouqOkjWhn2eYzN+hA==`).

## Replaced at GA

When sourcerer publishes the checklist module, remove this tarball and move the package
from `devDependencies` to `dependencies`, pinned to the published exact version, then run
`pnpm install`. The module declares `engines: node >=22.13` (the lockfile records it), while
`packages/core` says `>=22.3`: in the same change, raise `packages/core`'s floor to 22.13,
which the skill's `--permission` calls need anyway, or install on Node 22.3 to 22.12 warns
and gets a module that may not run. Nothing else in the plugin should need to change: the subcommand resolves
`@nodesource/checklist/checklist.mjs` and the tests use that same resolver.

## Refreshing the tarball

1. Build the checklist module in sourcerer. Sourcerer has no package directory yet, so
   assemble one in an empty `package/` folder, from a sourcerer checkout at the commit to
   ship (no sourcerer commit is needed):
   - set `version` in sourcerer's `package.json` to the new version, for the build only:
     the build embeds it as `PACKAGE_VERSION`, which `version` prints;
   - `node scripts/build-checklist-module.js <package>/checklist.mjs`, then
     `chmod 755` it;
   - `npm run build:adr-pack`, then copy `adr-pack/pack.json` and
     `schema/verdict-file.schema.json` (into `<package>/schema/`);
   - copy `package.json` from the current tarball, with the new `version` and the
     sourcerer commit in `description`;
   - restore sourcerer's `package.json`.
2. Run `npm pack` in that folder.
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
