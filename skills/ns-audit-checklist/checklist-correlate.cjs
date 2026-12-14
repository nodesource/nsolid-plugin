// checklist-correlate.cjs — Checks the vulnerabilities N|Solid found in a deployed
// app against the repository's lockfile, and writes correlation.json. Reads the
// saved list_vulnerabilities call and the nearest lockfile git tracks, from the
// audited directory up to the git root (package-lock.json, npm-shrinkwrap.json,
// pnpm-lock.yaml or yarn.lock). It runs no other program and calls no server, so
// it runs under Node's permission model with read access to the repository and
// write access to the run folder only.
//
// Usage:
//   node checklist-correlate.cjs --vulnerabilities <file> --repo <dir> --tracked <file> [--out <file>]
//
// The saved call is { "input": <the arguments sent>, "response": <the list
// returned> }, with an optional "partial" reason for a cut notice and an optional
// "observed_at". The --tracked file is what `git ls-files` printed in <repo> for
// the lockfiles git tracks: one path per line, relative to <repo>, such as
// ../../pnpm-lock.yaml. The script can't run git itself. Without --out, the
// correlation goes to stdout as JSON.

'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const USAGE = 'usage: node checklist-correlate.cjs --vulnerabilities <file> --repo <dir> --tracked <file> [--out <file>]'
// list_vulnerabilities returns at most this many findings when the call names no limit.
const DEFAULT_LIMIT = 50
// The order to pick from when one directory holds several tracked lockfiles, and
// package.json's packageManager doesn't name one: npm reads npm-shrinkwrap.json over
// package-lock.json.
const LOCKFILES = [
  { name: 'npm-shrinkwrap.json', manager: 'npm', parse: parseNpmLockfile },
  { name: 'package-lock.json', manager: 'npm', parse: parseNpmLockfile },
  { name: 'pnpm-lock.yaml', manager: 'pnpm', parse: parsePnpmLockfile },
  { name: 'yarn.lock', manager: 'yarn', parse: parseYarnLockfile },
  { name: 'bun.lock', manager: 'bun', unsupported: "isn't a lockfile format the correlation reads yet" },
  { name: 'bun.lockb', manager: 'bun', unsupported: "isn't a lockfile format the correlation reads yet" }
]
const MATCHES = ['same-version', 'other-version', 'not-in-lockfile', 'no-lockfile', 'runtime']
// "proxy-addr@2.0.7 (fixed in 2.0.8) via fastify@4.28.1": the installed name and version
// lead each entry of a finding's packages.
const PACKAGE_ENTRY = /^((?:@[^/@\s]+\/)?[^/@\s]+)@([^\s(,]+)/
// A merge left unresolved. Either side alone would read as partial data.
const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/m

function correlateError (message) {
  const error = new Error(message)
  error.code = 'CHECKLIST_CORRELATE_ERROR'
  return error
}

function isRecord (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function oneLine (value) {
  return String(value == null ? '' : value).replace(/\r\n?|\n/g, ' ').trim()
}

function errorCode (error) {
  return oneLine(error && error.code ? error.code : error)
}

function stripQuotes (value) {
  const text = String(value).trim()
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text[text.length - 1] === text[0]) {
    return text.slice(1, -1)
  }
  return text
}

// A file saved from PowerShell can be UTF-16, and an editor can add a byte order mark.
function readText (file) {
  const buffer = fs.readFileSync(file)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le').replace(/^\uFEFF/, '')
  return buffer.toString('utf8').replace(/^\uFEFF/, '')
}

function rejectConflictMarkers (text) {
  if (CONFLICT_MARKER.test(text)) throw new Error('it has git conflict markers')
}

function addVersion (packages, name, version) {
  if (typeof name !== 'string' || name === '' || typeof version !== 'string' || version === '') return
  let versions = packages.get(name)
  if (!versions) {
    versions = new Set()
    packages.set(name, versions)
  }
  versions.add(version)
}

// package-lock.json and npm-shrinkwrap.json. Versions 2 and 3 list every installed copy under
// `packages`, keyed by its path; version 1 nests them under `dependencies`.
function parseNpmLockfile (text) {
  rejectConflictMarkers(text)
  const lock = JSON.parse(text)
  if (!isRecord(lock)) throw new Error('not a JSON object')
  const packages = new Map()
  if (isRecord(lock.packages)) {
    for (const [key, entry] of Object.entries(lock.packages)) {
      // "" is the project itself.
      if (key === '' || !isRecord(entry)) continue
      // A workspace link: node_modules/<name> points at the workspace folder, whose own entry
      // holds the version. The folder can have another name, and its entry needn't repeat
      // the package's name, so the name comes from the link's key.
      if (entry.link === true) {
        const target = typeof entry.resolved === 'string' && Object.hasOwn(lock.packages, entry.resolved)
          ? lock.packages[entry.resolved]
          : null
        if (isRecord(target)) addVersion(packages, npmNameFromPath(key), target.version)
        continue
      }
      // An alias ("foo": "npm:bar@1.0.0") installs bar under node_modules/foo, and names it.
      const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : npmNameFromPath(key)
      addVersion(packages, name, entry.version)
    }
  } else if (isRecord(lock.dependencies)) {
    addNpmV1Dependencies(packages, lock.dependencies)
  }
  return packages
}

function npmNameFromPath (key) {
  const marker = 'node_modules/'
  const index = key.lastIndexOf(marker)
  return index === -1 ? null : key.slice(index + marker.length)
}

function addNpmV1Dependencies (packages, dependencies) {
  for (const [key, entry] of Object.entries(dependencies)) {
    if (!isRecord(entry)) continue
    let name = key
    let version = entry.version
    if (typeof version === 'string' && version.startsWith('npm:')) {
      const spec = version.slice(4)
      const at = spec.lastIndexOf('@')
      if (at > 0) {
        name = spec.slice(0, at)
        version = spec.slice(at + 1)
      }
    }
    addVersion(packages, name, version)
    if (isRecord(entry.dependencies)) addNpmV1Dependencies(packages, entry.dependencies)
  }
}

// pnpm-lock.yaml, read line by line: the package keys under `packages:` (and `snapshots:` in
// version 9), two spaces in. Version 5 keys are /name/version_peers, version 6 keys are
// /name@version(peers), and version 9 keys drop the leading slash. An entry's own `name:` and
// `version:` fields, written for tarball and git dependencies, win over its key.
function parsePnpmLockfile (text) {
  rejectConflictMarkers(text)
  const packages = new Map()
  let lockfileVersion = null
  let section = null
  let entry = null

  const flush = () => {
    if (entry) addVersion(packages, entry.name || entry.keyName, entry.version || entry.keyVersion)
    entry = null
  }

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (!/^\s/.test(line)) {
      flush()
      const top = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line)
      section = top ? top[1] : null
      if (section === 'lockfileVersion' && top[2]) lockfileVersion = Number.parseFloat(stripQuotes(top[2]))
      continue
    }
    if (section !== 'packages' && section !== 'snapshots') continue
    const key = /^ {2}(?! )(['"]?)(.+?)\1:(?:\s.*)?$/.exec(line)
    if (key) {
      flush()
      const parsed = parsePnpmKey(key[2], lockfileVersion !== null && lockfileVersion < 6)
      entry = { keyName: parsed && parsed.name, keyVersion: parsed && parsed.version }
      continue
    }
    const field = /^ {4}(name|version):\s+(.+?)\s*$/.exec(line)
    if (field && entry) entry[field[1]] = stripQuotes(field[2])
  }
  flush()
  return packages
}

function parsePnpmKey (raw, slashFormat) {
  let key = raw.startsWith('/') ? raw.slice(1) : raw
  const peers = key.indexOf('(')
  if (peers > 0) key = key.slice(0, peers)
  let name
  let version
  if (slashFormat) {
    const parts = key.split('/')
    const size = parts[0].startsWith('@') ? 2 : 1
    if (parts.length <= size) return null
    name = parts.slice(0, size).join('/')
    version = parts[size].split('_')[0]
  } else {
    const at = key.indexOf('@', 1)
    if (at === -1) return null
    name = key.slice(0, at)
    version = key.slice(at + 1)
  }
  // A registry package's key holds its version. Any other key (a tarball, a git commit) has
  // the version in its fields, or none to compare.
  return { name, version: /^\d/.test(version) ? version : null }
}

// yarn.lock, version 1 and Berry (2 and later). Each top-level key lists the descriptors that
// resolved to one package; its `version` field is the installed version. Berry's `resolution`
// names the package itself, which is how an alias (foo@npm:bar@^1) resolves to bar.
function parseYarnLockfile (text) {
  rejectConflictMarkers(text)
  const packages = new Map()
  let entry = null

  const flush = () => {
    if (entry && entry.version) {
      const names = entry.resolution
        ? [yarnDescriptorName(entry.resolution)]
        : entry.descriptors.map(yarnDescriptorName)
      for (const name of new Set(names)) addVersion(packages, name, entry.version)
    }
    entry = null
  }

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (!/^\s/.test(line)) {
      flush()
      if (!line.endsWith(':')) continue
      const descriptors = line.slice(0, -1).split(',')
        .map(part => part.trim().replace(/^"|"$/g, ''))
        .filter(Boolean)
      if (!descriptors.includes('__metadata')) entry = { descriptors, version: null, resolution: null }
      continue
    }
    if (!entry) continue
    const field = /^ {2}(version|resolution)(?::\s*|\s+)(.+?)\s*$/.exec(line)
    if (field) entry[field[1]] = stripQuotes(field[2])
  }
  flush()
  return packages
}

