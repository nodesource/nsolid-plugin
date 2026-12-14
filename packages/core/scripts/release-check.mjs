#!/usr/bin/env node
// Read-only, opt-in check for the local package.json blockers that keep
// packages/core from a GA release. Exits 1 while any remain. It is not part of
// CI: during development the checklist module is an intentional dev-only
// tarball, so this check is expected to fail until GA.
//
// Usage: node scripts/release-check.mjs [--core-dir <dir>]

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findReleaseBlockers } from './release-blockers.mjs'

const USAGE = 'usage: node scripts/release-check.mjs [--core-dir <dir>]'

// Accepts no arguments, or exactly `--core-dir <dir>`. Anything else is a usage
// error, so a typo never runs the check against the wrong directory.
const args = process.argv.slice(2)
let coreDir
if (args.length === 0) {
  coreDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
} else if (args.length === 2 && args[0] === '--core-dir' && args[1] !== '' && !args[1].startsWith('-')) {
  coreDir = resolve(args[1])
} else {
  console.error(`release:check: invalid arguments: ${JSON.stringify(args)}`)
  console.error(USAGE)
  process.exit(2)
}

const LIMITS = 'A passing check covers only these local package.json checks. It does not show that the ' +
  'dependency is published to the registry, that the launch is authorized, that public and private ' +
  'branches are reconciled, or that the release is ready to deploy. See docs/console7-release.md.'

let blockers
try {
  const pkg = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(coreDir, 'scripts', 'skill-assets.manifest.json'), 'utf8'))
  blockers = findReleaseBlockers({ pkg, manifest })
} catch (error) {
  console.error(`release:check: ${error.message}`)
  process.exit(2)
}

if (blockers.length > 0) {
  console.error(`release:check: ${blockers.length} local release blocker(s):`)
  for (const blocker of blockers) console.error(`  - ${blocker}`)
  console.error(LIMITS)
  process.exit(1)
}

console.log('release:check: no local release blockers found.')
console.log(LIMITS)
