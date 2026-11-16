# Vendored checklist module

`checklist.mjs` is a development build of sourcerer's checklist module, version
`0.1.0-dev.6`, from `nodesource/sourcerer`. The package name,
`@nodesource/checklist`, is a placeholder until
[sourcerer#2](https://github.com/nodesource/sourcerer/issues/2) settles the final
name.

`packages/core` pins the build as a **devDependency**,
`@nodesource/checklist@file:vendor/nodesource-checklist-0.1.0-dev.6.tgz`.
`pnpm --dir packages/core run skills:sync` copies `checklist.mjs` from the
installed package into this directory, and `skills:check` fails when the copy
differs from the pinned package. Refresh it by updating the tarball and the pin
in `packages/core/package.json`, running `pnpm install`, and then running
`skills:sync`; never edit this copy by hand.