function yarnDescriptorName (descriptor) {
  const at = descriptor.indexOf('@', 1)
  if (at === -1) return null
  const range = descriptor.slice(at + 1)
  if (range.startsWith('npm:')) {
    const target = range.slice(4)
    const targetAt = target.indexOf('@', 1)
    if (targetAt > 0) return target.slice(0, targetAt)
  }
  return descriptor.slice(0, at)
}

function statKind (file) {
  try {
    return fs.statSync(file).isDirectory() ? 'directory' : 'file'
  } catch (error) {
    // Outside the --allow-fs-read grants, the permission model denies even a stat.
    if (error && error.code === 'ERR_ACCESS_DENIED') return 'denied'
    return null
  }
}

function pickLockfile (dir, found) {
  if (found.length === 1) return found[0]
  let manager = null
  try {
    const manifest = JSON.parse(readText(path.join(dir, 'package.json')))
    if (isRecord(manifest) && typeof manifest.packageManager === 'string') {
      manager = manifest.packageManager.split('@')[0]
    }
  } catch {
    // No readable package.json: fall back to the fixed order.
  }
  return found.find(candidate => candidate.manager === manager) || found[0]
}

// The nearest lockfile git tracks, from the audited directory up to the git root: a package
// of a monorepo is audited on its own, but its lockfile is the workspace's, at the root. A
// lockfile git doesn't track, such as a stray package-lock.json from an npm install in a
// pnpm workspace, is skipped and listed, never chosen. The search walks up the path as
// --repo writes it, never a resolved one, and stops at the first directory holding .git.
// That is the directory `git rev-parse --show-cdup` names, so the skill's read grant of
// "<repo>/<cdup>" covers every path read here, even when <repo> is reached through a link
// or written with another drive letter case.
function findLockfile (repoDir, tracked) {
  const untracked = []
  let dir = repoDir
  for (;;) {
    const found = LOCKFILES.filter(candidate => statKind(path.join(dir, candidate.name)) === 'file')
    const kept = found.filter(candidate => tracked.has(path.join(dir, candidate.name)))
    for (const candidate of found) {
      if (!kept.includes(candidate)) untracked.push(path.join(dir, candidate.name))
    }
    if (kept.length > 0) {
      const candidate = pickLockfile(dir, kept)
      return { file: path.join(dir, candidate.name), candidate, untracked }
    }
    // The git root holds .git, a directory or a worktree's file. Past it, or past the
    // permission grants, is another repository's.
    const parent = path.dirname(dir)
    if (statKind(path.join(dir, '.git')) || parent === dir || statKind(parent) !== 'directory') {
      return { file: null, candidate: null, untracked }
    }
    dir = parent
  }
}

