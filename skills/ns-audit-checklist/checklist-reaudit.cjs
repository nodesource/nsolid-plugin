// checklist-reaudit.cjs — Decides what a re-audit must judge again. Reads the
// previous run, the new run's scope, facts, questions and the checklist module's
// changed output, diffs the repository against the previous run's commit, and
// writes reaudit.json and verdicts/carried.json. It reads only those run
// directories and runs git; it never judges an item.
//
// Usage:
//   node checklist-reaudit.cjs --previous <prev-run-dir> --run <new-run-dir>

'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const REASON_ORDER = [
  'checklist-changed',
  'evidence-changed',
  'absence-resolved',
  'answer-changed',
  'no-previous-verdict',
  'files-changed'
]
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i
const GITLINK_MODE = '160000'
// Submodules nested deeper than this count as changed throughout rather than being diffed.
const MAX_SUBMODULE_DEPTH = 8
// A linked repository's name prefixes its paths in evidence, as in `infra:clusters/prod/api.yaml`.
// Two characters at least, so the prefix never reads as a drive letter.
const LINKED_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]+$/
// The audit's own files: step 2 rewrites applicability.yaml every run, and the runs live here.
const AUDIT_FILES = '.nsolid/checklist/'
const USAGE = 'usage: node checklist-reaudit.cjs --previous <prev-run-dir> --run <new-run-dir>'

function reauditError (message) {
  const error = new Error(message)
  error.code = 'CHECKLIST_REAUDIT_ERROR'
  return error
}

function isRecord (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function oneLine (value) {
  return String(value == null ? '' : value).replace(/\r\n?|\n/g, ' ').trim()
}

function pathProblem (value) {
  if (typeof value !== 'string') return 'must be a string'
  if (value === '') return 'must not be empty'
  if (value.includes('\\')) return 'must not contain a backslash'
  if (/^[A-Za-z]:/.test(value)) return 'must not start with a drive letter'
  if (value.startsWith('/')) return 'must not be absolute'
  if (value.split('/').includes('..')) return "must not contain a '..' segment"
  return null
}

function resolveDirectory (value, label) {
  if (typeof value !== 'string' || value === '') {
    throw reauditError(`${label} is required`)
  }
  const resolved = path.resolve(value)
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch (error) {
    throw reauditError(`could not read ${label} ${value}: ${oneLine(error && error.code ? error.code : error)}`)
  }
  if (!stat.isDirectory()) throw reauditError(`${label} is not a directory: ${value}`)
  return resolved
}

function readJson (dir, relative, required = true) {
  const file = path.join(dir, relative)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      if (!required) return null
      throw reauditError(`missing required input: ${relative}`)
    }
    throw reauditError(`could not read ${relative}: ${oneLine(error && error.code ? error.code : error)}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw reauditError(`${relative} is not valid JSON: ${oneLine(error && error.message)}`)
  }
}

function findRepoRoot (start) {
  let current = path.resolve(start)
  for (;;) {
    const candidate = path.join(current, '.nsolid')
    try {
      if (fs.statSync(candidate).isDirectory()) return current
    } catch {
      // Keep walking: a parent may hold the .nsolid directory.
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function readPreviousVerdicts (previousDir) {
  const verdictsDir = path.join(previousDir, 'verdicts')
  let entries
  try {
    entries = fs.readdirSync(verdictsDir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw reauditError(`could not read verdicts/: ${oneLine(error && error.code ? error.code : error)}`)
  }
  const names = entries
    .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
    .map(entry => entry.name)
    .sort()

  const verdicts = []
  for (const name of names) {
    const relative = `verdicts/${name}`
    const data = readJson(previousDir, relative, true)
    if (!isRecord(data) || !Array.isArray(data.verdicts)) {
      throw reauditError(`${relative} must contain a verdicts array`)
    }
    const group = typeof data.group === 'string' && data.group
      ? data.group
      : name.replace(/\.json$/, '')
    for (const verdict of data.verdicts) {
      if (!isRecord(verdict) || typeof verdict.id !== 'string' || verdict.id === '') {
        throw reauditError(`${relative}: every verdict needs an id`)
      }
      verdicts.push({ verdict, group })
    }
  }
  return verdicts
}

function verdictMap (entries) {
  const byId = new Map()
  for (const entry of entries) {
    if (!byId.has(entry.verdict.id)) byId.set(entry.verdict.id, entry)
  }
  return byId
}

function parseNameStatus (output) {
  const added = new Set()
  const changed = new Set()
  const paths = new Set()

  function record (status, first, second) {
    const letter = String(status || '').charAt(0)
    if (letter === 'R' || letter === 'C') {
      for (const file of [first, second]) {
        if (!file) continue
        paths.add(file)
        changed.add(file)
      }
      // The destination is new at its path: a runbook moved into docs/ resolves a fail by
      // absence the same as one written there.
      if (second) added.add(second)
      return
    }
    if (!first) return
    paths.add(first)
    if (letter === 'A') added.add(first)
    else changed.add(first)
  }

  if (typeof output !== 'string' || output === '') return { added, changed, paths }

  if (output.includes('\0')) {
    const parts = output.split('\0')
    let index = 0
    while (index < parts.length) {
      const status = parts[index++]
      if (!status) continue
      if (String(status).charAt(0) === 'R' || String(status).charAt(0) === 'C') {
        record(status, parts[index++], parts[index++])
      } else {
        record(status, parts[index++], null)
      }
    }
    return { added, changed, paths }
  }

  for (const line of output.split('\n')) {
    if (!line) continue
    const fields = line.split('\t')
    record(fields[0], fields[1], fields[2])
  }
  return { added, changed, paths }
}

function git (args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

function hasCommit (dir, commit) {
  try {
    git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], dir)
    return true
  } catch {
    return false
  }
}

function diffSince (repoRoot, commit) {
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit) || !hasCommit(repoRoot, commit)) {
    throw reauditError("the previous run's commit is not in this repository; run a full audit")
  }
  const diff = { added: new Set(), changed: new Set(), paths: new Set(), opaque: new Set() }
  try {
    diffInto(diff, repoRoot, commit, '', 0)
  } catch (error) {
    if (error && error.code === 'CHECKLIST_REAUDIT_ERROR') throw error
    throw reauditError(`could not diff against the previous run's commit: ${oneLine(error && error.message ? error.message : error)}`)
  }
  return diff
}

