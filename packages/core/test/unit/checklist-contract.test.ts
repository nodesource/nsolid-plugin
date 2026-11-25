import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveChecklistPath } from '../../src/checklist.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..', '..', '..')
const CLI_PATH = join(__dirname, '..', '..', 'src', 'cli.ts')
const CHECKLIST_PATH = resolveChecklistPath()
const require = createRequire(import.meta.url)
const SCHEMA_PATH = require.resolve('@nodesource/checklist/schema/verdict-file.schema.json')

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

interface VersionOutput {
  checklist_version: string
  schema_version: number
  scoring_model: string
  package_version: string
}

interface Question {
  id: string
  kind: string
  text: string
  items: string[]
}

interface ScopeItem {
  id: string
  checks?: Array<{ check: string, pass_if: string }> | null
}

interface ScopeOutput {
  checklist_version: string
  items: ScopeItem[]
  excluded: Array<{ id: string, question: string, answer: string }>
}

interface Verdict {
  id: string
  outcome: string
  confidence?: string
  summary: string
  evidence?: Array<{ path: string, note: string, lines?: string }>
  searched?: string[]
  checks?: Array<{ result: string, note?: string }>
}

interface ScoreOutput {
  checklist_version: string
  scoring_model: string
  status: string
  scores: Array<{
    name: string
    label: string
    percent: number | null
    passed: number
    scored: number
    cap: number | null
    notes: string[]
  }>
  critical_gaps: Array<{ id: string, outcome: string }>
  counts: Record<string, number>
  ignored: Array<{ id: string, reason: string }>
}

interface ChecklistError {
  code: string
  message: string
  errors?: Array<{ id?: string, field: string, message: string }>
}

interface VerdictSchema {
  required: string[]
  $defs: {
    verdict: { required: string[] }
  }
}

interface ChecklistItem {
  id: string
  title: string
  priority: string
  [field: string]: unknown
}

interface GetOutput {
  checklist_version: string
  items: ChecklistItem[]
  renamed: Record<string, string>
}

interface SymptomOutput {
  checklist_version: string
  query: string
  symptoms: Array<{
    id: string
    title: string
    aliases: string[]
    how_to_know: string[]
    likely_causes: string[]
    next_steps: string[]
    nodesource: unknown
    checklist_items: Array<{ id: string, title: string, priority: string }>
  }>
}

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as VerdictSchema

// Every field an item has, as `applicable --fields` accepts them; `get` returns them all.
const ITEM_FIELDS = [
  'id', 'section', 'hash', 'nsolid_live_verifiable', 'priority', 'title', 'rule', 'applies_if',
  'description', 'verify_once', 'checks', 'observe', 'verify_hook', 'compliance', 'owasp_top_10',
  'regulatory_frameworks', 'nodesource', 'facets', 'decision_record',
]
// One entry of the module's id renames (id-renames.yaml). A rename is kept for good, so the old
// id keeps resolving.
const RENAMED_FROM = 'deployment-release-engineering.ci-gate-lint-unit-tests-integration-tests-all-pass-before-me'
const RENAMED_TO = 'deployment-release-engineering.ci-gate-lint-and-tests-pass-before-merge'
// A symptom the incident skills look up with `symptom <id>`.
const SYMPTOM_ID = 'process-oom-killed-unexpectedly'

let tmpDir: string
let version: VersionOutput
let questions: Question[]
let baseFactsFile: string
let scopeItems: ScopeItem[]
let validVerdicts: Verdict[]

function parseJson<T> (text: string): T {
  return JSON.parse(text) as T
}

function readJson<T> (file: string): T {
  return parseJson<T>(readFileSync(file, 'utf8'))
}

