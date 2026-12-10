// render-checklist-report.cjs — Turns a checklist run directory into the saved
// Markdown report and the chat summary. Reads only the run directory, writes the
// report with saveReport(), completes run.json atomically, and prints the
// summary. The checklist module owns every score and item; this file only renders.
//
// Usage:
//   node render-checklist-report.cjs <run-dir>

'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { reportTimestamp, saveReport } = require('./report-output.cjs')

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const LIVE_RESULT_STATUSES = new Set(['confirmed', 'no-signal'])
// The outcomes the module scores in the static tier: a partial for half its weight.
const STATIC_OUTCOMES = new Set(['pass', 'partial', 'fail'])
const GROUP_ORDER = ['code', 'security', 'delivery', 'runtime', 'operations', 'governance']
const ACTION_KIND_ORDER = ['scanner', 'tests', 'compiler', 'live-request', 'drill', 'ci']
const CORRELATION_MATCHES = ['same-version', 'other-version', 'not-in-lockfile', 'no-lockfile', 'runtime']
// The Lockfile column for a package with no lockfile versions, by match.
const CORRELATION_LOCKFILE_TEXT = { 'no-lockfile': 'not checked', runtime: 'the Node.js runtime' }
const SKIPPED_REASON_TEXT = {
  resolved: 'resolved',
  'other-app': 'for another app',
  'no-package': 'naming no installed package'
}
const MAX_SCOPE_LABELS = 3
const FOOTER = "`.nsolid/checklist/applicability.yaml` can be committed so the team's answers carry over to the next run. Run files, this report included, are ignored by `runs/.gitignore`."

function reportError (message) {
  const error = new Error(message)
  error.code = 'CHECKLIST_REPORT_ERROR'
  return error
}

function oneLine (value) {
  return String(value == null ? '' : value).replace(/\r\n?|\n/g, ' ').trim()
}

function stripControlCharacters (value) {
  return String(value == null ? '' : value)
    .split('')
    .map(character => {
      const code = character.charCodeAt(0)
      return (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127)
        ? '\uFFFD'
        : character
    })
    .join('')
}

function escapeMarkdown (value) {
  return stripControlCharacters(value)
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\r\n?|\n/g, ' ')
}

// Only for the checklist's own prose (descriptions, pitches), whose code spans, bold and links
// are meant to render. Text from anywhere else goes through escapeMarkdown.
function escapeInlineMarkdown (value) {
  return stripControlCharacters(value)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r\n?|\n/g, ' ')
}

const ABBREVIATION = /\b(?:e\.g|i\.e|vs|etc|cf|approx|art)\.$/i
const SENTENCE_START = /^\s+["'“‘(*_`[]*[A-Z0-9`]/

// The first sentence of the checklist's prose, so a description, pitch or observe text adds a line
// to the report rather than a paragraph. A period inside a code span (`fs.readFileSync`) or after
// an abbreviation (e.g., vs.) doesn't end the sentence; closing quotes, brackets and emphasis stay
// with it. Bold markers are dropped, so a cut can't leave one open.
function firstSentence (value) {
  const text = String(value == null ? '' : value).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
  let inCode = false
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (character === '`') inCode = !inCode
    if (inCode || !'.!?'.includes(character)) continue
    let end = index + 1
    while (end < text.length && '"\'”’)]*_'.includes(text[end])) end++
    if (end === text.length) return text
    if (!SENTENCE_START.test(text.slice(end))) continue
    if (ABBREVIATION.test(text.slice(0, index + 1))) continue
    return text.slice(0, end)
  }
  return text
}

