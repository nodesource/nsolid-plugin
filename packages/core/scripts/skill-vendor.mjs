// Validates and resolves manifest entries that vendor a file from a pinned npm
// dependency into one or more skills. Used by sync-shared-skill-assets.mjs;
// kept apart so tests can import it without running the sync.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

// x.y.z or x.y.z-prerelease, with no range, tag, file:, npm:, or build metadata.
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

// file:vendor/<file>-<version>.tgz, with the version parsed from the file name.
// The file name cannot contain a slash, backslash, or colon, so a directory or
// a path outside vendor/ never matches.
const VENDOR_TARBALL = /^file:vendor\/[^/\\:]+-(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)\.tgz$/

// A tarball is accepted only from devDependencies: in dependencies, a published
// install would look for vendor/ and fail with ENOENT.
function parsePinnedVersion (spec, { allowTarball }) {
  if (EXACT_VERSION.test(spec)) return spec
  const match = allowTarball ? VENDOR_TARBALL.exec(spec) : null
  return match === null ? null : match[1]
}

function validateRelativePath (label, field, value, minSegments) {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`VENDOR: ${label}: ${field} must be a non-empty relative path`)
  }
  const segments = value.split('/')
  const unsafe =
    isAbsolute(value) ||
    value.includes(':') ||
    value.includes('\\') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  if (unsafe) {
    const where = field === 'file' ? 'the package' : 'a skill'
    throw new Error(`VENDOR: ${label}: ${field} "${value}" must be a relative path inside ${where}`)
  }
  if (segments.length < minSegments) {
    throw new Error(`VENDOR: ${label}: ${field} "${value}" must be "<skill>/<path>" with at least ${minSegments} segments`)
  }
  return segments
}

export function parseVendorEntry (label, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`VENDOR: ${label}: entry must be an object with package, file, and to`)
  }
  const { package: packageName, file, to } = value
  if (typeof packageName !== 'string' || packageName === '') {
    throw new Error(`VENDOR: ${label}: package must be a non-empty string`)
  }
  validateRelativePath(label, 'file', file, 1)
  if (!Array.isArray(to) || to.length === 0) {
    throw new Error(`VENDOR: ${label}: to must be a non-empty array of "<skill>/<path>" strings`)
  }
  for (const destination of to) {
    validateRelativePath(label, 'to', destination, 2)
  }
  return { label, package: packageName, file, to: [...to] }
}

function findInstalledPackageDir (coreDir, repoRoot, packageName) {
  let current = resolve(coreDir)
  const stop = resolve(repoRoot)
  for (;;) {
    const candidate = join(current, 'node_modules', packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (current === stop) return null
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export function resolveVendorSource ({ coreDir, repoRoot, entry }) {
  const {
    dependencies = {},
    devDependencies = {},
  } = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8'))
  const inDependencies = Object.hasOwn(dependencies, entry.package)
  const pinnedSpec = inDependencies ? dependencies[entry.package] : devDependencies[entry.package]
  const expected = `${entry.package} must be an exact version in packages/core dependencies or devDependencies, or a file:vendor/<file>-<version>.tgz tarball in devDependencies`
  if (pinnedSpec === undefined) {
    throw new Error(`VENDOR: ${entry.label}: ${expected} (not listed)`)
  }
  const pinned = parsePinnedVersion(pinnedSpec, { allowTarball: !inDependencies })
  if (pinned === null) {
    const where = inDependencies && VENDOR_TARBALL.test(pinnedSpec) ? ' in dependencies' : ''
    throw new Error(`VENDOR: ${entry.label}: ${expected} (found "${pinnedSpec}"${where})`)
  }

  const packageDir = findInstalledPackageDir(coreDir, repoRoot, entry.package)
  if (packageDir === null) {
    throw new Error(`VENDOR: ${entry.label}: ${entry.package} is not installed. Run pnpm install.`)
  }

  const installed = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version
  if (installed !== pinned) {
    throw new Error(`VENDOR: ${entry.label}: installed ${entry.package}@${installed} but packages/core pins ${pinned}. Run pnpm install.`)
  }

  const segments = validateRelativePath(entry.label, 'file', entry.file, 1)
  const source = join(packageDir, ...segments)
  if (!existsSync(source) || !statSync(source).isFile()) {
    throw new Error(`VENDOR: ${entry.label}: ${entry.package}@${pinned} does not contain ${entry.file}`)
  }
  return { source, version: installed }
}

export function vendorDestinations ({ skillsDir, entry }) {
  return entry.to.map((to) => {
    const segments = validateRelativePath(entry.label, 'to', to, 2)
    const skillDir = join(skillsDir, segments[0])
    if (!existsSync(skillDir) || !statSync(skillDir).isDirectory()) {
      throw new Error(`VENDOR: ${entry.label}: skills/${segments[0]}/ does not exist`)
    }
    return { to, dest: join(skillsDir, ...segments) }
  })
}
