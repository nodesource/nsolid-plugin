#!/usr/bin/env node

// checklist-prevention.cjs — The "What would have prevented this" section of an
// incident report: the checklist items sourcerer's troubleshooting guide names
// for a symptom, each with its verdict from this repository's latest audit when
// there is one.
//
// Usage:
//   node checklist-prevention.cjs <symptom-id> [--repo <dir>] [--json]
//
// Runs the vendored checklist module (vendor/checklist.mjs, beside this script)
// as `symptom <id>` under Node's permission model, so it works offline. Then it
// reads the newest complete run under .nsolid/checklist/runs/, looked for from
// --repo (default: the current directory) up to the git root. Each verdict is
// the result that audit scored: a live result from N|Solid decides an item over
// the source check, as it does in the audit report. With no saved audit, the
// section has no verdicts and points to ns-audit-checklist.
//
// Prints the Markdown section, or JSON with --json. Exits 1 with the reason on
// stderr when the module can't run or the symptom isn't in the guide.

'use strict'

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const MODULE_PATH = path.join(__dirname, 'vendor', 'checklist.mjs')
const USAGE = 'usage: node checklist-prevention.cjs <symptom-id> [--repo <dir>] [--json]'

function parseArgs (argv) {
  const args = { symptom: '', repo: process.cwd(), json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') args.json = true
    else if (a === '--repo') args.repo = argv[++i] ?? ''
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
      commit: typeof run.commit === 'string' ? run.commit : null,
      checklistVersion: typeof run.checklist_version === 'string' ? run.checklist_version : null,
      outcomes,
      live: liveStatuses(path.join(runsDir, name))
    }
  }
  return null
}

// The result a run scored for one item: `verdict` is what the audit report
// shows, `source` the source check's outcome, and `live` the live status that
// decided it over the source check, if any. All three are null when the run
// didn't judge the item.
function auditResult (run, id) {
  const source = run ? (run.outcomes.get(id) ?? null) : null
  const live = source && run.live ? (run.live.get(id) ?? null) : null
  const verdict = live === 'confirmed' ? 'pass' : live === 'no-signal' ? 'fail' : source
  return { verdict, source, live }
}

// Each item with the latest run's result for it, or null when that run didn't
// judge it (out of scope, or renamed since a run on another checklist version).
function joinVerdicts (lookup, run) {
  return {
    checklistVersion: lookup.checklistVersion,
    symptom: lookup.symptom,
    audit: run
      ? { run: run.stamp, dir: run.dir, commit: run.commit, checklistVersion: run.checklistVersion }
      : null,
    items: lookup.items.map(item => ({ ...item, ...auditResult(run, item.id) }))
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
  lines.push(`The checklist items that sourcerer's troubleshooting guide names for "${cell(joined.symptom.title)}":`, '')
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
    lines.push(`Verdicts from the latest audit, \`${where}\`${commit}.`)
    if (joined.audit.checklistVersion && joined.checklistVersion && joined.audit.checklistVersion !== joined.checklistVersion) {
      lines.push(`That audit used checklist ${joined.audit.checklistVersion}, and this guide is ${joined.checklistVersion}: an item renamed since shows as not judged.`)
    }
    lines.push('Run the `ns-audit-checklist` skill to audit the repository again.')
  } else {
    lines.push('This repository has no saved audit. The `ns-audit-checklist` skill checks these items and the rest of the checklist.')
  }
  return lines.join('\n') + '\n'
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  const lookup = lookupSymptom(args.symptom)
  const joined = joinVerdicts(lookup, latestCompleteRun(findRunsDir(args.repo)))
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
  findRunsDir,
  joinVerdicts,
  latestCompleteRun,
  lookupSymptom,
  parseArgs,
  renderSection
}