function inlineCode (value) {
  const text = String(value == null ? '' : value).replace(/\r\n?|\n/g, ' ')
  const runs = text.match(/`+/g) || []
  const fence = '`'.repeat(Math.max(1, ...runs.map(run => run.length + 1)))
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

function isRecord (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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

function isInside (parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function stampForRunDir (runDir, now) {
  const base = path.basename(runDir)
  return TIMESTAMP_PATTERN.test(base) ? base : reportTimestamp(now || new Date())
}

function statusText (status) {
  return String(status || 'unknown').replace(/-/g, ' ')
}

function notesOf (entry) {
  return Array.isArray(entry && entry.notes)
    ? entry.notes.filter(note => typeof note === 'string' && note.length > 0)
    : []
}

function formatScoreLine (entry) {
  const score = isRecord(entry) ? entry : {}
  const label = escapeMarkdown(score.label || score.name || 'Score')
  if (score.percent === null || score.percent === undefined) {
    // The module's note may already start with "not scored this run:"; don't say it twice.
    const note = (notesOf(score)[0] || '').replace(/^not scored this run:\s*/i, '')
    return `${label}: not scored this run (${note ? escapeMarkdown(note) : 'no items'})`
  }

  let line = `${label}: ${escapeMarkdown(score.percent)}% (${escapeMarkdown(score.passed)}/${escapeMarkdown(score.scored)} scored`
  // passed counts only full passes; each partial adds half its weight to the percent.
  if (Number.isInteger(score.partial) && score.partial > 0) line += `, ${score.partial} partly met at half weight`
  if (score.cap !== null && score.cap !== undefined) line += `; capped at ${escapeMarkdown(score.cap)}%`
  line += ')'
  const notes = notesOf(score)
  if (notes.length > 0) line += ` · ${notes.map(escapeMarkdown).join(' · ')}`
  return line
}

function questionLabel (question) {
  if (!isRecord(question)) return ''
  const text = String(question.text || '').trim()
  if (!text) return String(question.id || '')
  return text.replace(/^Does this hold:\s*/i, '').replace(/\?$/, '')
}

function regulatoryScopeOf (profile) {
  if (!isRecord(profile)) return {}
  const direct = profile.regulatory_scope || profile.regulatoryScope
  if (isRecord(direct)) return direct
  if (isRecord(profile.regulatory)) {
    if (isRecord(profile.regulatory.scope)) return profile.regulatory.scope
    return profile.regulatory
  }
  return {}
}

function regulatoryTagStatus (framework, scope) {
  const keys = Object.keys(scope)
  if (keys.length === 0) return 'undetermined'
  let value = scope[framework]
  if (value === undefined) {
    const match = keys.find(key => key.toLowerCase() === String(framework).toLowerCase())
    if (match !== undefined) value = scope[match]
  }
  if (value === 'yes') return 'in scope'
  if (value === 'no') return 'out of scope'
  return 'undetermined'
}

function ensureIndexes (data) {
  if (!isRecord(data)) throw reportError('run data must be an object')
  data.run = isRecord(data.run) ? data.run : {}
  data.scope = isRecord(data.scope) ? data.scope : { items: [], excluded: [] }
  data.score = isRecord(data.score) ? data.score : { scores: [], critical_gaps: [], ignored: [] }
  data.profile = isRecord(data.profile) ? data.profile : {}
  data.facts = isRecord(data.facts) ? data.facts : { answers: {} }
  data.questions = isRecord(data.questions) ? data.questions : { questions: [] }
  data.reportItems = isRecord(data.reportItems) ? data.reportItems : { items: [] }
  data.liveItems = isRecord(data.liveItems) ? data.liveItems : { items: [] }
  data.verdicts = Array.isArray(data.verdicts) ? data.verdicts : []
  data.scope.items = Array.isArray(data.scope.items) ? data.scope.items : []
  data.scope.excluded = Array.isArray(data.scope.excluded) ? data.scope.excluded : []
  data.score.scores = Array.isArray(data.score.scores) ? data.score.scores : []
  data.score.critical_gaps = Array.isArray(data.score.critical_gaps) ? data.score.critical_gaps : []
  data.score.critical_partial = Array.isArray(data.score.critical_partial) ? data.score.critical_partial : []
  data.score.ignored = Array.isArray(data.score.ignored) ? data.score.ignored : []
  data.questions.questions = Array.isArray(data.questions.questions) ? data.questions.questions : []
  data.reportItems.items = Array.isArray(data.reportItems.items) ? data.reportItems.items : []
  data.liveItems.items = Array.isArray(data.liveItems.items) ? data.liveItems.items : []

  if (!(data.verdictById instanceof Map)) {
    data.verdictById = new Map()
    for (const verdict of data.verdicts) {
      if (isRecord(verdict) && typeof verdict.id === 'string') data.verdictById.set(verdict.id, verdict)
    }
  }
  if (!(data.scopeById instanceof Map)) {
    data.scopeById = new Map(data.scope.items.filter(isRecord).map(item => [item.id, item]))
  }
  if (!(data.reportItemsById instanceof Map)) {
    data.reportItemsById = new Map(data.reportItems.items.filter(isRecord).map(item => [item.id, item]))
  }
  if (!(data.questionsById instanceof Map)) {
    data.questionsById = new Map(data.questions.questions.filter(isRecord).map(question => [question.id, question]))
  }
  data.regulatoryScope = regulatoryScopeOf(data.profile)
  data.hasRegulatoryTags = Array.from(data.reportItemsById.values()).some(item => {
    return Array.isArray(item.regulatory_frameworks) && item.regulatory_frameworks.length > 0
  })
  return data
}

function hasLiveResult (verdict) {
  return isRecord(verdict) && isRecord(verdict.live) && LIVE_RESULT_STATUSES.has(verdict.live.status)
}

function inScopeVerdicts (data) {
  return data.verdicts.filter(verdict => isRecord(verdict) && data.scopeById.has(verdict.id))
}

function renderRegulatoryTags (itemId, data) {
  const item = data.reportItemsById.get(itemId)
  const frameworks = item && Array.isArray(item.regulatory_frameworks) ? item.regulatory_frameworks : []
  if (frameworks.length === 0) return ''
  return frameworks
    .map(framework => `${escapeMarkdown(framework)} (${regulatoryTagStatus(framework, data.regulatoryScope)})`)
    .join('; ')
}

function regulatoryLine (itemId, data) {
  const tags = renderRegulatoryTags(itemId, data)
  return tags ? `Regulatory: ${tags}` : ''
}

function repoRootForRunDir (runDir) {
  const parts = path.resolve(runDir).split(path.sep)
  const index = parts.lastIndexOf('.nsolid')
  if (index >= 0 && parts[index + 1] === 'checklist' && parts[index + 2] === 'runs' && parts.length > index + 3) {
    return parts.slice(0, index).join(path.sep) || path.sep
  }
  return null
}

function evidenceLink (runDir, evidencePath) {
  if (/^[a-z0-9][a-z0-9._-]+:/.test(evidencePath)) return inlineCode(evidencePath)
  const root = repoRootForRunDir(runDir)
  if (!root) return inlineCode(evidencePath)
  const absolute = path.join(root, ...evidencePath.split('/'))
  const relative = path.relative(runDir, absolute).split(path.sep).join('/')
  const target = relative
    .replace(/%/g, '%25')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F')
    .replace(/\|/g, '%7C')
    .replace(/ /g, '%20')
  return `[${escapeMarkdown(evidencePath)}](<${target}>)`
}

function renderEvidence (verdict, runDir) {
  const parts = []
  for (const entry of Array.isArray(verdict.evidence) ? verdict.evidence : []) {
    if (!isRecord(entry) || typeof entry.path !== 'string') continue
    const lines = typeof entry.lines === 'string' && entry.lines ? `:${entry.lines}` : ''
    const note = typeof entry.note === 'string' && entry.note ? ` — ${escapeMarkdown(entry.note)}` : ''
    parts.push(`${evidenceLink(runDir, entry.path)}${escapeMarkdown(lines)}${note}`)
  }
  for (const searched of Array.isArray(verdict.searched) ? verdict.searched : []) {
    if (typeof searched === 'string') parts.push(`searched ${inlineCode(searched)}`)
  }
  return parts.length > 0 ? parts.join('; ') : 'none'
}

function scopeQuestionLabel (questionId, data) {
  const question = data.questionsById.get(questionId)
  if (question) return questionLabel(question)
  return String(questionId || '').replace(/^applies_if:/, '')
}

function disagreementLabels (data) {
  const labels = []
  const disagreements = Array.isArray(data.run.disagreements) ? data.run.disagreements : []
  for (const entry of disagreements) {
    if (!isRecord(entry) || typeof entry.question !== 'string') continue
    const label = scopeQuestionLabel(entry.question, data)
    if (label && !labels.includes(label)) labels.push(label)
  }
  return labels
}

function scopeLines (data) {
  const total = data.scope.items.length + data.scope.excluded.length
  let line = `Scope: ${data.scope.items.length} of ${total} items apply.`
  const excludedLabels = []
  for (const entry of data.scope.excluded) {
    if (!isRecord(entry) || typeof entry.question !== 'string') continue
    const label = scopeQuestionLabel(entry.question, data)
    if (label && !excludedLabels.includes(label)) excludedLabels.push(label)
  }
  // Each excluded item has its own condition, so a long list would swamp the chat summary:
  // name a few, and count the rest, which the report lists under Not applicable.
  if (excludedLabels.length > MAX_SCOPE_LABELS) {
    line += ` Excluded on a strong signal: ${excludedLabels.length} conditions, listed under Not applicable in the report.`
  } else if (excludedLabels.length > 0) {
    line += ` Excluded on a strong signal: ${excludedLabels.map(escapeMarkdown).join(', ')}.`
  }

  const lines = [line]
  const unconfirmed = []
  const answers = isRecord(data.facts.answers) ? data.facts.answers : {}
  for (const [questionId, answer] of Object.entries(answers)) {
    if (!isRecord(answer) || answer.answer !== 'unknown') continue
    const question = data.questionsById.get(questionId)
    if (question && question.ask !== true) continue
    if (question && Array.isArray(question.items) && !question.items.some(id => data.scopeById.has(id))) continue
    const label = question ? questionLabel(question) : scopeQuestionLabel(questionId, data)
    if (label && !unconfirmed.includes(label)) unconfirmed.push(label)
  }
  if (unconfirmed.length > 0) {
    lines.push(`Kept in scope, unconfirmed: ${unconfirmed.map(escapeMarkdown).join(', ')}.`)
  }
  const disagreed = disagreementLabels(data)
  if (disagreed.length > MAX_SCOPE_LABELS) {
    lines.push(`Kept in scope, the groups disagreed: ${disagreed.length} questions, listed in the report.`)
  } else if (disagreed.length > 0) {
    lines.push(`Kept in scope, the groups disagreed: ${disagreed.map(escapeMarkdown).join(', ')}.`)
  }
  if (data.profile.lifecycle === 'not-deployed') {
    lines.push('Not yet deployed: operational items (alerting, on-call, runbooks, backups) count as gaps until it is.')
  }
  return lines
}

function renderProvenance (data) {
  const run = data.run
  const parts = []
  if (typeof run.commit === 'string' && run.commit) {
    parts.push(`commit ${inlineCode(run.commit.slice(0, 12))}${run.dirty === true ? ' with uncommitted changes' : ''}`)
  }
  // Each other repository the judges read, such as the deployment config's, at the commit read.
  for (const repo of Array.isArray(run.linked) ? run.linked : []) {
    if (!isRecord(repo) || typeof repo.name !== 'string' || !repo.name) continue
    if (typeof repo.commit !== 'string' || !repo.commit) continue
    parts.push(`${inlineCode(repo.name)} at ${inlineCode(repo.commit.slice(0, 12))}${repo.dirty === true ? ' with uncommitted changes' : ''}`)
  }
  if (typeof run.checklist_version === 'string' && run.checklist_version) {
    parts.push(`checklist ${inlineCode(run.checklist_version)}`)
  }
  if (typeof run.scoring_model === 'string' && run.scoring_model) {
    parts.push(`scoring model ${inlineCode(run.scoring_model)}`)
  }
  if (typeof run.tenant === 'string' && run.tenant && typeof run.app === 'string' && run.app) {
    parts.push(`N|Solid tenant ${inlineCode(run.tenant)}, app ${inlineCode(run.app)}`)
  }
  return parts.length > 0 ? `Audited: ${parts.join(' · ')}.` : ''
}

// The verdicts whose source outcome, one of `words`, a live `status` overrules, and how the
// source check went, such as "failed or partly met".
function overruledBy (data, status, words) {
  const verdicts = inScopeVerdicts(data).filter(verdict => {
    return Object.hasOwn(words, verdict.outcome) && isRecord(verdict.live) && verdict.live.status === status
  })
  const how = Object.keys(words).filter(outcome => verdicts.some(verdict => verdict.outcome === outcome))
  return { count: verdicts.length, how: how.map(outcome => words[outcome]).join(' or ') }
}

function renderSummaryBlock (data) {
  const lines = [`## Production readiness: ${statusText(data.score.status)}`, '']
  for (const entry of data.score.scores) lines.push(formatScoreLine(entry))
  lines.push(...scopeLines(data))
  // The module scores a live result over the static one, so say when it overruled the outcome
  // the judge submitted, or a scored pass or fail contradicts the item's verdict.
  const overruled = overruledBy(data, 'confirmed', { fail: 'failed', partial: 'partly met' })
  if (overruled.count > 0) {
    lines.push(`Live overrules static: ${overruled.count} ${overruled.count === 1 ? 'item' : 'items'} ${overruled.how} the source check but N|Solid confirmed the control live, so ${overruled.count === 1 ? 'it scores' : 'they score'} as a pass.`)
  }
  const unseen = overruledBy(data, 'no-signal', { pass: 'passed', partial: 'partly met' })
  if (unseen.count > 0) {
    lines.push(`Live overrules static: ${unseen.count} ${unseen.count === 1 ? 'item' : 'items'} ${unseen.how} the source check but N|Solid saw no signal from the app, so ${unseen.count === 1 ? 'it scores' : 'they score'} as a fail.`)
  }
  const look = secondLookLine(data)
  if (look) lines.push(look)
  return lines.join('\n')
}

// The entries of second-look.json: every critical fail judged in this run, checked again by a
// judge that didn't write it.
function secondLookEntries (data) {
  const look = isRecord(data.secondLook) ? data.secondLook : null
  if (!look || !Array.isArray(look.checked)) return []
  return look.checked.filter(entry => isRecord(entry) && typeof entry.id === 'string' && entry.id)
}

function secondLookLine (data) {
  const entries = secondLookEntries(data)
  if (entries.length === 0) return ''
  const overturned = entries.filter(entry => entry.result === 'overturned').length
  const checked = `Second look: ${entries.length} critical ${entries.length === 1 ? 'fail' : 'fails'} checked again by a judge that didn't write ${entries.length === 1 ? 'it' : 'them'}`
  if (overturned === 0) return `${checked}; ${entries.length === 1 ? 'it held' : 'all held'}.`
  return `${checked}; ${overturned} overturned, listed under Second look.`
}

function renderSecondLook (data) {
  const overturned = secondLookEntries(data).filter(entry => entry.result === 'overturned')
  if (overturned.length === 0) return ''
  const lines = ['## Second look', '']
  for (const entry of overturned) {
    const outcome = typeof entry.outcome === 'string' && entry.outcome ? entry.outcome : 'changed'
    const reason = typeof entry.reason === 'string' && entry.reason ? `: ${escapeMarkdown(oneLine(entry.reason))}` : ''
    lines.push(`- ${inlineCode(entry.id)} — ${inlineCode('fail')} → ${inlineCode(outcome)}${reason}`)
  }
  return lines.join('\n')
}

// The critical fails, then, apart from them, the critical items partly met, as the module lists them.
function renderCriticalGaps (data, options = {}) {
  return [
    renderCriticalList(data, 'Critical gaps', data.score.critical_gaps, options),
    renderCriticalList(data, 'Critical items partly met', data.score.critical_partial, options)
  ].filter(Boolean).join('\n\n')
}

function renderCriticalList (data, heading, entries, options) {
  const gaps = entries.filter(gap => isRecord(gap) && typeof gap.id === 'string')
  if (gaps.length === 0) return ''
  const lines = [`### ${heading} (${gaps.length})`]
  for (const gap of gaps) {
    const verdict = data.verdictById.get(gap.id)
    const summary = verdict && typeof verdict.summary === 'string' ? `: ${escapeMarkdown(verdict.summary)}` : ''
    lines.push(`- ${gap.id}${summary}`)
    if (options.includeRegulatory) {
      const tags = regulatoryLine(gap.id, data)
      if (tags) lines.push(`  - ${tags}`)
    }
  }
  return lines.join('\n')
}

function scopeIndexFor (data) {
  return new Map(data.scope.items.map((item, index) => [item.id, index]))
}

function groupOrder (name) {
  const index = GROUP_ORDER.indexOf(name)
  return index === -1 ? GROUP_ORDER.length : index
}

function staticGroups (data) {
  const index = scopeIndexFor(data)
  const groups = new Map()
  for (const verdict of inScopeVerdicts(data)) {
    if (!STATIC_OUTCOMES.has(verdict.outcome)) continue
    if (hasLiveResult(verdict)) continue
    const group = typeof verdict.group === 'string' && verdict.group ? verdict.group : 'other'
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(verdict)
  }
  const ordered = Array.from(groups.entries()).sort(([left], [right]) => {
    return groupOrder(left) - groupOrder(right) || left.localeCompare(right)
  })
  for (const [, verdicts] of ordered) {
    verdicts.sort((left, right) => {
      return (index.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (index.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    })
  }
  return ordered
}

function renderVerifiedSource (data) {
  const groups = staticGroups(data)
  if (groups.length === 0) return ''
  const includeRegulatory = data.hasRegulatoryTags
  const lines = ['## Verified — Source', '']
  for (const [group, verdicts] of groups) {
    lines.push(`### ${escapeMarkdown(group)}`, '')
    lines.push(includeRegulatory
      ? '| Item | Result | Confidence | Summary | Evidence | Regulatory |'
      : '| Item | Result | Confidence | Summary | Evidence |')
    lines.push(includeRegulatory
      ? '| --- | --- | --- | --- | --- | --- |'
      : '| --- | --- | --- | --- | --- |')
    for (const verdict of verdicts) {
      const cells = [
        inlineCode(verdict.id),
        escapeMarkdown(verdict.outcome),
        escapeMarkdown(verdict.confidence || 'not recorded'),
        escapeMarkdown(verdict.summary),
        renderEvidence(verdict, data.runDir)
      ]
      if (includeRegulatory) cells.push(renderRegulatoryTags(verdict.id, data) || '—')
      lines.push(`| ${cells.join(' | ')} |`)
    }
    lines.push('')

    for (const [heading, outcome] of [['Failures:', 'fail'], ['Partly met:', 'partial']]) {
      const shortfalls = verdicts.filter(verdict => verdict.outcome === outcome)
      if (shortfalls.length === 0) continue
      lines.push(heading)
      for (const shortfall of shortfalls) {
        const item = data.reportItemsById.get(shortfall.id)
        const description = item && typeof item.description === 'string' ? item.description.trim() : ''
        lines.push(`- ${inlineCode(shortfall.id)}${description ? ` — ${escapeInlineMarkdown(firstSentence(description))}` : ''}`)
      }
      lines.push('')
    }

    const equivalents = verdicts.filter(verdict => isRecord(verdict.equivalent))
    if (equivalents.length > 0) {
      lines.push('Equivalent controls accepted:')
      for (const verdict of equivalents) {
        const equivalent = verdict.equivalent
        const parts = []
        if (equivalent.named) parts.push(`named ${inlineCode(equivalent.named)}`)
        if (equivalent.used) parts.push(`used ${inlineCode(equivalent.used)}`)
        if (equivalent.misses) parts.push(`misses ${escapeMarkdown(equivalent.misses)}`)
        lines.push(`- ${inlineCode(verdict.id)} — ${parts.join('; ') || 'no detail recorded'}`)
      }
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd()
}

function renderNeedsExecution (data) {
  // A live confirmed or no-signal result moves the item to the live tier, as the module scores it.
  const verdicts = inScopeVerdicts(data).filter(verdict => verdict.outcome === 'needs-execution' && !hasLiveResult(verdict))
  if (verdicts.length === 0) return ''
  const groups = new Map()
  for (const verdict of verdicts) {
    const kind = isRecord(verdict.action) && typeof verdict.action.kind === 'string' && verdict.action.kind
      ? verdict.action.kind
      : 'other'
    if (!groups.has(kind)) groups.set(kind, [])
    groups.get(kind).push(verdict)
  }
  const ordered = Array.from(groups.entries()).sort(([left], [right]) => {
    const leftIndex = ACTION_KIND_ORDER.indexOf(left)
    const rightIndex = ACTION_KIND_ORDER.indexOf(right)
    const leftOrder = leftIndex === -1 ? ACTION_KIND_ORDER.length : leftIndex
    const rightOrder = rightIndex === -1 ? ACTION_KIND_ORDER.length : rightIndex
    return leftOrder - rightOrder || left.localeCompare(right)
  })
  const lines = ['## Needs execution', '']
  const critical = Array.isArray(data.score.critical_needs_execution)
    ? data.score.critical_needs_execution.filter(entry => isRecord(entry) && typeof entry.id === 'string')
    : []
  if (critical.length > 0) {
    lines.push(`Critical, not yet checked: ${critical.map(entry => inlineCode(entry.id)).join(', ')}.`, '')
  }
  for (const [kind, items] of ordered) {
    lines.push(`### ${escapeMarkdown(kind)}`, '')
    for (const verdict of items) {
      lines.push(`- ${inlineCode(verdict.id)} — ${escapeMarkdown(verdict.summary)}`)
      if (isRecord(verdict.action) && typeof verdict.action.command === 'string') {
        lines.push(`  - Command: ${inlineCode(verdict.action.command)}`)
      }
      const tags = regulatoryLine(verdict.id, data)
      if (tags) lines.push(`  - ${tags}`)
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

function renderVerifiedLive (data) {
  const verdicts = inScopeVerdicts(data).filter(verdict => isRecord(verdict.live) && verdict.live.status === 'confirmed')
  if (verdicts.length === 0) return ''
  const includeRegulatory = data.hasRegulatoryTags
  const lines = ['## Verified — Live', '']
  lines.push(includeRegulatory
    ? '| Item | Summary | Tools | Observed | Note | Regulatory |'
    : '| Item | Summary | Tools | Observed | Note |')
  lines.push(includeRegulatory
    ? '| --- | --- | --- | --- | --- | --- |'
    : '| --- | --- | --- | --- | --- |')
  for (const verdict of verdicts) {
    const live = verdict.live
    const tools = Array.isArray(live.tools) && live.tools.length > 0
      ? live.tools.map(inlineCode).join(', ')
      : 'not recorded'
    const cells = [
      inlineCode(verdict.id),
      escapeMarkdown(verdict.summary),
      tools,
      escapeMarkdown(live.observed_at || 'not recorded'),
      escapeMarkdown(live.note || '')
    ]
    if (includeRegulatory) cells.push(renderRegulatoryTags(verdict.id, data) || '—')
    lines.push(`| ${cells.join(' | ')} |`)
  }
  return lines.join('\n')
}

function renderLiveSignalMissing (data) {
  const verdicts = inScopeVerdicts(data).filter(verdict => isRecord(verdict.live) && verdict.live.status === 'no-signal')
  if (verdicts.length === 0) return ''
  const lines = ['## Live signal missing', '']
  for (const verdict of verdicts) {
    // The summary is the source judge's; a passing one reads as success, so say the live check failed it.
    const source = verdict.outcome === 'pass'
      ? 'Source check passed, scored as a fail: '
      : verdict.outcome === 'partial' ? 'Source check partly met, scored as a fail: ' : ''
    lines.push(`- ${inlineCode(verdict.id)} — ${source}${escapeMarkdown(verdict.summary)}`)
    if (verdict.live.note) lines.push(`  - Note: ${escapeMarkdown(verdict.live.note)}`)
    const tags = regulatoryLine(verdict.id, data)
    if (tags) lines.push(`  - ${tags}`)
  }
  return lines.join('\n')
}

function renderNotCheckedLive (data) {
  const verdicts = inScopeVerdicts(data).filter(verdict => isRecord(verdict.live) && verdict.live.status === 'not-checked')
  if (verdicts.length === 0) return ''
  const lines = ['## Not checked live', '']
  for (const verdict of verdicts) {
    const note = verdict.live.note || verdict.summary || 'no note recorded'
    lines.push(`- ${inlineCode(verdict.id)} — ${escapeMarkdown(note)}`)
    const tags = regulatoryLine(verdict.id, data)
    if (tags) lines.push(`  - ${tags}`)
  }
  return lines.join('\n')
}

function renderSelfAttested (data) {
  const verdicts = inScopeVerdicts(data).filter(verdict => verdict.outcome === 'self-attested' && !hasLiveResult(verdict))
  if (verdicts.length === 0) return ''
  const lines = ['## Self-attested', '']
  for (const verdict of verdicts) {
    lines.push(`- ${inlineCode(verdict.id)} — ${escapeMarkdown(verdict.question || 'question not recorded')}`)
    if (verdict.summary) lines.push(`  - ${escapeMarkdown(verdict.summary)}`)
    const tags = regulatoryLine(verdict.id, data)
    if (tags) lines.push(`  - ${tags}`)
  }
  return lines.join('\n')
}

function renderCorrelationGroup (match, findings) {
  if (findings.length === 0) return ''
  const lines = [`### ${match}`, '']
  lines.push('| Advisory | Severity | Evidence | Package | Deployed | Lockfile |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const finding of findings) {
    const versions = Array.isArray(finding.lockfile_versions) && finding.lockfile_versions.length > 0
      ? finding.lockfile_versions.join(', ')
      : CORRELATION_LOCKFILE_TEXT[match] || 'not in the lockfile'
    // A correlation.json written before the script carried evidence has none.
    const evidence = finding.evidence == null ? 'unknown' : finding.evidence
    lines.push(`| ${escapeMarkdown(finding.advisory)} | ${escapeMarkdown(finding.severity)} | ${escapeMarkdown(evidence)} | ${escapeMarkdown(finding.package)} | ${escapeMarkdown(finding.deployed_version)} | ${escapeMarkdown(versions)} |`)
  }
  return lines.join('\n')
}

// Why no package was checked against a lockfile, when none could be read, and which
// lockfiles were skipped because git doesn't track them.
function renderLockfileNote (correlation, findings) {
  const untracked = Array.isArray(correlation.untracked_lockfiles)
    ? correlation.untracked_lockfiles.filter(entry => typeof entry === 'string' && entry !== '')
    : []
  const skipped = untracked.length > 0
    ? ` Skipped ${untracked.map(entry => inlineCode(entry)).join(', ')}: git doesn't track ${untracked.length === 1 ? 'it' : 'them'}.`
    : ''
  if (typeof correlation.lockfile_error === 'string' && correlation.lockfile_error.trim() !== '') {
    const name = typeof correlation.lockfile === 'string' && correlation.lockfile ? inlineCode(correlation.lockfile) : 'The lockfile'
    return `${name} ${escapeMarkdown(oneLine(correlation.lockfile_error))}, so no deployed package was checked against a lockfile.${skipped}`
  }
  if (!correlation.lockfile && untracked.length > 0) {
    return `No lockfile that git tracks was found from the audited directory up to the git root, so no deployed package was checked against one.${skipped}`
  }
  if (!correlation.lockfile && findings.some(finding => finding.match === 'no-lockfile')) {
    return 'No lockfile was found from the audited directory up to the git root, so no deployed package was checked against one.'
  }
  return skipped.trim()
}

function renderSkippedFindings (correlation) {
  const skipped = Array.isArray(correlation.skipped) ? correlation.skipped.filter(isRecord) : []
  if (skipped.length === 0) return ''
  const counts = new Map()
  for (const entry of skipped) {
    const reason = SKIPPED_REASON_TEXT[entry.reason] || escapeMarkdown(oneLine(entry.reason) || 'no reason recorded')
    counts.set(reason, (counts.get(reason) || 0) + 1)
  }
  const parts = [...counts].map(([reason, count]) => `${count} ${reason}`)
  return `The listing also had ${skipped.length} ${skipped.length === 1 ? 'finding' : 'findings'} the correlation skipped: ${parts.join(', ')}.`
}

function renderCorrelation (data) {
  if (!isRecord(data.correlation)) return ''
  const correlation = data.correlation
  const findings = Array.isArray(correlation.findings) ? correlation.findings.filter(isRecord) : []
  const lines = ['## Deployed vulnerabilities and the lockfile', '']
  const context = []
  if (correlation.tenant) context.push(`tenant ${inlineCode(correlation.tenant)}`)
  if (correlation.app) context.push(`app ${inlineCode(correlation.app)}`)
  if (correlation.observed_at) context.push(`observed ${inlineCode(correlation.observed_at)}`)
  if (correlation.lockfile) context.push(`lockfile ${inlineCode(correlation.lockfile)}`)
  // A failed list_vulnerabilities call, or a failed correlation script, still writes
  // correlation.json, with the error: N|Solid was connected, so the report must say neither "not
  // connected" nor "no findings". failed_step says which step failed; without it, the listing did.
  if (typeof correlation.error === 'string' && correlation.error) {
    const where = context.length > 0 ? ` for ${context.join(', ')}` : ''
    if (correlation.failed_step === 'checklist-correlate') {
      lines.push(`N|Solid listed deployed vulnerabilities${where}, but the correlation script couldn't check them against the lockfile: ${escapeMarkdown(correlation.error)}`, '')
    } else {
      lines.push(`N|Solid couldn't list deployed vulnerabilities${where}: ${escapeMarkdown(correlation.error)}`, '')
    }
    lines.push('The `ns-audit-dependencies` skill audits the lockfile without N|Solid.')
    return lines.join('\n')
  }
  if (context.length > 0) lines.push(`N|Solid reported these for ${context.join(', ')}.`, '')
  // A cut or bounded listing covers only part of the app's findings: keep what was observed, say
  // why the list is partial, and never present an empty partial list as a clean result.
  // An unusable reason must not turn an explicit partial marker into complete coverage.
  const partial = Object.hasOwn(correlation, 'partial') && correlation.partial !== false
  if (partial) {
    const reason = typeof correlation.partial === 'string' && correlation.partial.trim() !== ''
      ? inlineCode(stripControlCharacters(oneLine(correlation.partial)))
      : 'reason not recorded'
    lines.push(`The listing was partial (${reason}): other deployed findings may exist, so this is not a complete or clean result.`, '')
  }
  const lockfileNote = renderLockfileNote(correlation, findings)
  if (lockfileNote) lines.push(lockfileNote, '')

  let rendered = 0
  for (const match of CORRELATION_MATCHES) {
    const group = findings.filter(finding => finding.match === match)
    rendered += group.length
    const section = renderCorrelationGroup(match, group)
    if (section) lines.push(section, '')
  }
  const other = findings.filter(finding => !CORRELATION_MATCHES.includes(finding.match))
  if (other.length > 0) {
    rendered += other.length
    lines.push(renderCorrelationGroup('other', other), '')
  }
  if (rendered === 0 && !partial) lines.push('No deployed vulnerability findings were returned.', '')
  if (rendered === 0 && partial) lines.push('No findings were observed in the partial listing.', '')
  const skippedNote = renderSkippedFindings(correlation)
  if (skippedNote) lines.push(skippedNote, '')
  lines.push("Lockfile packages the app doesn't load weren't checked; the `ns-audit-dependencies` skill audits them.")
  return lines.join('\n')
}

function renderNsolidPitches (data) {
  const liveItems = data.liveItems.items.filter(isRecord)
  if (liveItems.length === 0) return ''
  const connected = isRecord(data.correlation)
  const candidates = connected
    ? liveItems.filter(item => !hasLiveResult(data.verdictById.get(item.id)))
    : liveItems
  const withPitch = candidates.filter(item => isRecord(item.nodesource) && item.nodesource.pitch)
  const lines = ['## What N|Solid would additionally verify', '']
  if (!connected) {
    lines.push("N|Solid wasn't connected this run. With it connected, it would additionally verify:", '')
  } else {
    lines.push('These items have no live confirmation yet. With N|Solid connected, it would additionally verify:', '')
  }
  if (withPitch.length === 0) {
    lines.push('No additional N|Solid checks were recorded for the items in scope.')
  } else {
    for (const item of withPitch) {
      lines.push(`- ${inlineCode(item.id)} — ${escapeInlineMarkdown(firstSentence(item.nodesource.pitch))}`)
    }
  }
  return lines.join('\n')
}

function alertsNsolidCanHost (data) {
  const liveIds = new Set(data.liveItems.items.filter(isRecord).map(item => item.id))
  const qualifying = []
  for (const scopeItem of data.scope.items) {
    if (!isRecord(scopeItem) || !liveIds.has(scopeItem.id)) continue
    const verdict = data.verdictById.get(scopeItem.id)
    if (!isRecord(verdict)) continue
    const item = data.reportItemsById.get(scopeItem.id)
    const observe = item && isRecord(item.observe) ? item.observe : null
    if (!observe) continue
    const mechanisms = Array.isArray(observe.mechanisms) ? observe.mechanisms : []
    const hostsAlert = mechanisms.some(mechanism => {
      return typeof mechanism === 'string' && mechanism.includes('Runtime Metric + Alert')
    })
    if (!hostsAlert) continue
    const staticFail = (verdict.outcome === 'fail' || verdict.outcome === 'partial') && !hasLiveResult(verdict)
    const noSignal = isRecord(verdict.live) && verdict.live.status === 'no-signal'
    if (staticFail || noSignal) qualifying.push({ verdict, observe })
  }
  return qualifying
}

function renderAlertsNsolidCanHost (data) {
  const qualifying = alertsNsolidCanHost(data)
  if (qualifying.length === 0) return ''
  const lines = [
    '## Alerts N|Solid can host',
    '',
    'The `ns-manage-alerts` skill can create and backtest the alert rule for these items.'
  ]
  for (const { verdict, observe } of qualifying) {
    const summary = verdict.summary || 'no summary recorded'
    const sentence = firstSentence(observe.text)
    lines.push(`- ${inlineCode(verdict.id)} — ${escapeMarkdown(summary)}${sentence ? ` — ${escapeMarkdown(sentence)}` : ''}`)
  }
  return lines.join('\n')
}

function renderDisagreements (data) {
  const disagreements = Array.isArray(data.run.disagreements)
    ? data.run.disagreements.filter(isRecord)
    : []
  if (disagreements.length === 0) return ''
  const lines = ['## Answered differently by two groups', '']
  for (const entry of disagreements) {
    const label = scopeQuestionLabel(entry.question, data)
    lines.push(`- ${escapeMarkdown(label || 'question not recorded')}`)
    const answers = Array.isArray(entry.answers) ? entry.answers.filter(isRecord) : []
    for (const answer of answers) {
      const group = typeof answer.group === 'string' && answer.group ? answer.group : 'group not recorded'
      const value = typeof answer.answer === 'string' && answer.answer ? answer.answer : 'no answer recorded'
      const evidence = typeof answer.evidence === 'string' && answer.evidence
        ? ` — ${escapeMarkdown(answer.evidence)}`
        : ''
      lines.push(`  - ${escapeMarkdown(group)}: ${escapeMarkdown(value)}${evidence}`)
    }
  }
  return lines.join('\n')
}

function renderNotApplicable (data) {
  const excluded = data.scope.excluded.filter(isRecord)
  const ignored = data.score.ignored.filter(isRecord)
  if (excluded.length === 0 && ignored.length === 0) return ''
  const lines = ['## Not applicable', '']
  if (excluded.length > 0) {
    lines.push('| Item | Question | Answer |')
    lines.push('| --- | --- | --- |')
    for (const entry of excluded) {
      lines.push(`| ${inlineCode(entry.id)} | ${escapeMarkdown(scopeQuestionLabel(entry.question, data))} | ${escapeMarkdown(entry.answer)} |`)
    }
    lines.push('')
  }
  if (ignored.length > 0) {
    lines.push('Verdicts ignored because the item is out of scope:', '')
    for (const entry of ignored) {
      lines.push(`- ${inlineCode(entry.id)} — ${escapeMarkdown(entry.reason)}`)
    }
  }
  return lines.join('\n').trimEnd()
}

function renderCarriedForward (data) {
  const verdicts = inScopeVerdicts(data).filter(verdict => verdict.carried_from)
  if (verdicts.length === 0) return ''
  const lines = ['## Carried forward', '']
  for (const verdict of verdicts) {
    lines.push(`- ${inlineCode(verdict.id)} — carried from ${inlineCode(verdict.carried_from)}; ${escapeMarkdown(verdict.summary)}`)
    const tags = regulatoryLine(verdict.id, data)
    if (tags) lines.push(`  - ${tags}`)
  }
  return lines.join('\n')
}

function renderRegulatoryOffer (data) {
  if (Object.keys(data.regulatoryScope).length > 0 || !data.hasRegulatoryTags) return ''
  return 'Regulatory scope is not recorded; every regulatory tag below is undetermined. Run the `ns-decision-records` skill to record the framework scope.'
}

// The services every "every service" check counted, from inventory.json, and what it left out.
function renderServices (data) {
  const inventory = isRecord(data.inventory) ? data.inventory : null
  if (!inventory || !Array.isArray(inventory.services)) return ''
  const names = inventory.services
    .filter(service => isRecord(service) && typeof service.name === 'string' && service.name)
    .map(service => inlineCode(service.name))
  if (names.length === 0) return ''
  const lines = [`Services audited (${names.length}): ${names.join(', ')}.`]
  // Step 1 copies the last run's inventory, so a fresh audit can still count a list made earlier.
  const from = data.run.inventory_from
  if (typeof from === 'string' && from.trim()) {
    lines.push(`Inventory copied from run ${inlineCode(oneLine(from).trim())}; ask to list the inventory afresh to rebuild it.`)
  }
  const left = (Array.isArray(inventory.excluded) ? inventory.excluded : [])
    .filter(entry => isRecord(entry) && typeof entry.path === 'string' && entry.path)
    .map(entry => {
      const reason = typeof entry.reason === 'string' && entry.reason ? ` (${escapeMarkdown(oneLine(entry.reason))})` : ''
      return `${inlineCode(entry.path)}${reason}`
    })
  if (left.length > 0) lines.push(`Not counted as services: ${left.join(', ')}.`)
  return lines.join('\n')
}

function renderReport (data) {
  ensureIndexes(data)
  const lines = [renderSummaryBlock(data)]
  const provenance = renderProvenance(data)
  if (provenance) lines.push('', provenance)
  const services = renderServices(data)
  if (services) lines.push('', services)
  const offer = renderRegulatoryOffer(data)
  if (offer) lines.push('', offer)

  const sections = [
    renderCriticalGaps(data, { includeRegulatory: true }),
    renderSecondLook(data),
    renderVerifiedSource(data),
    renderNeedsExecution(data),
    renderVerifiedLive(data),
    renderLiveSignalMissing(data),
    renderNotCheckedLive(data),
    renderSelfAttested(data),
    renderCorrelation(data),
    renderNsolidPitches(data),
    renderAlertsNsolidCanHost(data),
    renderDisagreements(data),
    renderNotApplicable(data),
    renderCarriedForward(data)
  ].filter(section => section !== '')
  if (sections.length > 0) lines.push('', sections.join('\n\n'))
  lines.push('', '---', '', FOOTER)
  return `${lines.join('\n').trimEnd()}\n`
}

function renderChatSummary (data, reportPath) {
  if (typeof reportPath !== 'string' || reportPath === '') {
    throw reportError('renderChatSummary requires the saved report path')
  }
  ensureIndexes(data)
  const lines = [renderSummaryBlock(data)]
  const gaps = renderCriticalGaps(data)
  if (gaps) lines.push('', gaps)
  lines.push('', `Full report: ${reportPath}`)
  return `${lines.join('\n')}\n`
}

async function readJsonFile (runDir, relative, required) {
  const candidate = path.resolve(runDir, relative)
  if (!isInside(runDir, candidate)) {
    throw reportError(`${relative} resolves outside the run directory`)
  }
  let real
  try {
    real = await fs.promises.realpath(candidate)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      if (required) throw reportError(`missing required input: ${relative}`)
      return null
    }
    throw reportError(`could not read ${relative}: ${oneLine(error && error.code ? error.code : error)}`)
  }
  if (!isInside(runDir, real)) {
    throw reportError(`${relative} resolves outside the run directory`)
  }
  let text
  try {
    text = await fs.promises.readFile(real, 'utf8')
  } catch (error) {
    throw reportError(`could not read ${relative}: ${oneLine(error && error.code ? error.code : error)}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw reportError(`${relative} is not valid JSON: ${oneLine(error && error.message)}`)
  }
}

async function loadVerdictGroups (runDir) {
  const relative = 'verdicts'
  const candidate = path.resolve(runDir, relative)
  let real
  try {
    real = await fs.promises.realpath(candidate)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw reportError('missing required input: verdicts/*.json')
    throw reportError(`could not read verdicts/: ${oneLine(error && error.code ? error.code : error)}`)
  }
  if (!isInside(runDir, real)) throw reportError('verdicts/ resolves outside the run directory')
  let entries
  try {
    entries = await fs.promises.readdir(real, { withFileTypes: true })
  } catch (error) {
    throw reportError(`could not read verdicts/: ${oneLine(error && error.code ? error.code : error)}`)
  }
  const names = entries
    .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
    .map(entry => entry.name)
    .sort()
  if (names.length === 0) throw reportError('missing required input: verdicts/*.json')

  const groups = []
  for (const name of names) {
    const file = path.join(relative, name)
    const data = await readJsonFile(runDir, file, true)
    if (!isRecord(data) || !Array.isArray(data.verdicts)) {
      throw reportError(`${file} must contain a verdicts array`)
    }
    const group = typeof data.group === 'string' && data.group ? data.group : name.replace(/\.json$/, '')
    groups.push({ group, file, verdicts: data.verdicts })
  }
  return groups
}

async function loadChecklistRun (runDir) {
  if (typeof runDir !== 'string' || runDir.length === 0) {
    throw reportError('usage: node render-checklist-report.cjs <run-dir>')
  }
  let resolved
  try {
    resolved = await fs.promises.realpath(path.resolve(runDir))
  } catch (error) {
    throw reportError(`could not read run directory ${runDir}: ${oneLine(error && error.code ? error.code : error)}`)
  }
  let stat
  try {
    stat = await fs.promises.stat(resolved)
  } catch (error) {
    throw reportError(`could not read run directory ${runDir}: ${oneLine(error && error.code ? error.code : error)}`)
  }
  if (!stat.isDirectory()) throw reportError(`run directory is not a directory: ${runDir}`)

  const run = await readJsonFile(resolved, 'run.json', true)
  const scope = await readJsonFile(resolved, 'scope.json', true)
  const score = await readJsonFile(resolved, 'score.json', true)
  if (!isRecord(run)) throw reportError('run.json must contain a JSON object')
  if (!isRecord(scope) || !Array.isArray(scope.items)) throw reportError('scope.json must contain an items array')
  if (!isRecord(score) || !Array.isArray(score.scores)) throw reportError('score.json must contain a scores array')
  const groups = await loadVerdictGroups(resolved)
  const profile = await readJsonFile(resolved, 'profile.json', false)
  const facts = await readJsonFile(resolved, 'facts.json', false)
  const questions = await readJsonFile(resolved, 'questions.json', false)
  const reportItems = await readJsonFile(resolved, 'report-items.json', false)
  const liveItems = await readJsonFile(resolved, 'live-items.json', false)
  const correlation = await readJsonFile(resolved, 'correlation.json', false)
  const inventory = await readJsonFile(resolved, 'inventory.json', false)
  const secondLook = await readJsonFile(resolved, 'second-look.json', false)

  const verdicts = []
  for (const group of groups) {
    for (const verdict of group.verdicts) {
      if (!isRecord(verdict)) {
        verdicts.push({ group: group.group, file: group.file })
        continue
      }
      const verdictGroup = typeof verdict.group === 'string' && verdict.group
        ? verdict.group
        : group.group
      verdicts.push({ ...verdict, group: verdictGroup, file: group.file })
    }
  }

  return ensureIndexes({
    runDir: resolved,
    run,
    scope,
    score,
    profile,
    facts,
    questions,
    reportItems,
    liveItems,
    correlation,
    inventory,
    secondLook,
    groups,
    verdicts
  })
}

function validateChecklistRun (data) {
  ensureIndexes(data)
  if (!isRecord(data.run)) throw reportError('run.json must contain a JSON object')
  if (!isRecord(data.scope) || !Array.isArray(data.scope.items)) {
    throw reportError('scope.json must contain an items array')
  }
  if (!isRecord(data.score) || !Array.isArray(data.score.scores)) {
    throw reportError('score.json must contain a scores array')
  }
  // A score entry the module changed shape on must stop the render, not print as "not scored".
  for (const [index, entry] of data.score.scores.entries()) {
    const where = `score.json scores[${index}]`
    if (!isRecord(entry)) throw reportError(`${where} must be an object`)
    if (typeof (entry.label || entry.name) !== 'string' || !(entry.label || entry.name)) {
      throw reportError(`${where} needs a label or a name`)
    }
    if (entry.percent !== null && !(Number.isFinite(entry.percent) && entry.percent >= 0 && entry.percent <= 100)) {
      throw reportError(`${where}.percent must be null or a number from 0 to 100`)
    }
    for (const field of ['passed', 'scored']) {
      if (!Number.isInteger(entry[field]) || entry[field] < 0) {
        throw reportError(`${where}.${field} must be a whole number`)
      }
    }
    if (entry.cap !== null && entry.cap !== undefined && !Number.isFinite(entry.cap)) {
      throw reportError(`${where}.cap must be null or a number`)
    }
  }
  if (data.verdicts.length === 0) throw reportError('missing required input: verdicts/*.json')

  const seen = new Set()
  for (const verdict of data.verdicts) {
    const id = typeof verdict.id === 'string' && verdict.id ? verdict.id : '<unknown>'
    if (id === '<unknown>') throw reportError(`${verdict.file || 'verdicts/'}: verdict is missing its id`)
    if (seen.has(id)) throw reportError(`duplicate verdict for ${id}`)
    seen.add(id)
    // The checklist module ignores an excluded item's verdict apart from its id, and so does the report.
    if (!data.scopeById.has(id)) continue
    if (verdict.evidence !== undefined && !Array.isArray(verdict.evidence)) {
      throw reportError(`${id}: evidence must be an array`)
    }
    if (verdict.searched !== undefined && !Array.isArray(verdict.searched)) {
      throw reportError(`${id}: searched must be an array`)
    }
    for (const [index, entry] of (verdict.evidence || []).entries()) {
      const problem = pathProblem(isRecord(entry) ? entry.path : undefined)
      if (problem) throw reportError(`${id}: evidence[${index}].path ${problem}`)
    }
    for (const [index, entry] of (verdict.searched || []).entries()) {
      const problem = pathProblem(entry)
      if (problem) throw reportError(`${id}: searched[${index}] ${problem}`)
    }
  }

  for (const item of data.scope.items) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') {
      throw reportError('scope.json has an item without an id')
    }
    if (typeof item.hash !== 'string' || item.hash === '') {
      throw reportError(`scope.json item ${item.id} is missing its hash`)
    }
    const verdict = data.verdictById.get(item.id)
    if (!verdict) throw reportError(`missing verdict for ${item.id} in verdicts/`)
    if (typeof verdict.outcome !== 'string' || verdict.outcome === '') {
      throw reportError(`verdict for ${item.id} is missing its outcome`)
    }
  }
  return data
}

async function writeRunJson (runDir, run) {
  const target = path.join(runDir, 'run.json')
  const temp = path.join(runDir, `.run.json.${process.pid}.${crypto.randomUUID()}.tmp`)
  try {
    await fs.promises.writeFile(temp, `${JSON.stringify(run, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600
    })
    await fs.promises.rename(temp, target)
  } finally {
    await fs.promises.unlink(temp).catch(() => {})
  }
}

function completeRun (data, reportPath) {
  const items = data.scope.items.map(item => {
    const verdict = data.verdictById.get(item.id)
    return { id: item.id, hash: item.hash, outcome: verdict.outcome }
  })
  return { ...data.run, items, report: reportPath, status: 'complete' }
}

async function ensurePrivateRunDir (runDir) {
  if (process.platform === 'win32') return
  try {
    const stat = await fs.promises.stat(runDir)
    if ((stat.mode & 0o077) === 0) return
    await fs.promises.access(runDir, fs.constants.W_OK)
    await fs.promises.chmod(runDir, 0o700)
  } catch {
    // The save below reports the real error when the directory is not writable.
  }
}

async function renderChecklistReport (runDir, options = {}) {
  const data = validateChecklistRun(await loadChecklistRun(runDir))
  const markdown = renderReport(data)
  const stamp = stampForRunDir(data.runDir, options.now)
  await ensurePrivateRunDir(data.runDir)
  let reportPath
  try {
    // The report belongs to this run, so rendering it again (after the live tier, say) replaces it.
    reportPath = await saveReport(data.runDir, `checklist-audit-${stamp}`, markdown, { replace: true })
  } catch (error) {
    throw reportError(`the audit is incomplete: could not save the report: ${oneLine(error && error.message ? error.message : error)}`)
  }

  const run = completeRun(data, reportPath)
  try {
    await writeRunJson(data.runDir, run)
  } catch (error) {
    throw reportError(`the audit is incomplete: could not complete run.json: ${oneLine(error && error.message ? error.message : error)}`)
  }

  const completed = { ...data, run }
  const summary = renderChatSummary(completed, reportPath)
  return { markdown, reportPath, summary, run, data: completed }
}

async function main (argv = process.argv.slice(2)) {
  if (!Array.isArray(argv) || argv.length !== 1 || typeof argv[0] !== 'string' || argv[0] === '') {
    throw reportError('usage: node render-checklist-report.cjs <run-dir>')
  }
  const result = await renderChecklistReport(argv[0])
  process.stdout.write(result.summary)
  return result
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`Error: ${oneLine(error && error.message ? error.message : error)}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  completeRun,
  escapeMarkdown,
  firstSentence,
  formatScoreLine,
  loadChecklistRun,
  main,
  pathProblem,
  renderChatSummary,
  renderChecklistReport,
  renderReport,
  stampForRunDir,
  validateChecklistRun
}
