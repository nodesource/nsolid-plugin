#!/usr/bin/env node
/**
 * Fail when shipped files change without a new release version.
 *
 * The native plugin installs from `main`, and its MCP wrapper tells users to run
 * `npx nsolid-plugin@<version>`, so `main` must not differ from the release it names.
 *
 * Usage:
 *   node scripts/check-version-bump.mjs <base> <candidate>
 */

import { execFileSync } from 'node:child_process'

// Files and directories users receive, from the repository root (native plugins)
// or from npm (`files` in each package.json), plus the direct inputs of those builds:
// core's prepack compiles with both tsconfig.json files, and the Pi package's prepack
// runs sync-plugin-assets.mjs, which imports plugin-generators.mjs. The root
// package.json counts because its `type` decides how Node loads mcp-wrapper.js.
// The pnpm files count too: the lockfile pins the TypeScript that compiles core, .npmrc
// controls the lifecycle scripts, and the workspace file resolves Pi's `workspace:*`.
// Package READMEs are left out on purpose: a docs-only change needs no release.
const SHIPPED = [
  '.agents/plugins/marketplace.json',
  '.claude-mcp.json',
  '.claude-plugin',
  '.codex-plugin',
  '.mcp.json',
  '.npmrc',
  'bundle.json',
  'mcp_config.json',
  'package.json',
  'packages/core/bundle.json',
  'packages/core/package.json',
  'packages/core/scripts',
  'packages/core/src',
  'packages/core/tsconfig.json',
  'packages/pi-plugin/index.js',
  'packages/pi-plugin/package.json',
  'plugin.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'scripts/mcp-wrapper.js',
  'scripts/plugin-generators.mjs',
  'scripts/sync-plugin-assets.mjs',
  'skill-assets',
  'skills',
  'tsconfig.json',
]

function git (...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function fail (message, files = []) {
  // JSON.stringify keeps a newline in a file name from forging a CI log command.
  console.error([`version check FAILED: ${message}`, ...files.map((file) => `  ${JSON.stringify(file)}`)].join('\n'))
  process.exit(1)
}

function resolveCommit (rev) {
  try {
    return git('rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`).trim()
  } catch (err) {
    return fail(`cannot resolve commit ${JSON.stringify(rev)}. ${err.stderr || err.message}`)
  }
}

// --no-renames reports a move as a deletion plus an addition, so moving a file
// out of a shipped path still counts.
function shippedChanges (from, to) {
  return git('diff-tree', '-r', '-z', '--name-only', '--no-renames', '--no-relative', from, to,
    '--', ...SHIPPED.map((path) => `:(top)${path}`)).split('\0').filter(Boolean)
}

function readVersion (commit, label) {
  let version
  try {
    version = JSON.parse(git('show', `${commit}:bundle.json`)).version
  } catch (err) {
    return fail(`cannot read bundle.json at ${label}. ${err.stderr || err.message}`)
  }
  // npm rejects a version part above Number.MAX_SAFE_INTEGER.
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) ||
    !version.split('.').map(Number).every(Number.isSafeInteger)) {
    return fail(`bundle.json version at ${label} is ${JSON.stringify(version)}, not a plain x.y.z with parts up to ${Number.MAX_SAFE_INTEGER}.`)
  }
  return version
}

function isNewer (version, than) {
  const a = version.split('.').map(Number)
  const b = than.split('.').map(Number)
  const i = a.findIndex((part, index) => part !== b[index])
  return i !== -1 && a[i] > b[i]
}

const [baseRev, candidateRev, ...extra] = process.argv.slice(2)
if (!baseRev || !candidateRev || extra.length > 0) {
  fail('usage: node scripts/check-version-bump.mjs <base> <candidate>')
}

const base = resolveCommit(baseRev)
const candidate = resolveCommit(candidateRev)

const changed = shippedChanges(base, candidate)
// Return before looking at tags: `main` may already differ from its tag, and
// that must not block a change that ships nothing.
if (changed.length === 0) {
  console.log('version check OK: no shipped files changed.')
  process.exit(0)
}

const baseVersion = readVersion(base, 'the base')
const version = readVersion(candidate, 'the candidate')
if (!isNewer(version, baseVersion)) {
  fail(`shipped files changed, but bundle.json version ${version} is not newer than ${baseVersion} on the base. Release a new version. Changed files:`, changed)
}

// shortcut: a tag stands in for "published", so a version on npm without a tag is missed; query npm if that happens.
const tag = `v${version}`
if (git('tag', '--list', tag).trim()) {
  // Compare contents, not commits: the release is published before the squash merge that gets tagged.
  const differs = shippedChanges(resolveCommit(`refs/tags/${tag}`), candidate)
  if (differs.length > 0) {
    fail(`version ${version} is already released as tag ${tag} with different shipped files. Release a new version. Files that differ:`, differs)
  }
}

console.log(`version check OK: ${baseVersion} -> ${version}, ${changed.length} shipped file(s) changed.`)
