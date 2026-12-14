import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

// The pre-commit hook runs this suite with GIT_DIR and GIT_INDEX_FILE pointing at the real
// repository. Left set, every git call here, and the script's own, would commit to it and
// rewrite its config instead of using the scratch repositories.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) {
  delete process.env[name]
}

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const scriptPath = path.resolve(here, '../../../../../skill-assets/checklist-reaudit.cjs')
const {
  globMatches,
  pathProblem,
  reaudit
} = require(scriptPath) as {
  globMatches: (pattern: string, file: string) => boolean
  pathProblem: (value: unknown) => string | null
  reaudit: (previousDir: string, runDir: string) => {
    reaudit: Record<string, any>
    carried: Record<string, any>
    summary: string
  }
}

const tempRoots: string[] = []
const PREVIOUS_STAMP = '2026-10-01T09-00-00-000Z'
const NEW_STAMP = '2026-10-02T09-00-00-000Z'
// Both runs list the same service unless a test says otherwise, as step 1 writes it in every run.
const DEFAULT_INVENTORY = {
  services: [{ name: 'app', path: '.', kind: 'server', entrypoints: ['src/app.js'] }],
  excluded: []
}

interface Repo {
  root: string
  commit: string
}

async function writeJson (file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function readJson (file: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

function git (root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

async function makeRepo (files: Record<string, string> = {}): Promise<Repo> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checklist-reaudit-')))
  tempRoots.push(root)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.name', 'Checklist Test'])
  git(root, ['config', 'user.email', 'checklist@example.com'])

  const initialFiles = Object.keys(files).length > 0
    ? files
    : {
        'README.md': '# service\n',
        'docs/existing.md': '# docs\n',
        'src/app.js': 'module.exports = 1\n'
      }
  for (const [relative, contents] of Object.entries(initialFiles)) {
    const file = path.join(root, ...relative.split('/'))
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, contents)
  }
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'base'])
  return { root, commit: git(root, ['rev-parse', 'HEAD']).trim() }
}

async function writePreviousRun (repo: Repo, options: {
  stamp?: string
  status?: string
  facts?: Record<string, any>
  inventory?: Record<string, any> | null
  verdicts: Array<{ group: string, verdicts: Array<Record<string, any>> }>
}): Promise<string> {
  const stamp = options.stamp || PREVIOUS_STAMP
  const runDir = path.join(repo.root, '.nsolid', 'checklist', 'runs', stamp)
  const verdicts = options.verdicts.flatMap(group => group.verdicts)
  if (options.inventory !== null) {
    await writeJson(path.join(runDir, 'inventory.json'), options.inventory || DEFAULT_INVENTORY)
  }
  await writeJson(path.join(runDir, 'run.json'), {
    status: options.status || 'complete',
    schema_version: '1',
    commit: repo.commit,
    dirty: false,
    dirty_paths: [],
    items: verdicts.map(verdict => ({
      id: verdict.id,
      hash: `hash-${verdict.id}`,
      outcome: verdict.outcome || 'pass'
    }))
  })
  await writeJson(path.join(runDir, 'facts.json'), options.facts || {
    checklist_version: '1.0.0',
    answers: {}
  })
  for (const group of options.verdicts) {
    await writeJson(path.join(runDir, 'verdicts', `${group.group}.json`), group)
  }
  return runDir
}

async function writeNewRun (repo: Repo, options: {
  stamp?: string
  ids: string[]
  facts?: Record<string, any>
  questions?: Array<Record<string, any>>
  changed?: Record<string, any>
  inventory?: Record<string, any> | null
}): Promise<string> {
  const stamp = options.stamp || NEW_STAMP
  const runDir = path.join(repo.root, '.nsolid', 'checklist', 'runs', stamp)
  if (options.inventory !== null) {
    await writeJson(path.join(runDir, 'inventory.json'), options.inventory || DEFAULT_INVENTORY)
  }
  await writeJson(path.join(runDir, 'version.json'), {
    checklist_version: '1.0.0',
    schema_version: '1',
    scoring_model: 'test',
    package_version: '1.0.0'
  })
  await writeJson(path.join(runDir, 'scope.json'), {
    checklist_version: '1.0.0',
    items: options.ids.map(id => ({ id, hash: `hash-${id}` })),
    excluded: []
  })
  await writeJson(path.join(runDir, 'facts.json'), options.facts || {
    checklist_version: '1.0.0',
    answers: {}
  })
  await writeJson(path.join(runDir, 'questions.json'), {
    checklist_version: '1.0.0',
    questions: options.questions || []
  })
  await writeJson(path.join(runDir, 'changed.json'), {
    checklist_version: '1.0.0',
    added: [],
    removed: [],
    changed: [],
    renamed: {},
    ...(options.changed || {})
  })
  return runDir
}

function runCli (previousDir: string, runDir: string) {
  return spawnSync(process.execPath, [
    scriptPath,
    '--previous', previousDir,
    '--run', runDir
  ], { encoding: 'utf8' })
}

function reasonsFor (reauditData: Record<string, any>, id: string): string[] {
  const entry = reauditData.rejudge.find((candidate: Record<string, any>) => candidate.id === id)
  return entry ? entry.reasons : []
}

// Any change since the previous run judges every item again: those it touches only indirectly
// give files-changed as their reason, and nothing is carried.
function assertFilesChanged (reauditData: Record<string, any>, ids: string[]): void {
  for (const id of ids) assert.deepEqual(reasonsFor(reauditData, id), ['files-changed'])
  assert.deepEqual(reauditData.carry, [])
}

after(async () => {
  for (const root of tempRoots) await fs.rm(root, { recursive: true, force: true })
})

test('glob matching handles *, **, ?, plain paths and directory prefixes', () => {
  assert.equal(globMatches('docs/**', 'docs/runbook.md'), true)
  assert.equal(globMatches('docs/**', 'docs/a/runbook.md'), true)
  assert.equal(globMatches('docs/**', 'src/runbook.md'), false)
  assert.equal(globMatches('**/*.md', 'README.md'), true)
  assert.equal(globMatches('**/*.md', 'docs/a/README.md'), true)
  assert.equal(globMatches('docs/?eadme.md', 'docs/readme.md'), true)
  assert.equal(globMatches('docs/*.md', 'docs/a/b.md'), false)
  assert.equal(globMatches('docs/', 'docs/runbook.md'), true)
  assert.equal(globMatches('docs/', 'docs/a/runbook.md'), true)
  assert.equal(globMatches('docs/runbook.md', 'docs/runbook.md'), true)
  assert.equal(globMatches('docs/runbook.md', 'docs/other.md'), false)
  assert.equal(globMatches('docs/runbook.md', 'docs/runbook.md/extra'), false)
})

test('unsafe paths are recognized the same way for evidence and searched', () => {
  for (const unsafe of ['/etc/passwd', '../outside', 'C:/secrets', 'docs\\runbook.md', '']) {
    assert.notEqual(pathProblem(unsafe), null)
  }
  assert.equal(pathProblem('docs/runbook.md'), null)
  assert.equal(pathProblem('docs/**'), null)
})

