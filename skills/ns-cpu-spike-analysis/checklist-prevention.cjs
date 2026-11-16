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
// --repo (default: the current directory) up to the git root. With no saved
// audit, the section has no verdicts and points to ns-audit-checklist.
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
      outcomes
    }
  }
  return null
}

// Each item with the latest run's outcome for it, or null when that run didn't
// judge it (out of scope, or renamed since a run on another checklist version).
function joinVerdicts (lookup, run) {
  return {
    checklistVersion: lookup.checklistVersion,
    symptom: lookup.symptom,
    audit: run
      ? { run: run.stamp, dir: run.dir, commit: run.commit, checklistVersion: run.checklistVersion }
      : null,
    items: lookup.items.map(item => ({
      ...item,
      verdict: run ? (run.outcomes.get(item.id) ?? null) : null
    }))
  }
}

function cell (text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function renderSection (joined, repo = process.cwd()) {
  const lines = ['## What would have prevented this', '']
  lines.push(`The checklist items that sourcerer's troubleshooting guide names for "${cell(joined.symptom.title)}":`, '')
  if (joined.audit) {
    lines.push('| Item | Priority | Latest audit |', '|---|---|---|')
    for (const item of joined.items) {
      lines.push(`| ${cell(item.title)} (\`${item.id}\`) | ${cell(item.priority)} | ${item.verdict ? `\`${item.verdict}\`` : 'not judged'} |`)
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