function relativeTo (repoDir, file) {
  return path.relative(repoDir, file).split(path.sep).join('/')
}

// The lockfile a correlation reads. A tracked lockfile that can't be read or parsed is an
// error: its rows would otherwise rest on partial data or none.
function readLockfile (repoDir, tracked) {
  const found = findLockfile(repoDir, new Set(tracked.map(entry => path.resolve(repoDir, entry))))
  const untracked = found.untracked.map(file => relativeTo(repoDir, file))
  if (!found.file) return { path: null, packages: null, untracked }
  const relative = relativeTo(repoDir, found.file)
  // Each lockfile_error reads after the lockfile's name: "`bun.lockb` isn't a lockfile format ...".
  if (found.candidate.unsupported) return { path: relative, packages: null, error: found.candidate.unsupported, untracked }
  let text
  try {
    text = readText(found.file)
  } catch (error) {
    throw correlateError(`could not read the lockfile ${relative}: ${errorCode(error)}`)
  }
  let packages
  try {
    packages = found.candidate.parse(text)
  } catch (error) {
    throw correlateError(`could not parse the lockfile ${relative}: ${oneLine(error && error.message ? error.message : error)}`)
  }
  // A format this script misreads would otherwise mark every finding not-in-lockfile.
  if (packages.size === 0) return { path: relative, packages: null, error: 'lists no packages the correlation could read', untracked }
  return { path: relative, packages, untracked }
}