test('checklist-changed rejudges changed, added and renamed ids', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [
      {
        group: 'code',
        verdicts: [
          { id: 'changed-id', outcome: 'pass', summary: 'still passing', evidence: [{ path: 'src/app.js' }] },
          { id: 'added-id', outcome: 'pass', summary: 'previously judged' },
          { id: 'old-id', outcome: 'pass', summary: 'renamed item' },
          { id: 'carried-id', outcome: 'pass', summary: 'carry me' }
        ]
      }
    ]
  })
  const runDir = await writeNewRun(repo, {
    ids: ['changed-id', 'added-id', 'new-id', 'carried-id'],
    changed: {
      changed: ['changed-id'],
      added: ['added-id'],
      renamed: { 'old-id': 'new-id' }
    }
  })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'changed-id'), ['checklist-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'added-id'), ['checklist-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'new-id'), ['checklist-changed'])
  assert.deepEqual(result.reaudit.carry, ['carried-id'])
  assert.deepEqual(result.reaudit.relive, [])
  assert.deepEqual(result.carried.verdicts.map((verdict: Record<string, any>) => verdict.id), ['carried-id'])
})

test('evidence-changed rejudges an item whose evidence appears in the working-tree diff', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{
        id: 'code.item',
        outcome: 'pass',
        summary: 'app uses the module',
        evidence: [{ path: 'src/app.js', note: 'the entry point' }]
      }]
    }]
  })
  await fs.writeFile(path.join(repo.root, 'src', 'app.js'), 'module.exports = 2\n')
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.item'), ['evidence-changed'])
  assert.deepEqual(result.reaudit.carry, [])
})

test('absence-resolved rejudges a fail by absence when the diff adds a matching file', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{
        id: 'operations.runbook',
        outcome: 'fail',
        summary: 'no runbook',
        evidence: [],
        searched: ['docs/**']
      }]
    }]
  })
  await fs.writeFile(path.join(repo.root, 'docs', 'runbook.md'), '# runbook\n')
  git(repo.root, ['add', 'docs/runbook.md'])
  const runDir = await writeNewRun(repo, { ids: ['operations.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
})

test('an untracked new file resolves a fail by absence too', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{
        id: 'operations.runbook',
        outcome: 'fail',
        summary: 'no runbook',
        evidence: [],
        searched: ['docs/**']
      }]
    }]
  })
  await fs.mkdir(path.join(repo.root, 'docs'), { recursive: true })
  await fs.writeFile(path.join(repo.root, 'docs', 'oncall.md'), '# on-call runbook\n')
  const runDir = await writeNewRun(repo, { ids: ['operations.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
})

test('a file moved into a searched location resolves a fail by absence', async () => {
  const repo = await makeRepo({ 'notes.txt': '# Runbook\n\nRestart the service, then check the queue depth.\n' })
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{
        id: 'operations.runbook',
        outcome: 'fail',
        summary: 'no runbook',
        evidence: [],
        searched: ['docs/**']
      }]
    }]
  })
  await fs.mkdir(path.join(repo.root, 'docs'), { recursive: true })
  git(repo.root, ['mv', 'notes.txt', 'docs/runbook.md'])
  const runDir = await writeNewRun(repo, { ids: ['operations.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
})

test('a modified file does not resolve a fail by absence', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{
        id: 'operations.runbook',
        outcome: 'fail',
        summary: 'no runbook',
        evidence: [],
        searched: ['docs/**']
      }]
    }]
  })
  await fs.writeFile(path.join(repo.root, 'docs', 'existing.md'), '# changed docs\n')
  const runDir = await writeNewRun(repo, { ids: ['operations.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assertFilesChanged(result.reaudit, ['operations.runbook'])
})

test('a searched file without wildcards that changed resolves a fail by absence', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{
        id: 'operations.readme-runbook',
        outcome: 'fail',
        summary: 'the README has no runbook section',
        searched: ['README.md']
      }]
    }]
  })
  await fs.writeFile(path.join(repo.root, 'README.md'), '# service\n\n## Runbook\n')
  const runDir = await writeNewRun(repo, { ids: ['operations.readme-runbook'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.readme-runbook'), ['absence-resolved'])
  assert.deepEqual(result.reaudit.carry, [])
})

test('answer-changed rejudges an item gated by a question whose answer changed', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    facts: {
      checklist_version: '1.0.0',
      answers: { 'applies_if:security-posture.http': { answer: 'yes', source: 'source', evidence: 'server' } }
    },
    verdicts: [{
      group: 'security',
      verdicts: [{ id: 'security-posture.http', outcome: 'pass', summary: 'headers set', evidence: [{ path: 'src/app.js' }] }]
    }]
  })
  const runDir = await writeNewRun(repo, {
    ids: ['security-posture.http'],
    facts: {
      checklist_version: '1.0.0',
      answers: { 'applies_if:security-posture.http': { answer: 'no', source: 'source', evidence: 'no server' } }
    },
    questions: [{
      id: 'applies_if:security-posture.http',
      items: ['security-posture.http']
    }]
  })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'security-posture.http'), ['answer-changed'])
})

test('no-previous-verdict rejudges an id the previous run never judged', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{ id: 'code.old', outcome: 'pass', summary: 'old item' }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['code.new', 'code.old'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.new'), ['no-previous-verdict'])
  assert.deepEqual(result.reaudit.carry, ['code.old'])
})

