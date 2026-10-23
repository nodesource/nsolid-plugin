# Vendored files

Generated elsewhere and copied here unmodified, so the skill works offline in every
harness. Refresh both together when either source changes.

| File | Source | Version |
| --- | --- | --- |
| `adrctl.mjs` | `plugins/adr/scripts/adrctl.mjs` in `nodesource/ai-adr` (built from its TypeScript sources by `npm run build`) | 0.3.0, commit `30c9d9f`, branch `main` |
| `sourcerer-decision-pack.json` | `adr-pack/pack.json` in `nodesource/sourcerer` (generated from `checklist.yaml` by `npm run build:adr-pack`) | 0.1.0, commit `16934e0`, branch `adr-packs` |

The pack is JSON-ADR v1, the interchange format of the adrs tool. Sourcerer's
content-delivery decision is that `nsolid-plugin` bundles its content into skills at
build time. Until that build step exists, refresh by copying the two files from
checkouts of those repositories:

```sh
cp ../ai-adr/plugins/adr/scripts/adrctl.mjs skills/ns-decision-records/vendor/adrctl.mjs
cp ../sourcerer/adr-pack/pack.json skills/ns-decision-records/vendor/sourcerer-decision-pack.json
```

Then update the table above.
