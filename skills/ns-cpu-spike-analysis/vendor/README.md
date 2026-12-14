# Vendored checklist module

`checklist.mjs` is a copy of NodeSource's checklist module,
`@nodesource/checklist`, at the version that `packages/core/package.json` pins.
`checklist-prevention.cjs` runs it as `symptom <id>` to list the checklist items
that the troubleshooting guide names for a symptom. It stays vendored so the
skill works offline.

`pnpm --dir packages/core run skills:sync` copies it from the pinned package,
and `skills:check` fails when the copy differs. Never edit it by hand.
The root `README.md` ("Pins to bump when cutting a release") says how to move the pin.

## License

The checklist module is © NodeSource. Its code is licensed under the
[MIT License](https://opensource.org/license/mit). The checklist content
embedded in it (the checklist items and the troubleshooting guide) is licensed
under [CC BY-ND 4.0](https://creativecommons.org/licenses/by-nd/4.0/legalcode.en).
Anyone may use that content, commercially too, and share it unchanged with
credit to NodeSource. Nobody may publish a modified version. Adapting it for
internal use is fine. The links above have the full license texts.