test('a change to a file no verdict cites judges every item again', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'security',
      verdicts: [
        { id: 'security.rate-limits', outcome: 'pass', summary: 'every route is limited', evidence: [{ path: 'src/app.js', note: 'the routes' }] },
        { id: 'security.runbook', outcome: 'fail', summary: 'no runbook', searched: ['docs/runbook*.md'] }
      ]
    }]
  })
  // A route added in a file neither verdict cites or searched.
  await fs.writeFile(path.join(repo.root, 'src', 'routes.js'), 'module.exports = []\n')
  git(repo.root, ['add', '-A'])
  git(repo.root, ['commit', '-q', '-m', 'add a route'])
  const runDir = await writeNewRun(repo, { ids: ['security.rate-limits', 'security.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assertFilesChanged(result.reaudit, ['security.rate-limits', 'security.runbook'])
  assert.deepEqual(result.carried.verdicts, [])
  assert.equal(result.summary, 'Re-audit: 2 to judge again, 0 carried, 0 to query live again.\n')
})

test("the audit's own files, and changes outside the audited directory, judge nothing again", async () => {
  const repo = await makeRepo({ 'svc/src/a.js': 'module.exports = 1\n', 'other/index.js': 'module.exports = 2\n' })
  const svc = { root: path.join(repo.root, 'svc'), commit: repo.commit }
  const previousDir = await writePreviousRun(svc, {
    verdicts: [{ group: 'code', verdicts: [{ id: 'code.item', outcome: 'pass', summary: 'a', evidence: [{ path: 'src/a.js', note: 'a' }] }] }]
  })
  // Step 2 rewrites applicability.yaml every run; the other package isn't audited.
  await fs.writeFile(path.join(svc.root, '.nsolid', 'checklist', 'applicability.yaml'), 'answers: {}\n')
  await fs.writeFile(path.join(repo.root, 'other', 'index.js'), 'module.exports = 3\n')
  const runDir = await writeNewRun(svc, { ids: ['code.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.rejudge, [])
  assert.deepEqual(result.reaudit.carry, ['code.item'])
})

test('carry copies a verdict unchanged, sets its group and carried_from, and prints the summary', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{
        id: 'code.item',
        outcome: 'pass',
        confidence: 'judgment',
        summary: 'the module is centralized',
        evidence: [{ path: 'src/app.js', lines: '1', note: 'one entry point' }],
        checks: [{ result: 'pass' }]
      }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(cli.stdout, 'Re-audit: 0 to judge again, 1 carried, 0 to query live again.\n')

  const reauditData = await readJson(path.join(runDir, 'reaudit.json'))
  assert.equal(reauditData.previous, PREVIOUS_STAMP)
  assert.equal(reauditData.commit, repo.commit)
  assert.deepEqual(reauditData.rejudge, [])
  assert.deepEqual(reauditData.carry, ['code.item'])
  assert.deepEqual(reauditData.relive, [])

  const carried = await readJson(path.join(runDir, 'verdicts', 'carried.json'))
  assert.equal(carried.group, 'carried')
  assert.equal(carried.verdicts.length, 1)
  assert.deepEqual(carried.verdicts[0], {
    id: 'code.item',
    outcome: 'pass',
    confidence: 'judgment',
    summary: 'the module is centralized',
    evidence: [{ path: 'src/app.js', lines: '1', note: 'one entry point' }],
    checks: [{ result: 'pass' }],
    group: 'code',
    carried_from: PREVIOUS_STAMP
  })
})

test('a verdict already carried keeps its original group and gets the new carried_from', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'carried',
      verdicts: [{
        id: 'security.item',
        outcome: 'pass',
        summary: 'still passing',
        group: 'security',
        carried_from: '2026-09-01T09-00-00-000Z'
      }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['security.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.carry, ['security.item'])
  const carried = await readJson(path.join(runDir, 'verdicts', 'carried.json'))
  assert.equal(carried.verdicts[0].group, 'security')
  assert.equal(carried.verdicts[0].carried_from, PREVIOUS_STAMP)
})

test('a live result is carried as a static verdict, stripped of live and listed for relive', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'runtime',
      verdicts: [{
        id: 'runtime.item',
        outcome: 'pass',
        summary: 'confirmed in the runtime',
        evidence: [{ path: 'src/app.js' }],
        live: {
          status: 'confirmed',
          tools: ['query_metric'],
          observed_at: '2026-10-01T09:00:00.000Z',
          note: 'saw the metric'
        }
      }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['runtime.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.carry, ['runtime.item'])
  assert.deepEqual(result.reaudit.relive, ['runtime.item'])
  assert.equal(result.summary, 'Re-audit: 0 to judge again, 1 carried, 1 to query live again.\n')

  const carried = await readJson(path.join(runDir, 'verdicts', 'carried.json'))
  assert.equal(carried.verdicts[0].live, undefined)
  assert.equal(carried.verdicts[0].carried_from, PREVIOUS_STAMP)
  assert.equal(carried.verdicts[0].group, 'runtime')
})

test('an unreachable previous commit exits 1 with a clear message', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{ id: 'code.item', outcome: 'pass', summary: 'item' }]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)
  run.commit = '0123456789abcdef0123456789abcdef01234567'
  await writeJson(runFile, run)
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the previous run's commit is not in this repository; run a full audit/)
  await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
})

test('a fix judged uncommitted and reverted since is judged again', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [
        {
          id: 'code.fixed',
          outcome: 'pass',
          summary: 'the fix was in the working tree',
          evidence: [{ path: 'src/app.js', note: 'the fix' }]
        },
        {
          id: 'code.untracked',
          outcome: 'pass',
          summary: 'a new file nobody committed',
          evidence: [{ path: 'src/new.js', note: 'the new file' }]
        },
        {
          id: 'code.clean',
          outcome: 'pass',
          summary: 'untouched',
          evidence: [{ path: 'README.md', note: 'the readme' }]
        }
      ]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)
  run.dirty = true
  run.dirty_paths = ['src/app.js', 'src/new.js']
  await writeJson(runFile, run)
  // The tree is back at the previous commit: the fix was reverted and the new file deleted.
  const runDir = await writeNewRun(repo, { ids: ['code.fixed', 'code.untracked', 'code.clean'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.fixed'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.untracked'), ['evidence-changed'])
  assertFilesChanged(result.reaudit, ['code.clean'])
})

test('a runbook deleted uncommitted and restored since resolves the fail by absence', async () => {
  const repo = await makeRepo({ 'README.md': '# service\n', 'docs/runbook.md': '# runbook\n' })
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{
        id: 'ops.runbook',
        outcome: 'fail',
        summary: 'no runbook',
        searched: ['docs/runbook*.md']
      }]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)
  run.dirty = true
  run.dirty_paths = ['docs/runbook.md']
  await writeJson(runFile, run)
  // The runbook is back, so the tree matches the previous commit again.
  const runDir = await writeNewRun(repo, { ids: ['ops.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'ops.runbook'), ['absence-resolved'])
  assert.deepEqual(result.reaudit.carry, [])
})

test('a runbook deleted uncommitted and still gone leaves the fail by absence unresolved', async () => {
  const repo = await makeRepo({ 'README.md': '# service\n', 'docs/runbook.md': '# runbook\n' })
  await fs.rm(path.join(repo.root, 'docs', 'runbook.md'))
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{ id: 'ops.runbook', outcome: 'fail', summary: 'no runbook', searched: ['docs/runbook*.md'] }]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)
  await writeJson(runFile, { ...run, dirty: true, dirty_paths: ['docs/runbook.md'] })
  const runDir = await writeNewRun(repo, { ids: ['ops.runbook'] })

  const result = await reaudit(previousDir, runDir)
  assertFilesChanged(result.reaudit, ['ops.runbook'])
})

test('the SKILL.md capture keeps a non-ASCII dirty path unquoted, and the re-audit accepts it', async () => {
  const repo = await makeRepo()
  await fs.writeFile(path.join(repo.root, 'docs', 'café.md'), '# notes\n')
  const captured = [
    git(repo.root, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', 'HEAD']),
    git(repo.root, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'])
  ].join('').split('\n').filter(Boolean)
  assert.deepEqual(captured, ['docs/café.md'])

  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{ id: 'code.item', outcome: 'pass', summary: 'item', evidence: [{ path: 'docs/café.md', note: 'notes' }] }]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)
  await writeJson(runFile, { ...run, dirty: true, dirty_paths: captured })
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.item'), ['evidence-changed'])
})

