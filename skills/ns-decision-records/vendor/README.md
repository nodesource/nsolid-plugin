# Vendored files

Vendored unmodified so the skill works offline in every harness. `adrctl.mjs` is copied
by hand; `checklist-decision-pack.json` is synced from the pinned `@nodesource/checklist`
package.

| File | Source | Version |
| --- | --- | --- |
| `adrctl.mjs` | `plugins/adr/scripts/adrctl.mjs` in `nodesource/ai-adr` (built from its TypeScript sources by `npm run build`) | 0.3.0, commit `30c9d9f`, branch `main` |
| `checklist-decision-pack.json` | `pack.json` in the pinned `@nodesource/checklist` package, a development build of the checklist module | the version `packages/core/package.json` pins |

The pack is JSON-ADR v1, the interchange format of the adrs tool.
`pnpm --dir packages/core run skills:sync` copies it from the pinned package into this
directory, and `skills:check` fails when the copy differs, so it is no longer copied by
hand. It stays vendored so the skill works offline. The pack refreshes with the pinned
package: update the tarball as described in `packages/core/vendor/README.md`, run
`pnpm install`, then `skills:sync`.

## License

`checklist-decision-pack.json` is the checklist module's decision pack,
© NodeSource, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode.en)
(`CC-BY-4.0`). Anyone may use, share and adapt it, commercially too, with credit
to NodeSource, so the ADRs imported from it may be edited freely. The rest of the
checklist content, which `checklist.mjs` carries in the other skills, stays under
CC BY-ND 4.0. The link above has the full license text.

## Refreshing adrctl.mjs

Copy it from a checkout of `nodesource/ai-adr` after building its TypeScript sources:

```sh
cp ../ai-adr/plugins/adr/scripts/adrctl.mjs skills/ns-decision-records/vendor/adrctl.mjs
```

Then update its row above. The pack refreshes with the pinned package; see above.
