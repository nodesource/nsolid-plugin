# Vendored checklist module

`checklist.mjs` is a development build of NodeSource's checklist module, version
`0.1.0-dev.6`. Its package name is `@nodesource/checklist`.

`packages/core` pins the build as a **devDependency**,
`@nodesource/checklist@file:vendor/nodesource-checklist-0.1.0-dev.6.tgz`.
`pnpm --dir packages/core run skills:sync` copies `checklist.mjs` from the
installed package into this directory, and `skills:check` fails when the copy
differs from the pinned package. Refresh it by updating the tarball and the pin
in `packages/core/package.json`, running `pnpm install`, and then running
`skills:sync`; never edit this copy by hand.

## License

The checklist module is © NodeSource. Its code is licensed under the
[MIT License](https://opensource.org/license/mit). The checklist content
embedded in it (the checklist items and the troubleshooting guide) is licensed
under [CC BY-ND 4.0](https://creativecommons.org/licenses/by-nd/4.0/legalcode.en).
Anyone may use that content, commercially too, and share it unchanged with
credit to NodeSource. Nobody may publish a modified version. Adapting it for
internal use is fine. The links above have the full license texts.