// Adds the changes in `dir` since `commit` to `diff`, with every path prefixed by `prefix`, then
// does the same inside each submodule whose pointer moved or whose checkout has changes: git diff
// from the superproject reports a submodule as one path, so evidence inside it would otherwise
// never count as changed.
function diffInto (diff, dir, commit, prefix, depth) {
  // --relative makes the paths relative to the directory holding .nsolid, as ls-files and
  // evidence paths are, and leaves out the rest of a monorepo.
  // --ignore-submodules=none: without it, a submodule whose only change is an untracked file (a
  // runbook written there and not committed) doesn't show up at all.
  const parsed = parseNameStatus(git(['diff', '--relative', '--name-status', '-z', '--ignore-submodules=none', commit, '--'], dir))
  for (const file of parsed.paths) diff.paths.add(prefix + file)
  for (const file of parsed.changed) diff.changed.add(prefix + file)
  for (const file of parsed.added) diff.added.add(prefix + file)
  // git diff leaves out files nobody has added yet, such as a runbook written since the last
  // run and not committed. They count as added, or a fail by absence would be carried forward.
  addUntracked(diff, dir, prefix)

  for (const link of changedSubmodules(git(['diff', '--relative', '--raw', '--no-renames', '--no-abbrev', '-z', '--ignore-submodules=none', commit, '--'], dir))) {
    const inner = prefix + link.path
    const innerDir = path.join(dir, ...link.path.split('/'))
    const checkedOut = link.newMode === GITLINK_MODE && isCheckout(innerDir)
    // Diff inside when the submodule existed before and its old commit is still there. Otherwise
    // nothing says what changed inside it: every path under it counts as changed, and whatever
    // is checked out there now counts as added.
    if (checkedOut && link.oldMode === GITLINK_MODE && depth < MAX_SUBMODULE_DEPTH && hasCommit(innerDir, link.oldSha)) {
      diffInto(diff, innerDir, link.oldSha, `${inner}/`, depth + 1)
      continue
    }
    diff.opaque.add(inner)
    if (checkedOut) addCheckout(diff, innerDir, `${inner}/`, depth + 1)
  }
}