function writeJson (file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

function writeFacts (
  file: string,
  checklistVersion: string,
  answers: Record<string, unknown> = {}
): void {
  writeJson(file, { checklist_version: checklistVersion, answers })
}

function runNode (args: string[], cwd?: string): RunResult {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function runModule (args: string[]): RunResult {
  return runNode([CHECKLIST_PATH, ...args])
}

function runApplicable (factsFile: string, name: string, fields = 'id,checks'): ScopeOutput {
  const outputFile = join(tmpDir, `${name}.json`)
  const result = runModule(['applicable', '--facts', factsFile, '--fields', fields, '--out', outputFile])
  assert.strictEqual(result.status, 0, result.stderr)
  return readJson<ScopeOutput>(outputFile)
}

function getItems (ids: string[]): GetOutput {
  const result = runModule(['get', ...ids])
  assert.strictEqual(result.status, 0, result.stderr)
  assert.strictEqual(result.stderr, '')
  return parseJson<GetOutput>(result.stdout)
}

function findSymptom (query: string): SymptomOutput {
  const result = runModule(['symptom', query])
  assert.strictEqual(result.status, 0, result.stderr)
  assert.strictEqual(result.stderr, '')
  return parseJson<SymptomOutput>(result.stdout)
}

function validVerdict (item: ScopeItem): Verdict {
  return {
    id: item.id,
    outcome: 'pass',
    confidence: 'computable',
    summary: 'Verified by the pinned checklist contract test.',
    evidence: [{ path: 'packages/core/src/cli.ts', note: 'Checked in the contract test.' }],
    checks: (item.checks ?? []).map(() => ({ result: 'pass' })),
  }
}

function cloneVerdicts (): Verdict[] {
  return structuredClone(validVerdicts)
}

/** The light consistency check the task asks for: no JSON-Schema library, just `required`. */
function assertSchemaShape (verdicts: Verdict[]): void {
  const file = { verdicts }
  for (const key of schema.required) {
    assert.ok(Object.hasOwn(file, key), `results file is missing schema-required key "${key}"`)
  }
  for (const [index, verdict] of verdicts.entries()) {
    for (const key of schema.$defs.verdict.required) {
      assert.ok(
        Object.hasOwn(verdict, key),
        `verdict[${index}] (${verdict.id}) is missing schema-required key "${key}"`
      )
    }
  }
}

function writeVerdictFile (file: string, verdicts: Verdict[]): void {
  assertSchemaShape(verdicts)
  writeJson(file, { verdicts })
}

function scoreRun (name: string, factsFile: string, verdicts: Verdict[]): { result: RunResult, output?: ScoreOutput } {
  const resultsFile = join(tmpDir, `${name}.results.json`)
  const outputFile = join(tmpDir, `${name}.score.json`)
  writeVerdictFile(resultsFile, verdicts)
  const result = runModule(['score', '--facts', factsFile, '--results', resultsFile, '--out', outputFile])
  return {
    result,
    output: result.status === 0 ? readJson<ScoreOutput>(outputFile) : undefined,
  }
}

function successfulScore (name: string, factsFile: string, verdicts: Verdict[]): ScoreOutput {
  const { result, output } = scoreRun(name, factsFile, verdicts)
  assert.strictEqual(result.status, 0, result.stderr)
  assert.ok(output, 'a successful score must write its output file')
  return output
}

function assertFailure (result: RunResult, exitCode: number, code: string): ChecklistError {
  assert.strictEqual(result.status, exitCode, `expected exit code ${exitCode}, got ${result.status}: ${result.stderr}`)
  assert.strictEqual(result.stdout, '', 'an invalid run must not write to stdout')
  assert.notStrictEqual(result.stderr.trim(), '', 'an invalid run must write a JSON error to stderr')
  const envelope = parseJson<{ error: ChecklistError }>(result.stderr)
  assert.ok(envelope.error, 'stderr must be one JSON error object')
  assert.strictEqual(envelope.error.code, code)
  return envelope.error
}

/** Rejected input: exit code 1. */
function assertError (result: RunResult, code: string, field?: string): ChecklistError {
  const error = assertFailure(result, 1, code)
  if (field !== undefined) {
    assert.ok(
      error.errors?.some((entry) => entry.field === field),
      `expected an error for field "${field}"; got ${JSON.stringify(error.errors)}`
    )
  }
  return error
}

/** A usage error: exit code 2 and code USAGE. */
function assertUsageError (result: RunResult, message: RegExp): ChecklistError {
  const error = assertFailure(result, 2, 'USAGE')
  assert.match(error.message, message)
  return error
}

describe('checklist contract (pinned @nodesource/checklist)', () => {
  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-checklist-contract-'))
    version = parseJson<VersionOutput>(runModule(['version']).stdout)
    const questionsOutput = parseJson<{ checklist_version: string, questions: Question[] }>(
      runModule(['applicability-questions']).stdout
    )
    questions = questionsOutput.questions
    baseFactsFile = join(tmpDir, 'base-facts.json')
    writeFacts(baseFactsFile, version.checklist_version)
    scopeItems = runApplicable(baseFactsFile, 'base-scope').items
    validVerdicts = scopeItems.map(validVerdict)
  })

  after(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  })

  it('scores valid facts and verdicts with the documented output shape', () => {
    const output = successfulScore('valid', baseFactsFile, validVerdicts)

    assert.strictEqual(typeof output.status, 'string')
    assert.deepStrictEqual(output.scores.map((score) => score.name), ['live', 'static', 'self-attested'])
    for (const score of output.scores) {
      for (const key of ['name', 'label', 'percent', 'passed', 'scored', 'cap', 'notes']) {
        assert.ok(Object.hasOwn(score, key), `score "${score.name}" is missing "${key}"`)
      }
      assert.ok(Array.isArray(score.notes))
    }
    assert.ok(Array.isArray(output.critical_gaps))
    assert.strictEqual(typeof output.counts, 'object')
    assert.ok(Array.isArray(output.ignored))
    assert.deepStrictEqual(output.ignored, [])
    assert.strictEqual(output.counts.pass, validVerdicts.length)
  })

  it('rejects a fail outcome whose checks all pass', () => {
    const verdicts = cloneVerdicts()
    verdicts[0] = {
      ...verdicts[0],
      outcome: 'fail',
      confidence: 'computable',
      summary: 'A fail whose checks all pass.',
      checks: (scopeItems[0].checks ?? []).map(() => ({ result: 'pass' })),
    }

    const { result } = scoreRun('outcome-checks-conflict', baseFactsFile, verdicts)
    assertError(result, 'INVALID_RESULTS', 'checks')
  })

  it('rejects a summary over 200 characters', () => {
    const verdicts = cloneVerdicts()
    verdicts[0] = { ...verdicts[0], summary: 'x'.repeat(201) }

    const { result } = scoreRun('long-summary', baseFactsFile, verdicts)
    assertError(result, 'INVALID_RESULTS', 'summary')
  })

  it('accepts a fail by absence only when it records a non-empty searched list', () => {
    const item = scopeItems[0]
    const failByAbsence = (): Verdict => ({
      id: item.id,
      outcome: 'fail',
      confidence: 'computable',
      summary: 'Searched the source tree and found no implementation.',
      evidence: [],
      searched: ['packages/core/src'],
      checks: (item.checks ?? []).map((_, index) => ({ result: index === 0 ? 'fail' : 'pass' })),
    })

    const withSearched = cloneVerdicts()
    withSearched[0] = failByAbsence()
    const output = successfulScore('fail-by-absence', baseFactsFile, withSearched)
    assert.strictEqual(output.counts.fail, 1)

    const withoutSearched = cloneVerdicts()
    const noSearched = failByAbsence()
    delete noSearched.searched
    withoutSearched[0] = noSearched
    const { result } = scoreRun('fail-without-search', baseFactsFile, withoutSearched)
    assertError(result, 'INVALID_RESULTS', 'evidence')
  })

  it('rejects a pass with no evidence', () => {
    const verdicts = cloneVerdicts()
    verdicts[0] = { ...verdicts[0], evidence: [] }

    const { result } = scoreRun('pass-no-evidence', baseFactsFile, verdicts)
    assertError(result, 'INVALID_RESULTS', 'evidence')
  })

  it('rejects absolute, traversing, backslash and drive-letter evidence paths', () => {
    const cases = [
      { name: 'absolute', evidencePath: '/etc/x' },
      { name: 'parent-traversal', evidencePath: '../x' },
      { name: 'backslash', evidencePath: 'src\\x' },
      { name: 'drive-letter', evidencePath: 'C:/x' },
    ]

    for (const { name, evidencePath } of cases) {
      const verdicts = cloneVerdicts()
      verdicts[0] = {
        ...verdicts[0],
        evidence: [{ path: evidencePath, note: 'Contract test evidence.' }],
      }
      const { result } = scoreRun(`evidence-path-${name}`, baseFactsFile, verdicts)
      assertError(result, 'INVALID_RESULTS', 'evidence[0].path')
    }
  })

  it('rejects an invalid answer value in facts', () => {
    assert.ok(questions.length > 0, 'the pinned checklist must expose applicability questions')
    const factsFile = join(tmpDir, 'invalid-answer-facts.json')
    writeFacts(factsFile, version.checklist_version, {
      [questions[0].id]: { answer: 'maybe', source: 'user', evidence: 'Fixture answer.' },
    })

    const result = runModule(['applicable', '--facts', factsFile])
    assertError(result, 'INVALID_FACTS', 'answer')
  })

  it('rejects a facts checklist_version that differs from the module version', () => {
    const factsFile = join(tmpDir, 'version-mismatch-facts.json')
    writeFacts(factsFile, '0.0.0-contract-test')

    const result = runModule(['applicable', '--facts', factsFile])
    assertError(result, 'VERSION_MISMATCH')
  })

  it('rejects secret-shaped summaries without echoing the secret on stderr', () => {
    const token = `ghp_${'A'.repeat(36)}`
    const verdicts = cloneVerdicts()
    verdicts[0] = { ...verdicts[0], summary: `Leaked ${token} in a fixture.` }

    const { result } = scoreRun('secret-summary', baseFactsFile, verdicts)
    assertError(result, 'INVALID_RESULTS', 'summary')
    assert.ok(!result.stderr.includes(token), 'stderr must not contain the secret-shaped text')
    assert.ok(!result.stdout.includes(token), 'stdout must not contain the secret-shaped text')
  })

  it('ignores a verdict for an item the facts exclude', () => {
    assert.ok(questions.length > 0, 'the pinned checklist must expose applicability questions')
    const question = questions[0]
    const excludedId = question.items[0]
    const excludedItem = scopeItems.find((item) => item.id === excludedId)
    assert.ok(excludedItem, `the excluded item ${excludedId} must exist in the full scope`)

    const factsFile = join(tmpDir, 'excluded-facts.json')
    writeFacts(factsFile, version.checklist_version, {
      [question.id]: { answer: 'no', source: 'user', evidence: 'Not applicable to this fixture.' },
    })

    const scoped = runApplicable(factsFile, 'excluded-scope')
    assert.ok(!scoped.items.some((item) => item.id === excludedId))
    assert.ok(scoped.excluded.some((entry) => entry.id === excludedId))

    const verdicts = [...scoped.items.map(validVerdict), validVerdict(excludedItem)]
    const output = successfulScore('excluded-item', factsFile, verdicts)
    assert.ok(output.ignored.some(
      (entry) => entry.id === excludedId && entry.reason === `excluded by ${question.id} = no`
    ))
    assert.strictEqual(output.counts['not-applicable'], 1)
    assert.strictEqual(output.counts.pass, scoped.items.length)
  })

  it('gets an item in full by its id', () => {
    const output = getItems([RENAMED_TO])

    assert.strictEqual(output.checklist_version, version.checklist_version)
    assert.deepStrictEqual(output.renamed, {})
    assert.strictEqual(output.items.length, 1)
    const [item] = output.items
    assert.strictEqual(item.id, RENAMED_TO)
    for (const field of ITEM_FIELDS) {
      assert.ok(Object.hasOwn(item, field), `get must return the item's "${field}"`)
    }
    // The same item, field for field, that applicable gives when asked for every field get returns.
    const scoped = runApplicable(baseFactsFile, 'get-fields', Object.keys(item).join(','))
    assert.deepStrictEqual(scoped.items.find((entry) => entry.id === item.id), item)
  })

  it('gets the current item for a renamed id and reports the rename', () => {
    const current = getItems([RENAMED_TO])

    const output = getItems([RENAMED_FROM])
    assert.deepStrictEqual(output.renamed, { [RENAMED_FROM]: RENAMED_TO })
    assert.deepStrictEqual(output.items, current.items)

    const both = getItems([RENAMED_FROM, RENAMED_TO])
    assert.deepStrictEqual(both.items, current.items, 'an old and a current id for one item must return it once')
    assert.deepStrictEqual(both.renamed, { [RENAMED_FROM]: RENAMED_TO })
  })

  it('rejects an unknown item id as a usage error that names every unknown id', () => {
    assertUsageError(runModule(['get', 'no-such-section.no-such-item']), /^Unknown item id: "no-such-section\.no-such-item"\.$/)

    // A known id in the same call doesn't rescue it: nothing is returned.
    const mixed = runModule(['get', 'no-such.a', RENAMED_TO, 'no-such.b'])
    assertUsageError(mixed, /^Unknown item ids: "no-such\.a", "no-such\.b"\.$/)

    assertUsageError(runModule(['get']), /requires at least one item id/)
  })

  it('looks up a symptom by id, with its diagnosis and its checklist items', () => {
    const output = findSymptom(SYMPTOM_ID)

    assert.strictEqual(output.checklist_version, version.checklist_version)
    assert.strictEqual(output.query, SYMPTOM_ID)
    assert.strictEqual(output.symptoms.length, 1, 'an exact symptom id must return only that symptom')
    const [symptom] = output.symptoms
    assert.strictEqual(symptom.id, SYMPTOM_ID)
    for (const key of ['title', 'aliases', 'how_to_know', 'likely_causes', 'next_steps', 'nodesource', 'checklist_items']) {
      assert.ok(Object.hasOwn(symptom, key), `symptom "${symptom.id}" is missing "${key}"`)
    }
    assert.ok(symptom.checklist_items.length > 0, `symptom "${symptom.id}" must name checklist items`)
    for (const entry of symptom.checklist_items) {
      assert.deepStrictEqual(Object.keys(entry).sort(), ['id', 'priority', 'title'])
    }

    // Each is a current item id, with the title and priority get gives.
    const items = getItems(symptom.checklist_items.map((entry) => entry.id))
    assert.deepStrictEqual(items.renamed, {})
    assert.deepStrictEqual(
      symptom.checklist_items,
      items.items.map(({ id, title, priority }) => ({ id, title, priority }))
    )
  })

  it('answers an unknown symptom with an empty list, not an error', () => {
    assert.deepStrictEqual(findSymptom('no-such-symptom'), {
      checklist_version: version.checklist_version,
      query: 'no-such-symptom',
      symptoms: [],
    })
  })

  it('passes the module stdout and exit code through the CLI', () => {
    const result = runNode(['--import', 'tsx/esm', CLI_PATH, 'checklist', 'version'], REPO_ROOT)

    assert.strictEqual(result.status, 0, result.stderr)
    assert.strictEqual(result.stderr, '')
    assert.deepStrictEqual(parseJson<VersionOutput>(result.stdout), version)
  })

  it('passes an unknown checklist command and its usage exit code through the CLI', () => {
    const result = runNode(['--import', 'tsx/esm', CLI_PATH, 'checklist', 'nope'], REPO_ROOT)

    assert.strictEqual(result.status, 2, result.stderr)
    assert.strictEqual(result.stdout, '')
    const envelope = parseJson<{ error: ChecklistError }>(result.stderr)
    assert.strictEqual(envelope.error.code, 'USAGE')
    assert.match(envelope.error.message, /Unknown command "nope"/)
  })

  it('passes get and symptom through the CLI', () => {
    for (const args of [['get', RENAMED_FROM], ['symptom', SYMPTOM_ID]]) {
      const result = runNode(['--import', 'tsx/esm', CLI_PATH, 'checklist', ...args], REPO_ROOT)

      assert.strictEqual(result.status, 0, result.stderr)
      assert.strictEqual(result.stderr, '')
      assert.strictEqual(result.stdout, runModule(args).stdout)
    }
  })

  it('runs under the permission model with only the module and one temp dir granted', (t) => {
    const [major, minor] = process.versions.node.split('.').map(Number)
    if (major < 22 || (major === 22 && minor < 13)) {
      t.skip('the permission model is only stable from Node 22.13')
      return
    }

    const grantedDir = mkdtempSync(join(tmpdir(), 'nsolid-checklist-granted-'))
    const deniedDir = mkdtempSync(join(tmpdir(), 'nsolid-checklist-denied-'))
    try {
      const grantedFacts = join(grantedDir, 'facts.json')
      const grantedOut = join(grantedDir, 'out', 'scope.json')
      writeFacts(grantedFacts, version.checklist_version)

      const granted = runNode([
        '--permission',
        `--allow-fs-read=${CHECKLIST_PATH}`,
        `--allow-fs-read=${grantedDir}`,
        `--allow-fs-write=${grantedDir}`,
        CHECKLIST_PATH,
        'applicable', '--facts', grantedFacts, '--out', grantedOut,
      ])
      assert.strictEqual(granted.status, 0, granted.stderr)
      assert.ok(readJson<ScopeOutput>(grantedOut).items.length > 0)

      const deniedFacts = join(deniedDir, 'facts.json')
      writeFacts(deniedFacts, version.checklist_version)
      const denied = runNode([
        '--permission',
        `--allow-fs-read=${CHECKLIST_PATH}`,
        `--allow-fs-read=${grantedDir}`,
        `--allow-fs-write=${grantedDir}`,
        CHECKLIST_PATH,
        'applicable', '--facts', deniedFacts,
      ])
      assert.notStrictEqual(denied.status, 0, 'reading an ungranted facts file must fail')
      assert.match(denied.stderr, /ERR_ACCESS_DENIED|EACCES/)
    } finally {
      rmSync(grantedDir, { recursive: true, force: true })
      rmSync(deniedDir, { recursive: true, force: true })
    }
  })

  it('writes valid verdict files with every key the shipped schema requires', () => {
    assert.ok(schema.required.includes('verdicts'))
    assert.ok(schema.$defs.verdict.required.includes('id'))
    assert.ok(schema.$defs.verdict.required.includes('outcome'))
    assert.ok(schema.$defs.verdict.required.includes('summary'))
    assertSchemaShape(validVerdicts)
  })
})