test('in a monorepo package, paths are relative to the directory holding .nsolid', async () => {
  const repo = await makeRepo({
    'svc/src/a.js': 'module.exports = 1\n',
    'svc/docs/existing.md': '# docs\n',
    'svc/src/restored.js': 'module.exports = 3\n',
    'other/index.js': 'module.exports = 2\n'
  })
  // The audit runs in svc/, so .nsolid and every evidence path live there.
  const svc = { root: path.join(repo.root, 'svc'), commit: repo.commit }
  // The SKILL.md capture, run in svc/ while restored.js was deleted and not committed.
  await fs.rm(path.join(svc.root, 'src', 'restored.js'))
  const captured = [
    git(svc.root, ['-c', 'core.quotePath=false', 'diff', '--relative', '--name-only', '--no-renames', 'HEAD']),
    git(svc.root, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'])
  ].join('').split('\n').filter(Boolean)
  assert.deepEqual(captured, ['src/restored.js'])
  git(repo.root, ['checkout', '--', 'svc/src/restored.js'])

  const previousDir = await writePreviousRun(svc, {
    verdicts: [{
      group: 'code',
      verdicts: [
        { id: 'code.committed', outcome: 'pass', summary: 'a', evidence: [{ path: 'src/a.js', note: 'a' }] },
        { id: 'code.dirty', outcome: 'pass', summary: 'restored', evidence: [{ path: 'src/restored.js', note: 'r' }] },
        { id: 'code.missing-in-dirty', outcome: 'fail', summary: 'none', searched: ['src/restored*.js'] },
        { id: 'docs.outside', outcome: 'fail', summary: 'no notes', searched: ['**/*.md'] }
      ]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)
  await writeJson(runFile, { ...run, dirty: true, dirty_paths: captured })

  // A committed change inside svc/, and a new Markdown file outside it.
  await fs.writeFile(path.join(svc.root, 'src', 'a.js'), 'module.exports = 10\n')
  await fs.mkdir(path.join(repo.root, 'other', 'docs'), { recursive: true })
  await fs.writeFile(path.join(repo.root, 'other', 'docs', 'notes.md'), '# notes\n')
  git(repo.root, ['add', '-A'])
  git(repo.root, ['commit', '-q', '-m', 'change'])
  const runDir = await writeNewRun(svc, {
    ids: ['code.committed', 'code.dirty', 'code.missing-in-dirty', 'docs.outside']
  })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.committed'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.dirty'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.missing-in-dirty'), ['absence-resolved'])
  assertFilesChanged(result.reaudit, ['docs.outside'])
})

test('a previous run in another schema version, or without one, needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{ group: 'code', verdicts: [{ id: 'code.item', outcome: 'pass', summary: 'item', evidence: [{ path: 'src/app.js', note: 'app' }] }] }]
  })
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })
  const runFile = path.join(previousDir, 'run.json')
  const run = await readJson(runFile)

  await writeJson(runFile, { ...run, schema_version: '0' })
  assert.throws(() => reaudit(previousDir, runDir), /schema version 0 and this one uses 1; run a full audit/)

  const { schema_version: _omitted, ...withoutVersion } = run
  await writeJson(runFile, withoutVersion)
  assert.throws(() => reaudit(previousDir, runDir), /doesn't record its schema version; run a full audit/)
})

test('a dirty previous run without dirty_paths, or with an unsafe one, needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{ id: 'code.item', outcome: 'pass', summary: 'item' }]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })

  for (const [change, message] of [
    [{ dirty: true, dirty_paths: undefined }, /doesn't record which files had uncommitted changes; run a full audit/],
    [{ dirty: undefined, dirty_paths: undefined }, /doesn't record which files had uncommitted changes; run a full audit/],
    [{ dirty: true, dirty_paths: ['../outside.js'] }, /dirty_paths\[0\] must not contain a '\.\.' segment; run a full audit/]
  ] as const) {
    const run = await readJson(runFile)
    await writeJson(runFile, { ...run, ...change })
    const cli = runCli(previousDir, runDir)
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, message)
    await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
  }
})

test('unsafe previous paths are skipped for matching and listed as warnings', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'security',
      verdicts: [{
        id: 'security.item',
        outcome: 'fail',
        summary: 'missing control',
        evidence: [{ path: '/etc/passwd' }, { path: 'C:\\secrets' }],
        searched: ['../outside', 'docs\\runbook.md']
      }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['security.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.carry, ['security.item'])
  assert.deepEqual(result.reaudit.warnings.map((warning: Record<string, any>) => warning.path), [
    '/etc/passwd',
    'C:\\secrets',
    '../outside',
    'docs\\runbook.md'
  ])
  assert.deepEqual(result.reaudit.warnings.map((warning: Record<string, any>) => warning.field), [
    'evidence[0].path',
    'evidence[1].path',
    'searched[0]',
    'searched[1]'
  ])
})

test('the new run gets private reaudit files and a private verdicts directory', {
  skip: process.platform === 'win32'
}, async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'code',
      verdicts: [{ id: 'code.item', outcome: 'pass', summary: 'item' }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['code.item'] })

  const result = await reaudit(previousDir, runDir)
  assert.equal(result.summary, 'Re-audit: 0 to judge again, 1 carried, 0 to query live again.\n')
  assert.equal((await fs.stat(path.join(runDir, 'reaudit.json'))).mode & 0o777, 0o600)
  assert.equal((await fs.stat(path.join(runDir, 'verdicts', 'carried.json'))).mode & 0o777, 0o600)
  assert.equal((await fs.stat(path.join(runDir, 'verdicts'))).mode & 0o777, 0o700)
})

// A superproject whose vendor/lib is a submodule holding src/limits.js, src/other.js and
// docs/existing.md. Submodule clones from a local path need protocol.file.allow.
async function makeRepoWithSubmodule (): Promise<Repo & { lib: string }> {
  const lib = await makeRepo({
    'src/limits.js': 'module.exports = 1\n',
    'src/other.js': 'module.exports = 1\n',
    'docs/existing.md': '# docs\n'
  })
  const repo = await makeRepo()
  git(repo.root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor/lib'])
  const inner = path.join(repo.root, 'vendor', 'lib')
  git(inner, ['config', 'user.name', 'Checklist Test'])
  git(inner, ['config', 'user.email', 'checklist@example.com'])
  git(repo.root, ['commit', '-q', '-m', 'add the submodule'])
  return { root: repo.root, commit: git(repo.root, ['rev-parse', 'HEAD']).trim(), lib: lib.root }
}

const SUBMODULE_VERDICTS = [{
  group: 'code',
  verdicts: [
    { id: 'code.limits', outcome: 'pass', summary: 'limits are set', evidence: [{ path: 'vendor/lib/src/limits.js' }] },
    { id: 'code.other', outcome: 'pass', summary: 'other holds', evidence: [{ path: 'vendor/lib/src/other.js' }] },
    { id: 'code.app', outcome: 'pass', summary: 'app holds', evidence: [{ path: 'src/app.js' }] },
    { id: 'operations.runbook', outcome: 'fail', summary: 'no runbook', evidence: [], searched: ['vendor/lib/docs/runbook*.md'] }
  ]
}]
const SUBMODULE_IDS = ['code.limits', 'code.other', 'code.app', 'operations.runbook']

test('a change inside a submodule whose pointer moved selects the items with evidence there', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  const inner = path.join(repo.root, 'vendor', 'lib')
  await fs.writeFile(path.join(inner, 'src', 'limits.js'), 'module.exports = 2\n')
  await fs.writeFile(path.join(inner, 'docs', 'runbook-payments.md'), '# runbook\n')
  git(inner, ['add', '-A'])
  git(inner, ['commit', '-q', '-m', 'raise the limit, add a runbook'])
  git(repo.root, ['commit', '-q', '-am', 'bump the submodule'])
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
  assertFilesChanged(result.reaudit, ['code.other', 'code.app'])
})