// Counts every file in the checkout at `dir`, tracked or not, as changed, and as added unless
// it's deleted there now. ls-files lists a nested submodule as one path, so the files checked out
// in it are counted the same way.
function addCheckout (diff, dir, prefix, depth = 0) {
  const deleted = new Set(git(['ls-files', '--deleted', '-z'], dir).split('\0'))
  const seen = new Set()
  // -s prints "<mode> <object> <stage>\t<path>" for each entry, one per stage for a conflict.
  for (const entry of git(['ls-files', '-s', '-z'], dir).split('\0')) {
    const tab = entry.indexOf('\t')
    if (tab === -1) continue
    const file = entry.slice(tab + 1)
    if (seen.has(file)) continue
    seen.add(file)
    diff.paths.add(prefix + file)
    if (!deleted.has(file)) diff.added.add(prefix + file)
    const inner = path.join(dir, ...file.split('/'))
    if (entry.startsWith(`${GITLINK_MODE} `) && depth < MAX_SUBMODULE_DEPTH && isCheckout(inner)) {
      addCheckout(diff, inner, `${prefix + file}/`, depth + 1)
    }
  }
  addUntracked(diff, dir, prefix)
}

function addUntracked (diff, dir, prefix) {
  for (const file of git(['ls-files', '--others', '--exclude-standard', '-z'], dir).split('\0')) {
    if (!file) continue
    diff.added.add(prefix + file)
    diff.paths.add(prefix + file)
  }
}

// The submodule entries of `git diff --raw -z`: ":<old mode> <new mode> <old sha> <new sha> <status>"
// then the path, for every entry where either side is a gitlink.
function changedSubmodules (output) {
  const links = []
  const parts = String(output || '').split('\0')
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const fields = parts[index].replace(/^:/, '').split(' ')
    const file = parts[index + 1]
    if (fields.length < 5 || !file) continue
    if (fields[0] !== GITLINK_MODE && fields[1] !== GITLINK_MODE) continue
    links.push({ path: file, oldMode: fields[0], newMode: fields[1], oldSha: fields[2] })
  }
  return links
}

function isCheckout (dir) {
  try {
    return fs.realpathSync(git(['rev-parse', '--show-toplevel'], dir).trim()) === fs.realpathSync(dir)
  } catch {
    return false
  }
}

// Whether `file` is inside a submodule, or a linked repository, whose changes couldn't be listed.
function insideOpaque (diff, file) {
  if (!diff.opaque) return false
  for (const prefix of diff.opaque) {
    // A linked repository's whole prefix (`infra:`) covers every path in it.
    if (prefix.endsWith(':') ? file.startsWith(prefix) : (file === prefix || file.startsWith(`${prefix}/`))) return true
  }
  return false
}

// The previous run's commit doesn't hold what it audited when the tree had uncommitted changes.
// A fix judged then and reverted since leaves no trace in a diff against that commit, and neither
// does a runbook deleted then and restored since, so every path that was dirty counts as changed,
// and as added when it exists now. A run that was dirty without saying where can't be trusted.
function previousDirtyPaths (run, label = 'run.json') {
  if (Array.isArray(run.dirty_paths)) {
    run.dirty_paths.forEach((file, index) => {
      const problem = pathProblem(file)
      if (problem) throw reauditError(`${label} dirty_paths[${index}] ${problem}; run a full audit`)
    })
    return run.dirty_paths
  }
  if (run.dirty === false) return []
  throw reauditError(`the previous run doesn't record which files had uncommitted changes${label === 'run.json' ? '' : ` in ${label}`}; run a full audit`)
}