// The --tracked file: what `git ls-files` printed in <repo> for the tracked lockfiles, one
// path per line, relative to <repo>. PowerShell's redirect can save it as UTF-16.
function readTrackedLockfiles (file) {
  let text
  try {
    text = readText(file)
  } catch (error) {
    throw correlateError(`could not read ${file}: ${errorCode(error)}`)
  }
  return text.split(/\r?\n/).filter(line => line !== '')
}

function installedPackages (finding) {
  const installed = []
  if (!Array.isArray(finding.packages)) return installed
  for (const entry of finding.packages) {
    const match = typeof entry === 'string' ? PACKAGE_ENTRY.exec(entry.trim()) : null
    if (match) installed.push({ name: match[1], version: match[2] })
  }
  return installed
}

// Node.js core advisories (NODE-CORE-…) and the runtime's end of life name the package `node`:
// the runtime the processes run, which no lockfile pins.
function isRuntimeFinding (finding, name) {
  return name === 'node' && (/^NODE-/.test(String(finding.advisory)) || finding.kind === 'end-of-life')
}

function compareVersions (left, right) {
  return left.localeCompare(right, 'en', { numeric: true })
}

// One row per installed copy a finding names, in the listing's order. A finding the app
// doesn't run (resolved, or another app's) is skipped, and so is one naming no package.
function correlateFindings (response, app, packages) {
  const findings = []
  const skipped = []
  const seen = new Set()
  for (const finding of response) {
    if (!isRecord(finding)) {
      skipped.push({ advisory: null, reason: 'no-package' })
      continue
    }
    const advisory = typeof finding.advisory === 'string' ? finding.advisory : null
    if (finding.state === 'resolved') {
      skipped.push({ advisory, reason: 'resolved' })
      continue
    }
    if (typeof finding.app === 'string' && finding.app !== app) {
      skipped.push({ advisory, reason: 'other-app', app: finding.app })
      continue
    }
    const installed = installedPackages(finding)
    if (installed.length === 0) {
      skipped.push({ advisory, reason: 'no-package' })
      continue
    }
    for (const { name, version } of installed) {
      const key = JSON.stringify([advisory, name, version])
      if (seen.has(key)) continue
      seen.add(key)
      const row = {
        advisory,
        severity: typeof finding.severity === 'string' ? finding.severity : 'unknown',
        // installed, loaded or running: how far N|Solid saw the package get in the app.
        evidence: typeof finding.evidence === 'string' ? finding.evidence : 'unknown',
        package: name,
        deployed_version: version,
        lockfile_versions: [],
        match: 'no-lockfile'
      }
      if (isRuntimeFinding(finding, name)) {
        row.match = 'runtime'
      } else if (packages) {
        const versions = packages.get(name)
        if (!versions) {
          row.match = 'not-in-lockfile'
        } else {
          row.lockfile_versions = [...versions].sort(compareVersions)
          row.match = versions.has(version) ? 'same-version' : 'other-version'
        }
      }
      findings.push(row)
    }
  }
  return { findings, skipped }
}

function readSavedCall (file) {
  const label = path.basename(file)
  let text
  try {
    text = readText(file)
  } catch (error) {
    throw correlateError(`could not read ${file}: ${errorCode(error)}`)
  }
  let call
  try {
    call = JSON.parse(text)
  } catch (error) {
    throw correlateError(`${label} is not valid JSON: ${oneLine(error && error.message)}`)
  }
  if (!isRecord(call) || !isRecord(call.input)) {
    throw correlateError(`${label} must be { "input": <the arguments sent>, "response": <the list returned> }`)
  }
  if (typeof call.input.app !== 'string' || call.input.app === '') {
    throw correlateError(`${label}: input.app must name the app the listing was scoped to`)
  }
  if (!Array.isArray(call.response)) {
    throw correlateError(`${label}: response must be the list of findings list_vulnerabilities returned`)
  }
  let observedAt = typeof call.observed_at === 'string' && call.observed_at !== '' ? call.observed_at : null
  if (!observedAt) {
    // Saved right after the call, so the file's time is when N|Solid answered.
    observedAt = fs.statSync(file).mtime.toISOString().replace(/\.\d{3}Z$/, 'Z')
  }
  return { call, observedAt }
}

