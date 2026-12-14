#!/usr/bin/env node

// checklist-prevention.cjs — The "What would have prevented this" section of an
// incident report: the checklist items NodeSource's production-readiness
// checklist names for a symptom, each with its verdict from the incident app's
// latest audit when there is one.
//
// Usage:
//   node checklist-prevention.cjs <symptom-id> --app <name> [--tenant <id>] [--repo <dir>] [--json]
//
// Runs the vendored checklist module (vendor/checklist.mjs, beside this script)
// as `symptom <id>` under Node's permission model, so it works offline. Then it
// reads the newest complete run under .nsolid/checklist/runs/, looked for from
// --repo (default: the current directory) up to the git root. Its verdicts are
// shown only when that audit is --app's: the app the audit recorded from
// N|Solid, or else the app its repository named at the commit the audit
// recorded, read as workspace-delta.cjs reads it. When that commit isn't in the
// checkout, or the files that name the app had uncommitted changes when the
// audit ran, the audit's verdicts are left out. Another app's passes and fails
// say nothing about this incident.
// Each verdict is the result that audit scored: a live result from N|Solid
// decides an item over the source check, as it does in the audit report. Live
// results count only when the audit ran them against --tenant, the incident's
// tenant: staging's alert rules say nothing about production. Otherwise each
// verdict is the source check's, which judges the code and so holds for any
// tenant. With no saved audit, or another app's, the section has no verdicts
// and points to ns-audit-checklist.
//
// Prints the Markdown section, or JSON with --json. Exits 1 with the reason on
// stderr when the module can't run or the symptom isn't in the guide.

'use strict'

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { discoverWorkspaceIdentity, isWorkspaceIdentityFile } = require('./workspace-delta.cjs')

const MODULE_PATH = path.join(__dirname, 'vendor', 'checklist.mjs')
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i
const USAGE = 'usage: node checklist-prevention.cjs <symptom-id> --app <name> [--tenant <id>] [--repo <dir>] [--json]'

function parseArgs (argv) {
  const args = { symptom: '', app: '', tenant: '', repo: process.cwd(), json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') args.json = true
    else if (a === '--repo') args.repo = argv[++i] ?? ''
    else if (a === '--app') args.app = (argv[++i] ?? '').trim()
    else if (a === '--tenant') args.tenant = (argv[++i] ?? '').trim()
    else if (!args.symptom) args.symptom = a
    else throw new Error(`unexpected argument: ${a}`)
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(args.symptom) || !args.repo) throw new Error(USAGE)
  return args
}

// The module's own error message, from its JSON on stderr, or the raw text.
function moduleError (result) {
  const text = (result.stderr || '').trim()
  try {
    const parsed = JSON.parse(text)
    if (parsed && parsed.error && parsed.error.message) return parsed.error.message
  } catch {}
  if (/bad option: --permission/.test(text)) return 'the checklist module needs Node.js 22.13 or later'
  return text || `the checklist module exited with ${result.status}`
}

// The guide's entry for one symptom id: its title and checklist items.
function lookupSymptom (symptomId, modulePath = MODULE_PATH) {
  if (!fs.existsSync(modulePath)) throw new Error(`the checklist module is missing: ${modulePath}`)
  const result = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${modulePath}`, modulePath, 'symptom', symptomId
  ], { encoding: 'utf8', timeout: 60_000 })
  if (result.error) throw new Error(`the checklist module didn't run: ${result.error.message}`)
  if (result.status !== 0) throw new Error(moduleError(result))
  const output = JSON.parse(result.stdout)
  // A query also matches aliases and titles; an incident skill passes an exact id.
  const symptom = (output.symptoms || []).find(entry => entry.id === symptomId)
  if (!symptom) throw new Error(`the troubleshooting guide has no symptom "${symptomId}"`)
  return {
    checklistVersion: output.checklist_version,
    symptom: { id: symptom.id, title: symptom.title },
    items: (symptom.checklist_items || []).map(item => ({ id: item.id, title: item.title, priority: item.priority }))
  }
}

// A path with its symlinks resolved, so a start under /var and git's root under
// /private/var (macOS) compare equal.
function realPath (dir) {
  try {
    return fs.realpathSync(dir)
  } catch {
    return path.resolve(dir)
  }
}