test('uncommitted changes inside a submodule count, with its pointer unchanged', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  const inner = path.join(repo.root, 'vendor', 'lib')
  await fs.writeFile(path.join(inner, 'src', 'limits.js'), 'module.exports = 2\n')
  await fs.writeFile(path.join(inner, 'docs', 'runbook-payments.md'), '# runbook\n')
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
  assertFilesChanged(result.reaudit, ['code.other', 'code.app'])
})

test('a runbook written inside a submodule and not committed resolves a fail by absence', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  // The only change: an untracked file inside the submodule. git diff leaves such a submodule out
  // unless told not to ignore it.
  await fs.writeFile(path.join(repo.root, 'vendor', 'lib', 'docs', 'runbook-payments.md'), '# runbook\n')
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
  assertFilesChanged(result.reaudit, ['code.limits', 'code.other', 'code.app'])
})

test("a submodule whose previous commit isn't fetched counts as changed throughout", async () => {
  const repo = await makeRepoWithSubmodule()
  const current = git(path.join(repo.root, 'vendor', 'lib'), ['rev-parse', 'HEAD']).trim()
  // The audited commit points the submodule at a commit this checkout never fetched.
  const unfetched = 'f'.repeat(40)
  git(repo.root, ['update-index', '--cacheinfo', `160000,${unfetched},vendor/lib`])
  git(repo.root, ['commit', '-q', '-m', 'point at an unfetched commit'])
  const audited = git(repo.root, ['rev-parse', 'HEAD']).trim()
  const previousDir = await writePreviousRun({ root: repo.root, commit: audited }, { verdicts: SUBMODULE_VERDICTS })
  git(repo.root, ['update-index', '--cacheinfo', `160000,${current},vendor/lib`])
  git(repo.root, ['commit', '-q', '-m', 'point back'])
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.other'), ['evidence-changed'])
  assertFilesChanged(result.reaudit, ['code.app', 'operations.runbook'])
})

test('a submodule added since the previous run counts its files as added', async () => {
  const lib = await makeRepo({ 'docs/runbook-payments.md': '# runbook\n' })
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  git(repo.root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor/lib'])
  git(repo.root, ['commit', '-q', '-m', 'add the submodule'])
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'operations.runbook'), ['absence-resolved'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.limits'), ['evidence-changed'])
  assertFilesChanged(result.reaudit, ['code.app'])
})

test('a submodule that was dirty in the previous run counts as changed throughout', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), dirty: true, dirty_paths: ['vendor/lib'] })
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.other'), ['evidence-changed'])
  assertFilesChanged(result.reaudit, ['code.app', 'operations.runbook'])
})

// A fail by absence that searched under vendor/lib while docs/existing.md was deleted there,
// uncommitted: the previous run recorded the submodule as dirty.
const DOCS_ABSENT = [{
  group: 'operations',
  verdicts: [{ id: 'ops.docs', outcome: 'fail', summary: 'no docs', evidence: [], searched: ['vendor/lib/docs/**'] }]
}]

test('a file deleted inside a submodule that was dirty, and restored since, resolves a fail by absence', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: DOCS_ABSENT })
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), dirty: true, dirty_paths: ['vendor/lib'] })
  // docs/existing.md is back, and neither commit moved: the diff is empty.
  const runDir = await writeNewRun(repo, { ids: ['ops.docs'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'ops.docs'), ['absence-resolved'])
  assert.deepEqual(result.reaudit.carry, [])
})

test('a file deleted inside a submodule that was dirty, and still gone, leaves the fail by absence unresolved', async () => {
  const repo = await makeRepoWithSubmodule()
  await fs.rm(path.join(repo.root, 'vendor', 'lib', 'docs', 'existing.md'))
  const previousDir = await writePreviousRun(repo, { verdicts: DOCS_ABSENT })
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), dirty: true, dirty_paths: ['vendor/lib'] })
  const runDir = await writeNewRun(repo, { ids: ['ops.docs'] })

  const result = await reaudit(previousDir, runDir)
  assertFilesChanged(result.reaudit, ['ops.docs'])
})

test('a file restored inside a submodule nested in one that was dirty resolves a fail by absence', async () => {
  const sub = await makeRepo({ 'docs/existing.md': '# docs\n' })
  const lib = await makeRepo({ 'src/limits.js': 'module.exports = 1\n' })
  git(lib.root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.root, 'sub'])
  git(lib.root, ['commit', '-q', '-m', 'add the nested submodule'])
  const repo = await makeRepo()
  git(repo.root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor/lib'])
  git(repo.root, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive'])
  git(repo.root, ['commit', '-q', '-m', 'add the submodule'])
  const audited = { root: repo.root, commit: git(repo.root, ['rev-parse', 'HEAD']).trim() }
  const previousDir = await writePreviousRun(audited, {
    verdicts: [{
      group: 'operations',
      verdicts: [{ id: 'ops.docs', outcome: 'fail', summary: 'no docs', evidence: [], searched: ['vendor/lib/sub/docs/**'] }]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), dirty: true, dirty_paths: ['vendor/lib'] })
  const runDir = await writeNewRun(audited, { ids: ['ops.docs'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'ops.docs'), ['absence-resolved'])
})

test('a submodule that was dirty and is no longer checked out counts as changed throughout', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), dirty: true, dirty_paths: ['vendor/lib'] })
  git(repo.root, ['submodule', 'deinit', '-q', '-f', 'vendor/lib'])
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'code.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'code.other'), ['evidence-changed'])
  assertFilesChanged(result.reaudit, ['code.app', 'operations.runbook'])
})

