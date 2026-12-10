// Finds the local package.json blockers that keep packages/core from a GA
// release. Used by release-check.mjs; kept apart so tests can import it
// without running the CLI.
//
// A clean result only means these local manifest checks pass. It says nothing
// about registry publication, launch authorization, public/private
// reconciliation or deployment readiness.

import semver from 'semver'
import { parseVendorEntry } from './skill-vendor.mjs'

// The vendored checklist module declares engines node >=22.13, and the skill's
// --permission calls need it too.
export const MIN_NODE = '22.13.0'

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Splits the manifest's vendor entries (the object entries; array entries are
// shared files with no package behind them) into valid package declarations
// and problems, using the same validation as skills:sync.
function readVendorEntries (manifest) {
  if (!isPlainObject(manifest)) {
    return { names: [], problems: ['skill-assets.manifest.json must be a JSON object of asset entries'] }
  }
  const names = new Set()
  const problems = []
  for (const [label, value] of Object.entries(manifest)) {
    if (Array.isArray(value)) continue
    try {
      names.add(parseVendorEntry(label, value).package)
    } catch (error) {
      problems.push(`skill-assets.manifest.json has an invalid package declaration: ${error.message}`)
    }
  }
  return { names: [...names].sort(), problems }
}

// Package names come from the vendor entries in skill-assets.manifest.json, so
// a rename there is picked up here.
export function vendoredPackages (manifest) {
  return readVendorEntries(manifest).names
}

// A published install needs a plain exact stable version: no range, tag,
// prerelease, file:, npm:, git or URL specifier.
function isExactStable (spec) {
  return typeof spec === 'string' && semver.valid(spec) === spec && semver.prerelease(spec) === null
}

function dependencyBlockers (pkg, name) {
  const dependencies = pkg.dependencies ?? {}
  const devDependencies = pkg.devDependencies ?? {}
  const runtime = Object.hasOwn(dependencies, name)
  const dev = Object.hasOwn(devDependencies, name)
  const blockers = []

  if (!runtime && !dev) {
    blockers.push(`${name} is not listed in dependencies; it must be a runtime dependency pinned to a published exact stable version`)
    return blockers
  }
  if (!runtime) {
    blockers.push(`${name} is dev-only ("${devDependencies[name]}" in devDependencies); move it to dependencies, pinned to a published exact stable version`)
    return blockers
  }
  if (!isExactStable(dependencies[name])) {
    blockers.push(`${name} is "${dependencies[name]}" in dependencies; it must be an exact stable version (x.y.z), not a range, tag, prerelease or file/URL specifier`)
  }
  if (dev) {
    blockers.push(`${name} is also listed in devDependencies ("${devDependencies[name]}"); remove the dev entry`)
  }
  return blockers
}

function nodeEngineBlockers (pkg) {
  const range = pkg.engines?.node
  if (typeof range !== 'string' || range.trim() === '') {
    return [`engines.node is missing; it must exclude Node.js below ${MIN_NODE}`]
  }
  if (semver.validRange(range) === null) {
    return [`engines.node "${range}" is not a valid semver range`]
  }
  if (semver.minVersion(range) === null) {
    return [`engines.node "${range}" matches no Node.js version; it must be satisfiable, with a floor of >=${MIN_NODE}`]
  }
  if (semver.intersects(range, `<${MIN_NODE}`)) {
    return [`engines.node "${range}" admits Node.js below ${MIN_NODE}; raise the floor to >=${MIN_NODE}`]
  }
  return []
}

export function findReleaseBlockers ({ pkg, manifest }) {
  // Fails closed: with no valid package-backed asset, no dependency would be
  // checked and the result would pass vacuously.
  const { names, problems } = readVendorEntries(manifest)
  const blockers = [...problems]
  if (problems.length === 0 && names.length === 0) {
    blockers.push('skill-assets.manifest.json declares no package-backed skill assets, so no dependency was checked')
  }
  for (const name of names) {
    blockers.push(...dependencyBlockers(pkg, name))
  }
  blockers.push(...nodeEngineBlockers(pkg))
  return blockers
}