function samePath (a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function gitRoot (dir) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' })
  return result.status === 0 ? realPath(result.stdout.trim()) : null
}

// git's stdout, or null when it fails.
function git (args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return result.status === 0 ? result.stdout : null
}

// A reader of the files under `dir` as `commit` held them, for
// discoverWorkspaceIdentity, or null when that commit isn't in the checkout.
// `dir` may be a package inside the repository, so paths take its prefix.
function revisionFiles (dir, commit) {
  if (!COMMIT_PATTERN.test(commit)) return null
  if (git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], dir) == null) return null
  const prefix = git(['rev-parse', '--show-prefix'], dir)
  if (prefix == null) return null
  const tree = `${commit}:${prefix.replace(/\n$/, '')}`
  return {
    // Only files: `git show` prints a directory as a listing.
    list () {
      const output = git(['ls-tree', '-z', tree], dir)
      if (!output) return []
      return output.split('\0').filter(Boolean).flatMap(entry => {
        const tab = entry.indexOf('\t')
        return entry.slice(0, tab).split(' ')[1] === 'blob' ? [entry.slice(tab + 1)] : []
      })
    },
    read (relativePath) {
      return git(['show', `${tree}${relativePath}`], dir)
    }
  }
}

function isDirectory (dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

// The nearest .nsolid/checklist/runs from `start` up to the git root, as
// ns-audit-checklist keeps it at the directory that holds .nsolid. Outside a git
// repository only `start` itself is looked at, so an unrelated .nsolid higher
// up, in a home directory say, is never read.
function findRunsDir (start) {
  let dir = realPath(path.resolve(start))
  const root = gitRoot(dir)
  for (;;) {
    const runs = path.join(dir, '.nsolid', 'checklist', 'runs')
    if (isDirectory(runs)) return runs
    if (!root || samePath(dir, root)) return null
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// The live status that decides each item, from the run's verdicts/*.json:
// run.json keeps only the source check's outcome. The checklist module scores
// `confirmed` as a pass and `no-signal` as a fail whatever the source check
// said, and keeps the first verdict for an id, in file-name order. An unreadable
// file is skipped.
function liveStatuses (runDir) {
  const statuses = new Map()
  const dir = path.join(runDir, 'verdicts')
  let names
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
      .map(entry => entry.name)
      .sort()
  } catch {
    return statuses
  }
  const seen = new Set()
  for (const name of names) {
    let group
    try {
      group = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    } catch {
      continue
    }
    if (!group || !Array.isArray(group.verdicts)) continue
    for (const verdict of group.verdicts) {
      if (!verdict || typeof verdict.id !== 'string' || seen.has(verdict.id)) continue
      seen.add(verdict.id)
      const status = verdict.live && verdict.live.status
      if (status === 'confirmed' || status === 'no-signal') statuses.set(verdict.id, status)
    }
  }
  return statuses
}

// The paths the run had uncommitted changes in, relative to the directory that
// holds .nsolid, as the audit records them, or null when it didn't record them.
// As in a re-audit, a run that was dirty without saying where can't be trusted,
// and one that recorded neither is not known to be clean.
function dirtyPaths (run) {
  if (Array.isArray(run.dirty_paths)) {
    return run.dirty_paths.every(file => typeof file === 'string') ? run.dirty_paths : null
  }
  return run.dirty === false ? [] : null
}

// The newest run whose run.json is complete and lists its items. Run folders are
// UTC stamps, so the name that sorts last is the newest. An unfinished or
// unreadable run is skipped, never an error.
function latestCompleteRun (runsDir) {
  if (!runsDir) return null
  let names
  try {
    names = fs.readdirSync(runsDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return null
  }
  for (const name of names.sort().reverse()) {
    let run
    try {
      run = JSON.parse(fs.readFileSync(path.join(runsDir, name, 'run.json'), 'utf8'))
    } catch {
      continue
    }
    if (!run || run.status !== 'complete' || !Array.isArray(run.items)) continue
    const outcomes = new Map()
    for (const item of run.items) {
      if (item && typeof item.id === 'string' && typeof item.outcome === 'string') outcomes.set(item.id, item.outcome)
    }
    return {
      stamp: name,
      dir: path.join(runsDir, name),
      // The directory that holds .nsolid: what the audit covered.
      root: path.resolve(runsDir, '..', '..', '..'),
      commit: typeof run.commit === 'string' ? run.commit : null,
      dirtyPaths: dirtyPaths(run),
      checklistVersion: typeof run.checklist_version === 'string' ? run.checklist_version : null,
      app: typeof run.app === 'string' && run.app.trim() ? run.app.trim() : null,
      tenant: typeof run.tenant === 'string' && run.tenant.trim() ? run.tenant.trim() : null,
      outcomes,
      live: liveStatuses(path.join(runsDir, name))
    }
  }
  return null
}

function quoted (name) {
  return `\`${String(name).replace(/`/g, "'")}\``
}

// Why `run` can't be shown as `app`'s audit, or null when it can. The app the
// audit recorded from N|Solid decides. An audit that recorded none is the app
// its directory named at the commit it recorded, the one name
// workspace-delta.cjs settles on: VS Code's `nsolid.mappedApp`, else
// package.json's `nsolid.app` or NSOLID_APP in its env, compose or Dockerfile,
// else package.json's `name`. A name those override is not the repository's
// app. The directory is the one that holds .nsolid, so a package's audit reads
// the package's own files, as workspace-delta.cjs does from inside it. The
// checkout's own files are never read: after a branch switch or a rename they
// name another app. Without that commit, the audit isn't shown, nor when any of
// those files had uncommitted changes when the audit ran, or it didn't record
// which files had: the commit then may not hold the app the audit saw.
//
// Names compare exactly. N|Solid reports an app under the name NSOLID_APP or
// package.json gives it, so `api.prod` and `api-prod` are two apps.
function auditMismatch (run, app) {
  if (!run) return null
  if (!app) return 'no app was named to tie it to the incident'
  if (run.app) return run.app === app ? null : `it audited ${quoted(run.app)}, not ${quoted(app)}`
  if (!run.commit) return 'it recorded no app, and no commit to read its app from'
  const commit = `commit ${quoted(run.commit.slice(0, 7))}`
  if (!run.dirtyPaths) return `it recorded no app, and not which files had uncommitted changes, so its ${commit} may not name the app it saw`
  const dirty = run.dirtyPaths.filter(isWorkspaceIdentityFile)
  if (dirty.length > 0) {
    return `it recorded no app, and ${dirty.map(quoted).join(', ')} had uncommitted changes, so its ${commit} may not name the app it saw`
  }
  const files = revisionFiles(run.root, run.commit)
  if (!files) return `it recorded no app, and its ${commit} isn't in this checkout to read its app from`
  const { name } = discoverWorkspaceIdentity(run.root, files)
  if (!name) return `nothing in its repository at ${commit} names ${quoted(app)}`
  return name === app ? null : `its repository at ${commit} was ${quoted(name)}, not ${quoted(app)}`
}

// Why `run`'s live results can't count for an incident in `tenant`, or null
// when they can. The audit's live tier ran against the one tenant it recorded,
// and production and staging are usually separate tenants, so a live result
// counts only for that exact tenant. An audit that recorded none ran no live
// tier.
function liveMismatch (run, tenant) {
  if (!run) return null
  if (!run.tenant) return 'the audit recorded no N|Solid tenant'
  if (!tenant) return `its live results are from tenant ${quoted(run.tenant)}, and no tenant was named for this incident`
  return run.tenant === tenant ? null : `its live results are from tenant ${quoted(run.tenant)}, not ${quoted(tenant)}`
}

// The result a run scored for one item: `verdict` is what the audit report
// shows, `source` the source check's outcome, and `live` the live status that
// decided it over the source check, if any. All three are null when the run
// didn't judge the item. Without `useLive`, the source check decides.
function auditResult (run, id, useLive) {
  const source = run ? (run.outcomes.get(id) ?? null) : null
  const live = source && useLive && run.live ? (run.live.get(id) ?? null) : null
  const verdict = live === 'confirmed' ? 'pass' : live === 'no-signal' ? 'fail' : source
  return { verdict, source, live }
}

// Each item with the latest run's result for it, or null when that run didn't
// judge it (out of scope, or renamed since a run on another checklist version).
// With `skipped`, the reason that run isn't the incident app's, no verdicts.
// `incident` is the incident's app and tenant: its live results count only
// for the tenant the audit recorded.
function joinVerdicts (lookup, run, skipped = null, incident = {}) {
  const shown = skipped ? null : run
  const liveSkipped = liveMismatch(shown, incident.tenant || null)
  return {
    checklistVersion: lookup.checklistVersion,
    symptom: lookup.symptom,
    audit: shown
      ? {
          run: shown.stamp,
          dir: shown.dir,
          commit: shown.commit,
          checklistVersion: shown.checklistVersion,
          // The audit is the incident app's, so with no app recorded it is that one.
          app: shown.app || incident.app || null,
          tenant: shown.tenant,
          liveSkipped
        }
      : null,
    auditSkipped: run && skipped ? { run: run.stamp, dir: run.dir, reason: skipped } : null,
    items: lookup.items.map(item => ({ ...item, ...auditResult(shown, item.id, !liveSkipped) }))
  }
}

function cell (text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

// An item's "Latest audit" cell: the scored result, and when a live result
// decided it, which one and what the source check said if it differs.
function auditCell (item) {
  if (!item.verdict) return 'not judged'
  const result = `\`${cell(item.verdict)}\``
  if (!item.live) return result
  const how = item.live === 'confirmed' ? 'confirmed live' : 'no live signal'
  if (item.source === item.verdict) return `${result} (${how})`
  return `${result} (${how}; the source check said \`${cell(item.source)}\`)`
}

function renderSection (joined, repo = process.cwd()) {
  const lines = ['## What would have prevented this', '']
  lines.push(`The checklist items that NodeSource's production-readiness checklist names for "${cell(joined.symptom.title)}":`, '')
  if (joined.audit) {
    lines.push('| Item | Priority | Latest audit |', '|---|---|---|')
    for (const item of joined.items) {
      lines.push(`| ${cell(item.title)} (\`${item.id}\`) | ${cell(item.priority)} | ${auditCell(item)} |`)
    }
  } else {
    lines.push('| Item | Priority |', '|---|---|')
    for (const item of joined.items) lines.push(`| ${cell(item.title)} (\`${item.id}\`) | ${cell(item.priority)} |`)
  }
  lines.push('')
  if (joined.audit) {
    const where = path.relative(repo, joined.audit.dir).split(path.sep).join('/') || '.'
    const commit = joined.audit.commit ? ` on commit \`${joined.audit.commit.slice(0, 7)}\`` : ''
    const app = joined.audit.app ? ` of app ${quoted(joined.audit.app)}` : ''
    const tenant = joined.audit.tenant ? ` on N|Solid tenant ${quoted(joined.audit.tenant)}` : ''
    lines.push(`Verdicts from the latest audit${app}${tenant}, \`${where}\`${commit}.`)
    if (joined.audit.liveSkipped) {
      lines.push(`Each verdict is the source check's, which judges the code and so holds for any tenant: ${joined.audit.liveSkipped}.`)
    }
    if (joined.audit.checklistVersion && joined.checklistVersion && joined.audit.checklistVersion !== joined.checklistVersion) {
      lines.push(`That audit used checklist ${joined.audit.checklistVersion}, and this guide is ${joined.checklistVersion}: an item renamed since shows as not judged.`)
    }
    lines.push('Run the `ns-audit-checklist` skill to audit the repository again.')
  } else if (joined.auditSkipped) {
    const where = path.relative(repo, joined.auditSkipped.dir).split(path.sep).join('/') || '.'
    lines.push(`No verdicts from the latest audit, \`${where}\`: ${joined.auditSkipped.reason}. The \`ns-audit-checklist\` skill checks these items in the app's own repository.`)
  } else {
    lines.push('This repository has no saved audit. The `ns-audit-checklist` skill checks these items and the rest of the checklist.')
  }
  return lines.join('\n') + '\n'
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  const lookup = lookupSymptom(args.symptom)
  const run = latestCompleteRun(findRunsDir(args.repo))
  const joined = joinVerdicts(lookup, run, auditMismatch(run, args.app), { app: args.app, tenant: args.tenant })
  if (args.json) process.stdout.write(JSON.stringify(joined, null, 2) + '\n')
  else process.stdout.write(renderSection(joined, path.resolve(args.repo)))
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`checklist-prevention: ${error.message}\n`)
    process.exitCode = 1
  }
}

module.exports = {
  auditMismatch,
  findRunsDir,
  joinVerdicts,
  latestCompleteRun,
  liveMismatch,
  lookupSymptom,
  parseArgs,
  renderSection
}