test('an untracked repository listed dirty as nested/ counts as changed throughout, its files as added', async () => {
  const repo = await makeRepo()
  const nested = path.join(repo.root, 'nested')
  await fs.mkdir(path.join(nested, 'docs'), { recursive: true })
  await fs.writeFile(path.join(nested, 'docs', 'existing.md'), '# docs\n')
  git(nested, ['init', '-q'])
  git(nested, ['-c', 'user.name=Checklist Test', '-c', 'user.email=checklist@example.com', 'add', '-A'])
  git(nested, ['-c', 'user.name=Checklist Test', '-c', 'user.email=checklist@example.com', 'commit', '-q', '-m', 'docs'])
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [
        { id: 'ops.docs', outcome: 'fail', summary: 'no docs', evidence: [], searched: ['nested/docs/**'] },
        { id: 'ops.cited', outcome: 'pass', summary: 'docs hold', evidence: [{ path: 'nested/docs/existing.md' }] }
      ]
    }]
  })
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), dirty: true, dirty_paths: ['nested/'] })
  const runDir = await writeNewRun(repo, { ids: ['ops.docs', 'ops.cited'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'ops.docs'), ['absence-resolved'])
  assert.deepEqual(reasonsFor(result.reaudit, 'ops.cited'), ['evidence-changed'])
})

test('an unchanged submodule changes nothing', async () => {
  const repo = await makeRepoWithSubmodule()
  const previousDir = await writePreviousRun(repo, { verdicts: SUBMODULE_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: SUBMODULE_IDS })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.rejudge, [])
  assert.deepEqual(result.reaudit.carry, SUBMODULE_IDS)
})

// A service whose deployment config lives in another repository, `infra`, linked to the audit.
// Evidence read there is `infra:<path>`.
const LINKED_VERDICTS = [{
  group: 'delivery',
  verdicts: [
    { id: 'delivery.limits', outcome: 'pass', summary: 'limits are set', evidence: [{ path: 'infra:clusters/prod/api/values.yaml' }] },
    { id: 'delivery.web', outcome: 'pass', summary: 'web holds', evidence: [{ path: 'infra:clusters/prod/web/values.yaml' }] },
    { id: 'delivery.app', outcome: 'pass', summary: 'app holds', evidence: [{ path: 'src/app.js' }] },
    { id: 'delivery.policy', outcome: 'fail', summary: 'no network policy', evidence: [], searched: ['infra:clusters/prod/**/networkpolicy*.yaml'] }
  ]
}]
const LINKED_IDS = ['delivery.limits', 'delivery.web', 'delivery.app', 'delivery.policy']

async function makeInfraRepo (): Promise<Repo> {
  return await makeRepo({
    'clusters/prod/api/values.yaml': 'replicas: 2\n',
    'clusters/prod/web/values.yaml': 'replicas: 1\n'
  })
}

// Records `infra` in both runs: in the previous one with the commit and dirty paths it judged.
async function linkInfra (previousDir: string, runDir: string, infra: Repo, previous: Record<string, any> = {}): Promise<void> {
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, {
    ...(await readJson(runFile)),
    linked: [{ name: 'infra', path: infra.root, include: ['clusters/prod/**'], commit: infra.commit, dirty: false, dirty_paths: [], ...previous }]
  })
  await writeJson(path.join(runDir, 'run.json'), {
    status: 'in-progress',
    linked: [{ name: 'infra', path: infra.root, include: ['clusters/prod/**'] }]
  })
}

test('a change in a linked repository selects the items with evidence there', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  await fs.writeFile(path.join(infra.root, 'clusters', 'prod', 'api', 'values.yaml'), 'replicas: 3\n')
  await fs.writeFile(path.join(infra.root, 'clusters', 'prod', 'networkpolicy-api.yaml'), 'kind: NetworkPolicy\n')
  git(infra.root, ['add', '-A'])
  git(infra.root, ['commit', '-q', '-m', 'raise replicas, add a policy'])
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  await linkInfra(previousDir, runDir, infra)

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.policy'), ['absence-resolved'])
  assertFilesChanged(result.reaudit, ['delivery.web', 'delivery.app'])
})

// A docs claim alone leaves a fail by absence that cites the doc and records where it searched.
const CITED_ABSENCE_VERDICTS = [{
  group: 'delivery',
  verdicts: [{
    id: 'delivery.policy',
    outcome: 'fail',
    summary: 'the docs say the network policies live in infra, and none is there',
    evidence: [{ path: 'README.md', note: 'says the policies live in the infra repository' }],
    searched: ['infra:clusters/prod/**/networkpolicy*.yaml']
  }]
}]

test('a fail by absence that cites a doc is judged again when what it searched for is added', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: CITED_ABSENCE_VERDICTS })
  await fs.writeFile(path.join(infra.root, 'clusters', 'prod', 'networkpolicy-api.yaml'), 'kind: NetworkPolicy\n')
  git(infra.root, ['add', '-A'])
  git(infra.root, ['commit', '-q', '-m', 'add a policy'])
  const runDir = await writeNewRun(repo, { ids: ['delivery.policy'] })
  await linkInfra(previousDir, runDir, infra)

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.policy'), ['absence-resolved'])
})

test('a fail by absence that cites a doc is not resolved when nothing it searched for is added', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: CITED_ABSENCE_VERDICTS })
  await fs.writeFile(path.join(infra.root, 'clusters', 'prod', 'api', 'values.yaml'), 'replicas: 3\n')
  git(infra.root, ['add', '-A'])
  git(infra.root, ['commit', '-q', '-m', 'raise replicas'])
  const runDir = await writeNewRun(repo, { ids: ['delivery.policy'] })
  await linkInfra(previousDir, runDir, infra)

  const result = await reaudit(previousDir, runDir)
  assertFilesChanged(result.reaudit, ['delivery.policy'])
})

test('uncommitted changes in a linked repository count too', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  await fs.writeFile(path.join(infra.root, 'clusters', 'prod', 'api', 'values.yaml'), 'replicas: 3\n')
  await fs.writeFile(path.join(infra.root, 'clusters', 'prod', 'networkpolicy-api.yaml'), 'kind: NetworkPolicy\n')
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  await linkInfra(previousDir, runDir, infra)

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.policy'), ['absence-resolved'])
  assertFilesChanged(result.reaudit, ['delivery.web', 'delivery.app'])
})

test("a linked repository whose previous commit isn't in its checkout counts as changed throughout", async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  await linkInfra(previousDir, runDir, infra, { commit: 'f'.repeat(40) })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.limits'), ['evidence-changed'])
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.web'), ['evidence-changed'])
  // Nothing there matches the policy the fail searched for: only the change judges it again.
  assertFilesChanged(result.reaudit, ['delivery.app', 'delivery.policy'])
})

test('a linked repository that was dirty in the previous run counts its dirty paths as changed', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  await linkInfra(previousDir, runDir, infra, { dirty: true, dirty_paths: ['clusters/prod/web/values.yaml'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'delivery.web'), ['evidence-changed'])
  assertFilesChanged(result.reaudit, ['delivery.limits', 'delivery.app', 'delivery.policy'])
})