function addDirtyPaths (diff, dirtyPaths, root, prefix) {
  for (const listed of dirtyPaths) {
    // `git ls-files --others`, which step 0 runs, lists an untracked repository as `nested/`.
    const file = listed.replace(/\/+$/, '')
    diff.paths.add(prefix + file)
    diff.changed.add(prefix + file)
    const absolute = path.join(root, ...file.split('/'))
    if (fs.existsSync(absolute)) diff.added.add(prefix + file)
    // A submodule that was dirty shows up as one path, and its commit doesn't hold what was
    // judged inside it: everything under it counts as changed, even when it isn't checked out
    // now, and whatever is checked out there now counts as added, as a file deleted inside it
    // then and restored since would. For a file, the prefix covers only the file itself.
    diff.opaque.add(prefix + file)
    if (fs.existsSync(path.join(absolute, '.git')) && isCheckout(absolute)) addCheckout(diff, absolute, `${prefix + file}/`)
  }
}

// The other repositories a run read, such as the one holding the deployment config: each with
// the name that prefixes its evidence paths, the paths read in it, its checkout, and the commit
// and uncommitted paths that run judged. A run that read none has none.
function linkedRepos (run, label) {
  if (!isRecord(run) || run.linked === undefined) return []
  if (!Array.isArray(run.linked)) throw reauditError(`${label} linked repositories must be a list; run a full audit`)
  const names = new Set()
  return run.linked.map((entry, index) => {
    const where = `${label} linked[${index}]`
    if (!isRecord(entry)) throw reauditError(`${where} must be an object; run a full audit`)
    if (typeof entry.name !== 'string' || !LINKED_NAME_PATTERN.test(entry.name)) {
      throw reauditError(`${where} needs a name of two or more lowercase letters, digits, '.', '_' or '-', starting with a letter or digit; run a full audit`)
    }
    if (names.has(entry.name)) throw reauditError(`${where} repeats the name ${entry.name}; run a full audit`)
    names.add(entry.name)
    if (typeof entry.path !== 'string' || entry.path === '') throw reauditError(`${where} needs the path of its checkout; run a full audit`)
    const include = Array.isArray(entry.include) ? entry.include.filter(pattern => typeof pattern === 'string') : []
    return { ...entry, include }
  })
}

// The same repositories, read in the same places. Anything else changes what the judges could
// see, so the earlier verdicts can't be sorted into carried and judged again.
function sameLinked (previous, current) {
  const key = list => JSON.stringify(list
    .map(entry => [entry.name, [...entry.include].sort()])
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)))
  return key(previous) === key(current)
}

// The services a run's inventory.json lists, each as what an "every service" check walks and cites:
// its path, its entrypoints, its kind, and the Dockerfile and deployment config mapped to it. Two
// services can share a path, and a new entrypoint is code those checks never read. A service mapped
// to another manifest or Dockerfile is judged on a file its verdicts never cited, even when neither
// file changed, and one of another kind falls under other checks. The name and language are
// labels each run picks, so a rename alone changes nothing.
function inventoryServices (inventory, label) {
  if (!isRecord(inventory) || !Array.isArray(inventory.services)) {
    throw reauditError(`${label} inventory.json must hold a services list; run a full audit`)
  }
  const paths = list => Array.isArray(list) && list.every(entry => typeof entry === 'string' && entry !== '')
  return inventory.services.map((service, index) => {
    const where = `${label} inventory.json services[${index}]`
    if (!isRecord(service) || typeof service.path !== 'string' || service.path === '') {
      throw reauditError(`${where} needs a path; run a full audit`)
    }
    if (!paths(service.entrypoints)) {
      throw reauditError(`${where} needs an entrypoints list of paths; run a full audit`)
    }
    // A field left out, or written as null, is the same as none.
    if (service.deploy != null && !paths(service.deploy)) {
      throw reauditError(`${where} has a deploy that isn't a list of paths; run a full audit`)
    }
    for (const [field, named] of [['kind', 'a kind'], ['image', 'an image']]) {
      if (service[field] != null && (typeof service[field] !== 'string' || service[field] === '')) {
        throw reauditError(`${where} has ${named} that isn't a string; run a full audit`)
      }
    }
    const entrypoints = [...new Set(service.entrypoints)].sort()
    const deploy = [...new Set(service.deploy || [])].sort()
    const kind = service.kind || null
    const image = service.image || null
    const parts = [
      kind,
      entrypoints.join(', '),
      image && `image ${image}`,
      deploy.length > 0 && `deploy ${deploy.join(', ')}`
    ].filter(Boolean)
    return {
      key: JSON.stringify([service.path, entrypoints, kind, image, deploy]),
      text: parts.length > 0 ? `${service.path} (${parts.join('; ')})` : service.path
    }
  })
}

