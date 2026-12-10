# Vendored files

Vendored unmodified so the skill works offline in every harness. `adrctl.mjs` and
`../templates/adr-repo/` are copied by hand; `checklist-decision-pack.json` is synced
from the pinned `@nodesource/checklist` package.

| File | Source | Version |
| --- | --- | --- |
| `adrctl.mjs` | `plugins/adr/scripts/adrctl.mjs` in `nodesource/ai-adr` (built from its TypeScript sources by `npm run build`) | 0.3.0, commit `30c9d9f`, branch `main` |
| `../templates/adr-repo/` | `plugins/adr/templates/adr-repo/` in `nodesource/ai-adr`. `adrctl init` copies it into a new decision repository, and looks for it at `../templates/adr-repo` from `adrctl.mjs`. | 0.3.0, commit `30c9d9f`, branch `main` |
| `checklist-decision-pack.json` | `pack.json` in the pinned `@nodesource/checklist` package | the version `packages/core/package.json` pins |

The pack is JSON-ADR v1, the interchange format of the adrs tool.
`pnpm --dir packages/core run skills:sync` copies it from the pinned package into this
directory, and `skills:check` fails when the copy differs, so it is no longer copied by
hand. It stays vendored so the skill works offline. The pack refreshes with the pinned
package: set the new exact version in `packages/core/package.json`, run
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

Copy it and its template from a checkout of `nodesource/ai-adr` after building its
TypeScript sources:

```sh
cp ../ai-adr/plugins/adr/scripts/adrctl.mjs skills/ns-decision-records/vendor/adrctl.mjs
rm -rf skills/ns-decision-records/templates/adr-repo
cp -R ../ai-adr/plugins/adr/templates/adr-repo skills/ns-decision-records/templates/adr-repo
```

Copy both from the same commit, then update their rows above.
`packages/core/test/unit/skills/adrctl-init.test.ts` fails if `adrctl init` can't find
the template. The pack refreshes with the pinned package; see above.