test('a file deleted inside a dirty submodule of a linked repository, and restored since, resolves a fail by absence', async () => {
  const infra = await makeRepoWithSubmodule()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: [{
      group: 'operations',
      verdicts: [{ id: 'ops.docs', outcome: 'fail', summary: 'no docs', evidence: [], searched: ['infra:vendor/lib/docs/**'] }]
    }]
  })
  const runDir = await writeNewRun(repo, { ids: ['ops.docs'] })
  // infra's vendor/lib/docs/existing.md was deleted then, and is back now; neither commit moved.
  await linkInfra(previousDir, runDir, infra, { dirty: true, dirty_paths: ['vendor/lib'] })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(reasonsFor(result.reaudit, 'ops.docs'), ['absence-resolved'])
  assert.deepEqual(result.reaudit.carry, [])
})

test('an unchanged linked repository changes nothing', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  await linkInfra(previousDir, runDir, infra)

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.rejudge, [])
  assert.deepEqual(result.reaudit.carry, LINKED_IDS)
})

test('linking a repository, reading other paths in it, or an unusable name needs a full audit', async () => {
  const infra = await makeInfraRepo()
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })

  // The previous run read no other repository; this one reads infra.
  const added = await writeNewRun(repo, { ids: LINKED_IDS })
  await writeJson(path.join(added, 'run.json'), { status: 'in-progress', linked: [{ name: 'infra', path: infra.root, include: ['clusters/prod/**'] }] })
  let cli = runCli(previousDir, added)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the linked repositories, or the paths read in them, changed since the previous run; run a full audit/)
  await assert.rejects(fs.access(path.join(added, 'reaudit.json')), { code: 'ENOENT' })

  // Both read infra, but this run reads other paths in it.
  const moved = await writeNewRun(repo, { stamp: '2026-10-03T09-00-00-000Z', ids: LINKED_IDS })
  await linkInfra(previousDir, moved, infra)
  await writeJson(path.join(moved, 'run.json'), { status: 'in-progress', linked: [{ name: 'infra', path: infra.root, include: ['clusters/staging/**'] }] })
  cli = runCli(previousDir, moved)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /changed since the previous run; run a full audit/)

  // A one-letter name would read as a drive letter in evidence paths.
  const runFile = path.join(previousDir, 'run.json')
  await writeJson(runFile, { ...(await readJson(runFile)), linked: [{ name: 'x', path: infra.root, include: [], commit: infra.commit, dirty: false, dirty_paths: [] }] })
  cli = runCli(previousDir, moved)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /linked\[0\] needs a name of two or more lowercase letters/)

  // A leading '.', '_' or '-' is refused too, and the message says the name starts with a letter or digit.
  await writeJson(runFile, { ...(await readJson(runFile)), linked: [{ name: '_infra', path: infra.root, include: [], commit: infra.commit, dirty: false, dirty_paths: [] }] })
  cli = runCli(previousDir, moved)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /linked\[0\] needs a name .*, starting with a letter or digit; run a full audit/)
})

// "Every service" verdicts count the services in inventory.json.
const INVENTORY_VERDICTS = [{
  group: 'code',
  verdicts: [{ id: 'code.crash', outcome: 'pass', summary: 'every service registers crash handlers', evidence: [{ path: 'src/app.js' }] }]
}]

function inventoryOf (...paths: string[]): Record<string, any> {
  return {
    services: paths.map(file => ({ name: path.basename(file), path: file, kind: 'server', entrypoints: [`${file}/src/main.js`] })),
    excluded: []
  }
}

function inventoryWith (...services: Array<{ name: string, path: string, entrypoints: string[], [field: string]: unknown }>): Record<string, any> {
  return { services: services.map(service => ({ kind: 'server', ...service })), excluded: [] }
}

test('the same services, in any order, carry as before', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS })
  await writeJson(path.join(previousDir, 'inventory.json'), inventoryOf('apps/api', 'apps/worker'))
  const runDir = await writeNewRun(repo, { ids: ['code.crash'] })
  await writeJson(path.join(runDir, 'inventory.json'), inventoryOf('apps/worker', 'apps/api'))

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.rejudge, [])
  assert.deepEqual(result.reaudit.carry, ['code.crash'])
})

test('a service added or removed since the previous run needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS })
  await writeJson(path.join(previousDir, 'inventory.json'), inventoryOf('apps/api', 'apps/worker'))
  const runDir = await writeNewRun(repo, { ids: ['code.crash'] })
  await writeJson(path.join(runDir, 'inventory.json'), inventoryOf('apps/api', 'apps/ingest'))

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the services changed since the previous run \(added apps\/ingest \(server; apps\/ingest\/src\/main\.js\); removed apps\/worker \(server; apps\/worker\/src\/main\.js\)\); run a full audit/)
  await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
})

test('a second service at a path already listed needs a full audit', async () => {
  const repo = await makeRepo()
  const api = { name: 'api', path: '.', entrypoints: ['src/app.js'] }
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS, inventory: inventoryWith(api) })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: inventoryWith(api, { name: 'worker', path: '.', entrypoints: ['src/worker.js'] })
  })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the services changed since the previous run \(added \. \(server; src\/worker\.js\)\); run a full audit/)
  await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
  await assert.rejects(fs.access(path.join(runDir, 'verdicts', 'carried.json')), { code: 'ENOENT' })
})

test('the same service listed twice still counts as one added', async () => {
  const repo = await makeRepo()
  const api = { name: 'api', path: '.', entrypoints: [] }
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS, inventory: inventoryWith(api) })
  const runDir = await writeNewRun(repo, { ids: ['code.crash'], inventory: inventoryWith(api, { ...api, name: 'worker' }) })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the services changed since the previous run \(added \. \(server\)\); run a full audit/)
})

test('a new entrypoint in a service needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: INVENTORY_VERDICTS,
    inventory: inventoryWith({ name: 'api', path: '.', entrypoints: ['src/app.js'] })
  })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: inventoryWith({ name: 'api', path: '.', entrypoints: ['src/app.js', 'src/worker.js'] })
  })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /\(added \. \(server; src\/app\.js, src\/worker\.js\); removed \. \(server; src\/app\.js\)\); run a full audit/)
})

test('a renamed service, or its entrypoints in another order, carries as before', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, {
    verdicts: INVENTORY_VERDICTS,
    inventory: inventoryWith({ name: 'api', path: '.', entrypoints: ['src/app.js', 'src/cron.js'] })
  })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: inventoryWith({ name: 'server', path: '.', entrypoints: ['src/cron.js', 'src/app.js'] })
  })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.carry, ['code.crash'])
})

// A pass that cites one manifest says nothing about another the service is mapped to now.
const LIMITS_VERDICTS = [{
  group: 'deploy',
  verdicts: [{ id: 'deploy.limits', outcome: 'pass', summary: 'the manifest sets resource limits', evidence: [{ path: 'deploy/old.yaml' }] }]
}]