// The services in `from` that `other` doesn't list. Each match is used once, so a second service
// at a path and with entrypoints already listed still counts as added.
function servicesMissingFrom (from, other) {
  const unmatched = other.map(service => service.key)
  const missing = []
  for (const service of from) {
    const index = unmatched.indexOf(service.key)
    if (index === -1) missing.push(service.text)
    else unmatched.splice(index, 1)
  }
  return missing.sort()
}

// User-confirmed locations can turn an absence fail into a check that needs execution.
// Compare the saved profiles before carrying verdicts, regardless of the locations' order.
function elsewhereLocations (profile, label) {
  if (profile === null) return []
  if (!isRecord(profile)) throw reauditError(`${label} profile.json must contain an object; run a full audit`)
  if (profile.elsewhere === undefined) return []
  if (!Array.isArray(profile.elsewhere)) throw reauditError(`${label} profile.json elsewhere must be a list; run a full audit`)
  return [...new Set(profile.elsewhere.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.what !== 'string' || entry.what.trim() === '' ||
        typeof entry.where !== 'string' || entry.where.trim() === '') {
      throw reauditError(`${label} profile.json elsewhere[${index}] needs what and where; run a full audit`)
    }
    return JSON.stringify([entry.what, entry.where])
  }))].sort()
}

// Adds a linked repository's changes since the commit the previous run judged, each path prefixed
// with `<name>:` as its evidence is. When that commit isn't in the checkout any more, nothing says
// what changed: every path in it counts as changed, and whatever is there now counts as added.
function addLinkedDiff (diff, previous, dir) {
  const prefix = `${previous.name}:`
  const dirtyPaths = previousDirtyPaths(previous, `linked repository ${previous.name}`)
  if (!isCheckout(dir)) {
    throw reauditError(`the linked repository ${previous.name} has no git checkout at ${dir}; run a full audit`)
  }
  if (typeof previous.commit === 'string' && COMMIT_PATTERN.test(previous.commit) && hasCommit(dir, previous.commit)) {
    try {
      diffInto(diff, dir, previous.commit, prefix, 0)
    } catch (error) {
      if (error && error.code === 'CHECKLIST_REAUDIT_ERROR') throw error
      throw reauditError(`could not diff the linked repository ${previous.name}: ${oneLine(error && error.message ? error.message : error)}`)
    }
  } else {
    diff.opaque.add(prefix)
    addCheckout(diff, dir, prefix)
  }
  addDirtyPaths(diff, dirtyPaths, dir, prefix)
}