function partialReason (call) {
  const reasons = []
  if (Object.hasOwn(call, 'partial') && call.partial !== false) {
    reasons.push(typeof call.partial === 'string' && call.partial.trim() !== '' ? oneLine(call.partial) : 'a cut notice')
  }
  const limit = Number.isInteger(call.input.limit) && call.input.limit > 0 ? call.input.limit : DEFAULT_LIMIT
  if (call.response.length >= limit) reasons.push(`filled its limit of ${limit}`)
  return reasons.length > 0 ? reasons.join('; ') : null
}

// tracked lists the lockfiles git tracks, as `git ls-files` prints them in repoArg.
function correlate (saved, repoArg, tracked) {
  if (typeof repoArg !== 'string' || repoArg === '') throw correlateError('--repo is required')
  if (!Array.isArray(tracked)) throw correlateError('--tracked is required')
  const repoDir = path.resolve(repoArg)
  if (statKind(repoDir) !== 'directory') throw correlateError(`--repo is not a readable directory: ${repoArg}`)
  const { call, observedAt } = saved

  const correlation = {}
  if (typeof call.input.tenant === 'string' && call.input.tenant !== '') correlation.tenant = call.input.tenant
  correlation.app = call.input.app
  correlation.observed_at = observedAt
  const lockfile = readLockfile(repoDir, tracked)
  correlation.lockfile = lockfile.path
  if (lockfile.error) correlation.lockfile_error = lockfile.error
  if (lockfile.untracked.length > 0) correlation.untracked_lockfiles = lockfile.untracked
  const partial = partialReason(call)
  if (partial) correlation.partial = partial
  const { findings, skipped } = correlateFindings(call.response, call.input.app, lockfile.packages)
  correlation.findings = findings
  if (skipped.length > 0) correlation.skipped = skipped
  return correlation
}

function summarize (correlation) {
  const counts = MATCHES
    .map(match => [match, correlation.findings.filter(finding => finding.match === match).length])
    .filter(([, count]) => count > 0)
    .map(([match, count]) => `${count} ${match}`)
  const advisories = new Set(correlation.findings.map(finding => finding.advisory)).size
  const against = correlation.lockfile ? `against ${correlation.lockfile}` : 'with no tracked lockfile'
  let line = `Correlation: ${advisories} deployed findings, ${correlation.findings.length} installed packages ${against}`
  line += counts.length > 0 ? `: ${counts.join(', ')}.` : '.'
  if (correlation.lockfile_error) line += ` ${correlation.lockfile} ${correlation.lockfile_error}.`
  if (correlation.untracked_lockfiles) line += ` Skipped untracked ${correlation.untracked_lockfiles.join(', ')}.`
  if (correlation.skipped) line += ` ${correlation.skipped.length} findings skipped.`
  if (correlation.partial) line += ` Partial: ${correlation.partial}.`
  return `${line}\n`
}

function writeJsonAtomic (file, value) {
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`
  )
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600
    })
    fs.renameSync(temp, file)
  } finally {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // Best-effort cleanup; the write or rename error is the one to report.
    }
  }
}

function parseArgs (argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (!['--vulnerabilities', '--repo', '--tracked', '--out'].includes(argument)) throw correlateError(USAGE)
    const name = argument.slice(2)
    if (index + 1 >= argv.length || Object.hasOwn(options, name)) throw correlateError(USAGE)
    options[name] = argv[++index]
  }
  if (!options.vulnerabilities || !options.repo || !options.tracked || options.out === '') throw correlateError(USAGE)
  return options
}

function main (argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const saved = readSavedCall(path.resolve(options.vulnerabilities))
  const correlation = correlate(saved, options.repo, readTrackedLockfiles(path.resolve(options.tracked)))
  if (options.out) {
    try {
      writeJsonAtomic(path.resolve(options.out), correlation)
    } catch (error) {
      throw correlateError(`could not write ${options.out}: ${errorCode(error)}`)
    }
    process.stdout.write(summarize(correlation))
  } else {
    process.stdout.write(`${JSON.stringify(correlation, null, 2)}\n`)
  }
  return correlation
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`Error: ${oneLine(error && error.message ? error.message : error)}\n`)
    process.exitCode = 1
  }
}

module.exports = {
  MATCHES,
  correlate,
  correlateFindings,
  findLockfile,
  installedPackages,
  main,
  parseNpmLockfile,
  parsePnpmLockfile,
  parseYarnLockfile,
  readLockfile,
  readSavedCall,
  readTrackedLockfiles
}