test('a service mapped to another unchanged manifest needs a full audit', async () => {
  const repo = await makeRepo({
    'src/app.js': 'module.exports = 1\n',
    'deploy/old.yaml': 'resources:\n  limits:\n    memory: 512Mi\n',
    'deploy/new.yaml': 'replicas: 2\n'
  })
  const api = { name: 'api', path: '.', entrypoints: ['src/app.js'] }
  const previousDir = await writePreviousRun(repo, {
    verdicts: LIMITS_VERDICTS,
    inventory: inventoryWith({ ...api, deploy: ['deploy/old.yaml'] })
  })
  const runDir = await writeNewRun(repo, {
    ids: ['deploy.limits'],
    inventory: inventoryWith({ ...api, deploy: ['deploy/new.yaml'] })
  })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the services changed since the previous run \(added \. \(server; src\/app\.js; deploy deploy\/new\.yaml\); removed \. \(server; src\/app\.js; deploy deploy\/old\.yaml\)\); run a full audit/)
  await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
  await assert.rejects(fs.access(path.join(runDir, 'verdicts', 'carried.json')), { code: 'ENOENT' })
})

test('a service with another Dockerfile or kind needs a full audit', async () => {
  const api = { name: 'api', path: '.', entrypoints: ['src/app.js'], image: 'Dockerfile' }
  for (const [changed, added] of [
    [{ image: 'Dockerfile.slim' }, String.raw`\(server; src\/app\.js; image Dockerfile\.slim\)`],
    [{ kind: 'worker' }, String.raw`\(worker; src\/app\.js; image Dockerfile\)`]
  ] as const) {
    const repo = await makeRepo()
    const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS, inventory: inventoryWith(api) })
    const runDir = await writeNewRun(repo, { ids: ['code.crash'], inventory: inventoryWith({ ...api, ...changed }) })

    const cli = runCli(previousDir, runDir)
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, new RegExp(`added \\. ${added}`))
    await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
    await assert.rejects(fs.access(path.join(runDir, 'verdicts', 'carried.json')), { code: 'ENOENT' })
  }
})

test('an image or deploy written as null is the same as none', async () => {
  const repo = await makeRepo()
  const api = { name: 'api', path: '.', entrypoints: ['src/app.js'] }
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS, inventory: inventoryWith(api) })
  const runDir = await writeNewRun(repo, { ids: ['code.crash'], inventory: inventoryWith({ ...api, image: null, deploy: null }) })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.carry, ['code.crash'])
})

test('the same deployment config, in any order or listed twice, carries as before', async () => {
  const repo = await makeRepo()
  const api = { name: 'api', path: '.', entrypoints: ['src/app.js'] }
  const previousDir = await writePreviousRun(repo, {
    verdicts: INVENTORY_VERDICTS,
    inventory: inventoryWith({ ...api, deploy: ['infra:deploy/api.yaml', 'infra:deploy/hpa.yaml'] })
  })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: inventoryWith({ ...api, deploy: ['infra:deploy/hpa.yaml', 'infra:deploy/api.yaml', 'infra:deploy/hpa.yaml'] })
  })

  const result = await reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.carry, ['code.crash'])
})

test('a deploy that is not a list of paths needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: { services: [{ name: 'app', path: '.', kind: 'server', entrypoints: ['src/app.js'], deploy: 'deploy/app.yaml' }], excluded: [] }
  })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /this run's inventory\.json services\[0\] has a deploy that isn't a list of paths; run a full audit/)
})

test('an image that is not a path needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: { services: [{ name: 'app', path: '.', kind: 'server', entrypoints: ['src/app.js'], image: '' }], excluded: [] }
  })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /this run's inventory\.json services\[0\] has an image that isn't a string; run a full audit/)
})

test('a service without an entrypoints list needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS })
  const runDir = await writeNewRun(repo, {
    ids: ['code.crash'],
    inventory: { services: [{ name: 'app', path: '.', kind: 'server' }], excluded: [] }
  })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /this run's inventory\.json services\[0\] needs an entrypoints list of paths; run a full audit/)
})

test('a run without its own service inventory carries nothing, and says to write it', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: ['code.crash'], inventory: null })

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /this run has no service inventory; write inventory\.json as step 1 says, then run the re-audit again/)
  await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
  await assert.rejects(fs.access(path.join(runDir, 'verdicts', 'carried.json')), { code: 'ENOENT' })
})

test('a previous run without a service inventory needs a full audit', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: INVENTORY_VERDICTS, inventory: null })
  const runDir = await writeNewRun(repo, { ids: ['code.crash'] })
  await writeJson(path.join(runDir, 'inventory.json'), inventoryOf('apps/api'))

  const cli = runCli(previousDir, runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /the previous run has no service inventory; run a full audit/)
})

test('adding, removing or changing an elsewhere location requires a full audit before carrying verdicts', async () => {
  const location = { what: 'network policies', where: 'the production cluster' }
  const cases = [
    { before: undefined, after: [location] },
    { before: [location], after: undefined },
    { before: [location], after: [{ ...location, where: 'the staging cluster' }] },
    { before: [location], after: [{ ...location, what: 'on-call rotation' }] }
  ]
  for (const entry of cases) {
    const repo = await makeRepo()
    const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
    const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
    // Older runs can have no profile file. The new user-confirmed location must still
    // invalidate a fail by absence even though the source and scope answers are unchanged.
    if (entry.before !== undefined) await writeJson(path.join(previousDir, 'profile.json'), { elsewhere: entry.before })
    await writeJson(path.join(runDir, 'profile.json'), { elsewhere: entry.after })

    const cli = runCli(previousDir, runDir)
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /the elsewhere locations changed since the previous run; run a full audit/)
    await assert.rejects(fs.access(path.join(runDir, 'reaudit.json')), { code: 'ENOENT' })
    await assert.rejects(fs.access(path.join(runDir, 'verdicts', 'carried.json')), { code: 'ENOENT' })
  }
})

test('the same elsewhere locations carry verdicts regardless of their order', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  const locations = [
    { what: 'network policies', where: 'the production cluster' },
    { what: 'on-call rotation', where: 'the incident management service' }
  ]
  await writeJson(path.join(previousDir, 'profile.json'), { elsewhere: locations })
  await writeJson(path.join(runDir, 'profile.json'), { elsewhere: [...locations].reverse() })

  const result = reaudit(previousDir, runDir)
  assert.deepEqual(result.reaudit.rejudge, [])
  assert.deepEqual(result.reaudit.carry, LINKED_IDS)
})

test('malformed elsewhere locations require a full audit instead of silently carrying verdicts', async () => {
  const repo = await makeRepo()
  const previousDir = await writePreviousRun(repo, { verdicts: LINKED_VERDICTS })
  const runDir = await writeNewRun(repo, { ids: LINKED_IDS })
  for (const dir of [previousDir, runDir]) {
    for (const elsewhere of [null, {}, [null], [{ what: 'network policies' }], [{ what: '', where: 'cluster' }]]) {
      await writeJson(path.join(dir, 'profile.json'), { elsewhere })
      assert.throws(() => reaudit(previousDir, runDir), /elsewhere.*run a full audit/)
    }
    await writeJson(path.join(dir, 'profile.json'), {})
  }
})