function escapeRegExp (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function globMatches (pattern, file) {
  return globMatcher(pattern)(file)
}

// A test for whether a path matches `pattern`, built once, as absenceResolved runs it over every
// added path.
function globMatcher (pattern) {
  if (typeof pattern !== 'string' || pattern === '') return () => false
  const valid = file => typeof file === 'string' && file !== ''

  if (pattern.endsWith('/')) {
    const prefix = pattern.replace(/\/+$/, '')
    return file => valid(file) && prefix !== '' && file.startsWith(`${prefix}/`)
  }
  if (!/[*?]/.test(pattern)) return file => valid(file) && file === pattern

  let source = '^'
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        index++
        if (pattern[index + 1] === '/') {
          index++
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (character === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(character)
    }
  }
  source += '$'
  const regex = new RegExp(source)
  return file => valid(file) && regex.test(file)
}

function checklistChanged (id, changed) {
  if (!isRecord(changed)) return false
  const changedIds = Array.isArray(changed.changed) ? changed.changed : []
  const addedIds = Array.isArray(changed.added) ? changed.added : []
  if (changedIds.includes(id) || addedIds.includes(id)) return true
  if (!isRecord(changed.renamed)) return false
  return Object.keys(changed.renamed).includes(id) || Object.values(changed.renamed).includes(id)
}

function resolvePreviousVerdict (id, byId, renamed) {
  if (byId.has(id)) return byId.get(id)
  if (!isRecord(renamed)) return null

  let target = id
  const seen = new Set()
  for (;;) {
    const match = Object.entries(renamed).find(([oldId, currentId]) => {
      return currentId === target && !seen.has(oldId)
    })
    if (!match) return null
    const oldId = match[0]
    seen.add(oldId)
    if (byId.has(oldId)) return byId.get(oldId)
    target = oldId
  }
}

function evidenceChanged (verdict, diff) {
  const evidence = Array.isArray(verdict.evidence) ? verdict.evidence : []
  return evidence.some(entry => {
    if (!isRecord(entry) || pathProblem(entry.path)) return false
    return diff.paths.has(entry.path) || insideOpaque(diff, entry.path)
  })
}

// A fail by absence is one that records where it searched. It can cite evidence too, such as the
// doc that says the artifact lives elsewhere, so what it searched decides, not whether it cites any.
function absenceResolved (verdict, diff) {
  if (verdict.outcome !== 'fail') return false
  const searched = Array.isArray(verdict.searched) ? verdict.searched : []
  if (searched.length === 0) return false
  const added = Array.from(diff.added)
  return searched.some(pattern => {
    if (pathProblem(pattern)) return false
    // A single file searched (README.md) may gain what was missing without being added. A
    // pattern with wildcards resolves only on an addition, or every change under src/** would.
    if (!/[*?]/.test(pattern) && !pattern.endsWith('/') && (diff.paths.has(pattern) || insideOpaque(diff, pattern))) return true
    return added.some(globMatcher(pattern))
  })
}

function answerFor (facts, questionId) {
  if (!isRecord(facts) || !isRecord(facts.answers)) return undefined
  const entry = facts.answers[questionId]
  return isRecord(entry) ? entry.answer : entry
}

function answerChanged (id, previousFacts, facts, questions) {
  const list = isRecord(questions) && Array.isArray(questions.questions) ? questions.questions : []
  return list.some(question => {
    if (!isRecord(question) || typeof question.id !== 'string') return false
    if (!Array.isArray(question.items) || !question.items.includes(id)) return false
    return answerFor(previousFacts, question.id) !== answerFor(facts, question.id)
  })
}

function unsafePathWarnings (entries) {
  const warnings = []
  const seen = new Set()

  function inspect (verdict, field, value) {
    const problem = pathProblem(value)
    if (!problem) return
    const warning = {
      id: verdict.id,
      field,
      path: typeof value === 'string' ? value : null,
      message: problem
    }
    const key = JSON.stringify(warning)
    if (seen.has(key)) return
    seen.add(key)
    warnings.push(warning)
  }

  for (const entry of entries) {
    const evidence = Array.isArray(entry.verdict.evidence) ? entry.verdict.evidence : []
    evidence.forEach((item, index) => {
      inspect(entry.verdict, `evidence[${index}].path`, isRecord(item) ? item.path : undefined)
    })
    const searched = Array.isArray(entry.verdict.searched) ? entry.verdict.searched : []
    searched.forEach((pattern, index) => {
      inspect(entry.verdict, `searched[${index}]`, pattern)
    })
  }
  return warnings
}

function cloneVerdict (verdict) {
  return JSON.parse(JSON.stringify(verdict))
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

function reaudit (previousDirArg, runDirArg) {
  const previousDir = resolveDirectory(previousDirArg, 'previous run directory')
  const runDir = resolveDirectory(runDirArg, 'run directory')
  const previousName = path.basename(previousDir)

  const previousRun = readJson(previousDir, 'run.json', true)
  if (!isRecord(previousRun)) throw reauditError('run.json must contain a JSON object')
  if (previousRun.status !== 'complete') {
    throw reauditError('the previous run is not complete; run a full audit')
  }
  if (typeof previousRun.commit !== 'string' || previousRun.commit === '') {
    throw reauditError('the previous run has no commit; run a full audit')
  }
  if (!Array.isArray(previousRun.items)) {
    throw reauditError('run.json must contain an items array')
  }

  const previousFacts = readJson(previousDir, 'facts.json', true)
  const scope = readJson(runDir, 'scope.json', true)
  const facts = readJson(runDir, 'facts.json', true)
  const questions = readJson(runDir, 'questions.json', true)
  const changed = readJson(runDir, 'changed.json', true)
  const version = readJson(runDir, 'version.json', true)

  if (!isRecord(previousFacts)) throw reauditError('previous facts.json must contain a JSON object')
  if (!isRecord(scope) || !Array.isArray(scope.items)) {
    throw reauditError('scope.json must contain an items array')
  }
  if (!isRecord(facts)) throw reauditError('facts.json must contain a JSON object')
  if (!isRecord(questions)) throw reauditError('questions.json must contain a JSON object')
  if (!isRecord(changed)) throw reauditError('changed.json must contain a JSON object')
  if (!isRecord(version)) throw reauditError('version.json must contain a JSON object')
  // A verdict file in an older schema fails score with a list of errors; say why up front instead.
  if (previousRun.schema_version === undefined) {
    throw reauditError("the previous run doesn't record its schema version; run a full audit")
  }
  if (previousRun.schema_version !== version.schema_version) {
    throw reauditError(`the previous run used schema version ${oneLine(previousRun.schema_version)} and this one uses ${oneLine(version.schema_version)}; run a full audit`)
  }
  const previousElsewhere = elsewhereLocations(readJson(previousDir, 'profile.json', false), "the previous run's")
  const elsewhere = elsewhereLocations(readJson(runDir, 'profile.json', false), "this run's")
  if (JSON.stringify(previousElsewhere) !== JSON.stringify(elsewhere)) {
    throw reauditError('the elsewhere locations changed since the previous run; run a full audit')
  }
  // The new run's run.json says which other repositories it reads. A run.json without them reads
  // none, as every run did before linked repositories.
  const previousLinked = linkedRepos(previousRun, "the previous run's")
  const linked = linkedRepos(readJson(runDir, 'run.json', false), "this run's")
  if (!sameLinked(previousLinked, linked)) {
    throw reauditError('the linked repositories, or the paths read in them, changed since the previous run; run a full audit')
  }
  // Every "every service" verdict counted the previous run's services. A service added or removed
  // since, an entrypoint added to one, or one mapped to other deployment config leaves them counting
  // the wrong set, and nothing in the diff points at those items. Without this run's inventory there's nothing to compare, so no
  // verdict is carried until step 1 writes it.
  const inventory = readJson(runDir, 'inventory.json', false)
  if (inventory === null) {
    throw reauditError('this run has no service inventory; write inventory.json as step 1 says, then run the re-audit again')
  }
  const previousInventory = readJson(previousDir, 'inventory.json', false)
  if (previousInventory === null) {
    throw reauditError('the previous run has no service inventory; run a full audit')
  }
  const before = inventoryServices(previousInventory, "the previous run's")
  const now = inventoryServices(inventory, "this run's")
  const added = servicesMissingFrom(now, before)
  const removed = servicesMissingFrom(before, now)
  if (added.length > 0 || removed.length > 0) {
    const parts = []
    if (added.length > 0) parts.push(`added ${added.join(', ')}`)
    if (removed.length > 0) parts.push(`removed ${removed.join(', ')}`)
    throw reauditError(`the services changed since the previous run (${oneLine(parts.join('; '))}); run a full audit`)
  }

  const scopeItems = []
  const seen = new Set()
  for (const item of scope.items) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') {
      throw reauditError('scope.json has an item without an id')
    }
    if (seen.has(item.id)) continue
    seen.add(item.id)
    scopeItems.push(item)
  }

  const previousEntries = readPreviousVerdicts(previousDir)
  const previousById = verdictMap(previousEntries)
  const renamed = isRecord(changed.renamed) ? changed.renamed : {}
  const warnings = unsafePathWarnings(previousEntries)

  const repoRoot = findRepoRoot(runDir)
  if (!repoRoot) {
    throw reauditError(`could not find the repository root above ${runDir} (no .nsolid directory)`)
  }
  const dirtyPaths = previousDirtyPaths(previousRun)
  const diff = diffSince(repoRoot, previousRun.commit)
  addDirtyPaths(diff, dirtyPaths, repoRoot, '')
  // Each linked repository is diffed in its checkout now, from the commit the previous run judged.
  for (const previous of previousLinked) {
    const current = linked.find(entry => entry.name === previous.name)
    addLinkedDiff(diff, previous, path.resolve(current.path))
  }
  // A verdict can rest on files it doesn't cite: a route added without the check, a second
  // Dockerfile. So a verdict is carried only when nothing changed since the previous run, in this
  // repository, its submodules or a linked one. The other reasons say which items it touches.
  const filesChanged = [...diff.paths, ...diff.opaque].some(file => !file.startsWith(AUDIT_FILES))

  const rejudge = []
  const carry = []
  const relive = []
  const carriedVerdicts = []

  for (const item of scopeItems) {
    const id = item.id
    const previous = resolvePreviousVerdict(id, previousById, renamed)
    const reasons = []

    if (checklistChanged(id, changed)) reasons.push('checklist-changed')
    if (previous && evidenceChanged(previous.verdict, diff)) reasons.push('evidence-changed')
    if (previous && absenceResolved(previous.verdict, diff)) reasons.push('absence-resolved')
    if (answerChanged(id, previousFacts, facts, questions)) reasons.push('answer-changed')
    if (!previous) reasons.push('no-previous-verdict')
    if (reasons.length === 0 && filesChanged) reasons.push('files-changed')

    reasons.sort((left, right) => REASON_ORDER.indexOf(left) - REASON_ORDER.indexOf(right))
    if (reasons.length > 0) {
      rejudge.push({ id, reasons })
      continue
    }

    carry.push(id)
    const verdict = cloneVerdict(previous.verdict)
    verdict.carried_from = previousName
    verdict.group = previous.verdict.group || previous.group
    delete verdict.live
    carriedVerdicts.push(verdict)
    if (isRecord(previous.verdict.live)) relive.push(id)
  }

  const output = {
    previous: previousName,
    commit: previousRun.commit,
    rejudge,
    carry,
    relive
  }
  if (warnings.length > 0) output.warnings = warnings

  const carried = { group: 'carried', verdicts: carriedVerdicts }
  const verdictsDir = path.join(runDir, 'verdicts')
  fs.mkdirSync(verdictsDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic(path.join(runDir, 'reaudit.json'), output)
  writeJsonAtomic(path.join(verdictsDir, 'carried.json'), carried)

  const summary = `Re-audit: ${rejudge.length} to judge again, ${carry.length} carried, ${relive.length} to query live again.\n`
  return { reaudit: output, carried, summary }
}

function parseArgs (argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument !== '--previous' && argument !== '--run') throw reauditError(USAGE)
    if (index + 1 >= argv.length) throw reauditError(USAGE)
    options[argument.slice(2)] = argv[++index]
  }
  if (!options.previous || !options.run) throw reauditError(USAGE)
  return options
}

function main (argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const result = reaudit(options.previous, options.run)
  process.stdout.write(result.summary)
  return result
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
  absenceResolved,
  answerChanged,
  checklistChanged,
  diffSince,
  evidenceChanged,
  findRepoRoot,
  globMatches,
  linkedRepos,
  main,
  parseNameStatus,
  pathProblem,
  reaudit,
  resolvePreviousVerdict
}
