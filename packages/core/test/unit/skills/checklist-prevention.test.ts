import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

// The pre-commit hook runs this suite with GIT_DIR and GIT_INDEX_FILE pointing at the real
// repository. Left set, the script's `git rev-parse` would find it instead of the scratch ones.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) {
  delete process.env[name]
}

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../../../../..')
const scriptPath = path.join(repoRoot, 'skill-assets', 'checklist-prevention.cjs')
// The per-skill copy has the vendored module beside it, as an installed skill does.
const skillScript = path.join(repoRoot, 'skills', 'ns-memory-spike-analysis', 'checklist-prevention.cjs')
const modulePath = path.join(repoRoot, 'skills', 'ns-memory-spike-analysis', 'vendor', 'checklist.mjs')

const {
  auditMismatch,
  findRunsDir,
  joinVerdicts,
  latestCompleteRun,
  liveMismatch,
  lookupSymptom,
  renderSection
} = require(scriptPath) as {
  auditMismatch: (run: Record<string, any> | null, app: string) => string | null
  findRunsDir: (start: string) => string | null
  joinVerdicts: (lookup: Record<string, any>, run: Record<string, any> | null, skipped?: string | null, incident?: { app?: string, tenant?: string }) => Record<string, any>
  latestCompleteRun: (runsDir: string | null) => Record<string, any> | null
  liveMismatch: (run: Record<string, any> | null, tenant: string | null) => string | null
  lookupSymptom: (symptomId: string, modulePath?: string) => Record<string, any>
  renderSection: (joined: Record<string, any>, repo?: string) => string
}
const { discoverWorkspaceIdentity, isWorkspaceIdentityFile } = require(path.join(repoRoot, 'skill-assets', 'workspace-delta.cjs')) as {
  discoverWorkspaceIdentity: (root: string, files?: { list: () => string[], read: (file: string) => string | null }) => { name: string | null }
  isWorkspaceIdentityFile: (relativePath: string) => boolean
}

// The symptoms each incident skill names in its SKILL.md.
const SKILL_SYMPTOMS: Record<string, string[]> = {
  'ns-memory-spike-analysis': ['high-or-climbing-memory-usage', 'process-oom-killed-unexpectedly', 'javascript-heap-out-of-memory-crash'],
  'ns-cpu-spike-analysis': ['high-cpu-or-rising-event-loop-delay'],
  'ns-analyze-tracing': ['slow-response-times-under-load', 'high-p99-latency-with-low-average-cpu', 'requests-hanging-or-timing-out'],
  'ns-analyze-event': ['high-cpu-or-rising-event-loop-delay', 'process-oom-killed-unexpectedly', 'high-or-climbing-memory-usage', 'javascript-heap-out-of-memory-crash']
}

const tempRoots: string[] = []

after(async () => {
  for (const root of tempRoots) await fs.rm(root, { recursive: true, force: true })
})

async function tempDir (): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checklist-prevention-'))
  tempRoots.push(dir)
  return dir
}

async function gitRepo (): Promise<string> {
  const root = await tempDir()
  execFileSync('git', ['init', '-q'], { cwd: root })
  return fs.realpath(root)
}

// Commits everything under `dir` but saved audits, and returns the commit.
function commitAll (dir: string): string {
  execFileSync('git', ['add', '-A', '--', '.', ':(exclude).nsolid'], { cwd: dir })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'change'], { cwd: dir })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
}

// How a reason names a commit.
function at (commit: string): string {
  return `commit \`${commit.slice(0, 7)}\``
}

async function writeRun (repo: string, stamp: string, run: unknown): Promise<string> {
  const dir = path.join(repo, '.nsolid', 'checklist', 'runs', stamp)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'run.json'), typeof run === 'string' ? run : JSON.stringify(run))
  return dir
}

// A run's verdicts/<name>.json, as the audit's judges write it.
async function writeVerdicts (runDir: string, name: string, verdicts: unknown[]): Promise<void> {
  await fs.mkdir(path.join(runDir, 'verdicts'), { recursive: true })
  await fs.writeFile(path.join(runDir, 'verdicts', `${name}.json`), JSON.stringify({ group: name, verdicts }))
}

const LOOKUP = {
  checklistVersion: '0.1.0-dev.6',
  symptom: { id: 'high-or-climbing-memory-usage', title: 'High or steadily climbing memory usage (RSS)' },
  items: [
    { id: 'a.timers-closed', title: 'Timers are closed', priority: 'important' },
    { id: 'b.caching', title: 'Caching | for expensive operations', priority: 'critical' }
  ]
}

test('every symptom an incident skill names is in the guide, with its checklist items', () => {
  for (const [skill, symptoms] of Object.entries(SKILL_SYMPTOMS)) {
    const instructions = readFileSync(path.join(repoRoot, 'skills', skill, 'SKILL.md'), 'utf8')
    assert.match(instructions, /checklist-prevention\.cjs/, `${skill} runs the script`)
    for (const symptom of symptoms) {
      assert.ok(instructions.includes(`\`${symptom}\``), `${skill} names ${symptom}`)
      const lookup = lookupSymptom(symptom, modulePath)
      assert.equal(lookup.symptom.id, symptom)
      assert.ok(lookup.items.length > 0, `${symptom} has checklist items`)
      for (const item of lookup.items) {
        assert.equal(typeof item.id, 'string')
        assert.equal(typeof item.title, 'string')
        assert.match(item.priority, /^(critical|important|hardening)$/)
      }
    }
  }
})

test('an unknown symptom, or a missing module, is an error that says which', () => {
  assert.throws(() => lookupSymptom('no-such-symptom', modulePath), /the troubleshooting guide has no symptom "no-such-symptom"/)
  assert.throws(() => lookupSymptom('high-or-climbing-memory-usage', path.join(os.tmpdir(), 'missing', 'checklist.mjs')), /the checklist module is missing/)
})

test('the latest complete run is the newest one, skipping unfinished and unreadable runs', async () => {
  const repo = await gitRepo()
  await writeRun(repo, '2026-11-01T09-00-00-000Z', { status: 'complete', commit: 'old', items: [{ id: 'a.timers-closed', outcome: 'fail' }] })
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: 'abcdef1234', checklist_version: '0.1.0-dev.6', items: [{ id: 'a.timers-closed', outcome: 'pass' }] })
  await writeRun(repo, '2026-11-03T09-00-00-000Z', { status: 'in-progress', items: [] })
  await writeRun(repo, '2026-11-04T09-00-00-000Z', '{ not json')

  const run = latestCompleteRun(findRunsDir(repo))
  assert.ok(run)
  assert.equal(run.stamp, '2026-11-02T09-00-00-000Z')
  assert.equal(run.commit, 'abcdef1234')
  assert.equal(run.outcomes.get('a.timers-closed'), 'pass')
  assert.equal(latestCompleteRun(null), null)
  assert.equal(latestCompleteRun(path.join(repo, 'nowhere')), null)
})

test('the runs are found from a package inside the repository, but not above a directory outside git', async () => {
  const repo = await gitRepo()
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', items: [] })
  const pkg = path.join(repo, 'apps', 'api')
  await fs.mkdir(pkg, { recursive: true })
  assert.equal(findRunsDir(pkg), path.join(repo, '.nsolid', 'checklist', 'runs'))

  // Through a symlink to the package, the walk still stops at the git root.
  const link = path.join(await tempDir(), 'linked-api')
  await fs.symlink(pkg, link, 'junction')
  assert.equal(findRunsDir(link), path.join(repo, '.nsolid', 'checklist', 'runs'))

  // Outside a git repository, a .nsolid in a parent directory, such as a home directory, isn't read.
  const outside = await tempDir()
  await writeRun(outside, '2026-11-02T09-00-00-000Z', { status: 'complete', items: [] })
  const child = path.join(outside, 'project')
  await fs.mkdir(child)
  assert.equal(findRunsDir(child), null)
})

test('the section shows each verdict from the latest audit, or not judged', async () => {
  const repo = await gitRepo()
  const dir = await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: 'abcdef1234', checklist_version: '0.1.0-dev.6', items: [{ id: 'b.caching', outcome: 'fail' }] })
  const joined = joinVerdicts(LOOKUP, latestCompleteRun(findRunsDir(repo)))
  assert.deepEqual(joined.items.map((item: Record<string, any>) => item.verdict), [null, 'fail'])
  assert.equal(joined.audit.dir, dir)

  const markdown = renderSection(joined, repo)
  assert.match(markdown, /^## What would have prevented this\n/)
  assert.match(markdown, /\| Item \| Priority \| Latest audit \|/)
  assert.match(markdown, /\| Timers are closed \(`a\.timers-closed`\) \| important \| not judged \|/)
  // A pipe in a title stays inside its cell.
  assert.match(markdown, /\| Caching \\\| for expensive operations \(`b\.caching`\) \| critical \| `fail` \|/)
  assert.match(markdown, /Verdicts from the latest audit, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z` on commit `abcdef1`\./)
  assert.doesNotMatch(markdown, /That audit used checklist/)
  assert.match(markdown, /`ns-audit-checklist`/)
})

test('a live result decides the verdict over the source check, as the audit scores it', async () => {
  const repo = await gitRepo()
  // run.json keeps the source check's outcomes; the live results are only in verdicts/.
  const dir = await writeRun(repo, '2026-11-02T09-00-00-000Z', {
    status: 'complete',
    tenant: 'acme-prod',
    app: 'checkout',
    items: [{ id: 'a.timers-closed', outcome: 'pass' }, { id: 'b.caching', outcome: 'fail' }]
  })
  await writeVerdicts(dir, 'code', [
    { id: 'a.timers-closed', outcome: 'pass', live: { status: 'no-signal' } },
    { id: 'b.caching', outcome: 'fail', live: { status: 'confirmed' } }
  ])

  const joined = joinVerdicts(LOOKUP, latestCompleteRun(findRunsDir(repo)), null, { app: 'checkout', tenant: 'acme-prod' })
  assert.deepEqual(joined.items.map((item: Record<string, any>) => [item.verdict, item.source, item.live]), [
    ['fail', 'pass', 'no-signal'],
    ['pass', 'fail', 'confirmed']
  ])
  const markdown = renderSection(joined, repo)
  assert.match(markdown, /\(`a\.timers-closed`\) \| important \| `fail` \(no live signal; the source check said `pass`\) \|/)
  assert.match(markdown, /\(`b\.caching`\) \| critical \| `pass` \(confirmed live; the source check said `fail`\) \|/)
  assert.match(markdown, /Verdicts from the latest audit of app `checkout` on N\|Solid tenant `acme-prod`, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z`\./)
  assert.doesNotMatch(markdown, /Each verdict is the source check's/)
})

test('another tenant\'s live results don\'t count: the source checks show, which hold for any tenant', async () => {
  const repo = await gitRepo()
  // A staging audit of checkout whose live tier found a staging alert rule, and no signal for another item.
  const dir = await writeRun(repo, '2026-11-02T09-00-00-000Z', {
    status: 'complete',
    tenant: 'acme-staging',
    app: 'checkout',
    items: [{ id: 'a.timers-closed', outcome: 'pass' }, { id: 'b.caching', outcome: 'fail' }]
  })
  await writeVerdicts(dir, 'code', [
    { id: 'a.timers-closed', outcome: 'pass', live: { status: 'no-signal' } },
    { id: 'b.caching', outcome: 'fail', live: { status: 'confirmed' } }
  ])
  const run = latestCompleteRun(findRunsDir(repo))
  assert.ok(run)
  assert.equal(run.tenant, 'acme-staging')

  // A production incident for checkout.
  const joined = joinVerdicts(LOOKUP, run, auditMismatch(run, 'checkout'), { app: 'checkout', tenant: 'acme-prod' })
  assert.deepEqual(joined.items.map((item: Record<string, any>) => [item.verdict, item.source, item.live]), [
    ['pass', 'pass', null],
    ['fail', 'fail', null]
  ])
  assert.equal(joined.audit.tenant, 'acme-staging')
  assert.equal(joined.audit.liveSkipped, 'its live results are from tenant `acme-staging`, not `acme-prod`')
  const markdown = renderSection(joined, repo)
  assert.doesNotMatch(markdown, /confirmed live|no live signal/)
  assert.match(markdown, /\(`a\.timers-closed`\) \| important \| `pass` \|/)
  assert.match(markdown, /\(`b\.caching`\) \| critical \| `fail` \|/)
  assert.match(markdown, /Verdicts from the latest audit of app `checkout` on N\|Solid tenant `acme-staging`, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z`\./)
  assert.match(markdown, /Each verdict is the source check's, which judges the code and so holds for any tenant: its live results are from tenant `acme-staging`, not `acme-prod`\./)

  // The same audit for a staging incident keeps its live results.
  const staging = joinVerdicts(LOOKUP, run, null, { app: 'checkout', tenant: 'acme-staging' })
  assert.deepEqual(staging.items.map((item: Record<string, any>) => item.verdict), ['fail', 'pass'])
  assert.equal(staging.audit.liveSkipped, null)
})

test('live results count only for the exact tenant the audit recorded', () => {
  const run = { tenant: 'acme-prod' }
  assert.equal(liveMismatch(null, 'acme-prod'), null)
  assert.equal(liveMismatch(run, 'acme-prod'), null)
  assert.equal(liveMismatch(run, 'ACME-PROD'), 'its live results are from tenant `acme-prod`, not `ACME-PROD`')
  assert.equal(liveMismatch(run, null), 'its live results are from tenant `acme-prod`, and no tenant was named for this incident')
  // An audit that recorded no tenant ran no live tier, so it has no live results to count.
  assert.equal(liveMismatch({ tenant: null }, 'acme-prod'), 'the audit recorded no N|Solid tenant')
})

test('a live result that agrees is noted, and one that decides nothing leaves the source outcome', async () => {
  const repo = await gitRepo()
  const dir = await writeRun(repo, '2026-11-02T09-00-00-000Z', {
    status: 'complete',
    tenant: 'acme-prod',
    items: [{ id: 'a.timers-closed', outcome: 'pass' }, { id: 'b.caching', outcome: 'fail' }]
  })
  await writeVerdicts(dir, 'code', [
    { id: 'a.timers-closed', outcome: 'pass', live: { status: 'confirmed' } },
    { id: 'b.caching', outcome: 'fail', live: { status: 'not-connected' } }
  ])
  // The module keeps an id's first verdict, so a later one doesn't change it.
  await writeVerdicts(dir, 'zz-later', [{ id: 'b.caching', outcome: 'fail', live: { status: 'confirmed' } }])
  await fs.writeFile(path.join(dir, 'verdicts', 'broken.json'), '{ not json')

  const joined = joinVerdicts(LOOKUP, latestCompleteRun(findRunsDir(repo)), null, { tenant: 'acme-prod' })
  assert.deepEqual(joined.items.map((item: Record<string, any>) => [item.verdict, item.source, item.live]), [
    ['pass', 'pass', 'confirmed'],
    ['fail', 'fail', null]
  ])
  const markdown = renderSection(joined, repo)
  assert.match(markdown, /\(`a\.timers-closed`\) \| important \| `pass` \(confirmed live\) \|/)
  assert.match(markdown, /\(`b\.caching`\) \| critical \| `fail` \|/)
})

test('an audit on another checklist version says a renamed item shows as not judged', async () => {
  const repo = await gitRepo()
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', checklist_version: '0.1.0-dev.5', items: [] })
  const markdown = renderSection(joinVerdicts(LOOKUP, latestCompleteRun(findRunsDir(repo))), repo)
  assert.match(markdown, /That audit used checklist 0\.1\.0-dev\.5, and this guide is 0\.1\.0-dev\.6: an item renamed since shows as not judged\./)
})

test('without a saved audit, the section lists the items and points to ns-audit-checklist', () => {
  const joined = joinVerdicts(LOOKUP, null)
  assert.equal(joined.audit, null)
  const markdown = renderSection(joined)
  assert.match(markdown, /\| Item \| Priority \|\n\|---\|---\|\n/)
  assert.doesNotMatch(markdown, /Latest audit/)
  assert.match(markdown, /This repository has no saved audit\. The `ns-audit-checklist` skill checks these items/)
})

test('an audit counts as the app\'s by the app it recorded, else by the app its repository named at its commit', async () => {
  const repo = await gitRepo()
  // An audit of the repository as it is committed now, with no app recorded.
  const audit = async () => {
    await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: commitAll(repo), dirty_paths: [], items: [] })
    return latestCompleteRun(findRunsDir(repo))
  }

  let run = await audit()
  // Without an app to tie it to, no audit is shown, whatever the repository says.
  assert.equal(auditMismatch(run, ''), 'no app was named to tie it to the incident')
  assert.equal(auditMismatch(null, 'payments-api'), null)
  assert.equal(auditMismatch(run, 'payments-api'), `nothing in its repository at ${at(run!.commit)} names \`payments-api\``)

  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'unrelated-workspace-app' }))
  run = await audit()
  assert.equal(auditMismatch(run, 'payments-api'), `its repository at ${at(run!.commit)} was \`unrelated-workspace-app\`, not \`payments-api\``)
  assert.equal(auditMismatch(run, 'unrelated-workspace-app'), null)
  // NSOLID_APP in a compose file names the app over package.json's name, which then isn't the app.
  await fs.writeFile(path.join(repo, 'docker-compose.yml'), 'services:\n  api:\n    environment:\n      NSOLID_APP: payments-api\n')
  run = await audit()
  assert.equal(auditMismatch(run, 'payments-api'), null)
  assert.equal(auditMismatch(run, 'unrelated-workspace-app'), `its repository at ${at(run!.commit)} was \`payments-api\`, not \`unrelated-workspace-app\``)

  // An app recorded from N|Solid decides over the repository.
  await writeRun(repo, '2026-11-03T09-00-00-000Z', { status: 'complete', app: 'billing-worker', items: [] })
  run = latestCompleteRun(findRunsDir(repo))
  assert.equal(auditMismatch(run, 'payments-api'), 'it audited `billing-worker`, not `payments-api`')
  assert.equal(auditMismatch(run, 'billing-worker'), null)
  // It needs no commit: one that isn't in the checkout changes nothing.
  await writeRun(repo, '2026-11-04T09-00-00-000Z', { status: 'complete', app: 'billing-worker', commit: 'f'.repeat(40), items: [] })
  run = latestCompleteRun(findRunsDir(repo))
  assert.equal(auditMismatch(run, 'billing-worker'), null)
  assert.equal(auditMismatch(run, 'payments-api'), 'it audited `billing-worker`, not `payments-api`')
})

test('an audit that recorded no app gets the app its commit named, not the one the checkout names now', async () => {
  const repo = await gitRepo()
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'payments-api' }))
  const audited = commitAll(repo)
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, dirty_paths: [], items: [{ id: 'b.caching', outcome: 'fail' }] })

  // The app is renamed after the audit, and the rename is committed.
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'payments-gateway' }))
  commitAll(repo)
  // And the checkout then has another app's files, uncommitted.
  await fs.mkdir(path.join(repo, '.vscode'), { recursive: true })
  await fs.writeFile(path.join(repo, '.vscode', 'settings.json'), JSON.stringify({ 'nsolid.mappedApp': 'billing-worker' }))

  const run = latestCompleteRun(findRunsDir(repo))
  assert.equal(auditMismatch(run, 'payments-api'), null)
  assert.equal(auditMismatch(run, 'payments-gateway'), `its repository at ${at(audited)} was \`payments-api\`, not \`payments-gateway\``)
  assert.equal(auditMismatch(run, 'billing-worker'), `its repository at ${at(audited)} was \`payments-api\`, not \`billing-worker\``)

  const joined = joinVerdicts(LOOKUP, run, auditMismatch(run, 'payments-api'), { app: 'payments-api' })
  assert.equal(joined.audit.app, 'payments-api')
  assert.deepEqual(joined.items.map((item: Record<string, any>) => item.verdict), [null, 'fail'])
  assert.match(renderSection(joined, repo), /Verdicts from the latest audit of app `payments-api`, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z` on commit `[0-9a-f]{7}`\./)
})

test('an audit in a package inside a repository gets the app its package named at its commit', async () => {
  const repo = await gitRepo()
  const pkg = path.join(repo, 'packages', 'api')
  await fs.mkdir(pkg, { recursive: true })
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'monorepo' }))
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'orders-api' }))
  // A directory named like a config file is not one.
  await fs.mkdir(path.join(pkg, 'Dockerfile.d'))
  await fs.writeFile(path.join(pkg, 'Dockerfile.d', 'base'), 'ENV NSOLID_APP=not-the-app\n')
  const audited = commitAll(repo)
  await writeRun(pkg, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, dirty_paths: [], items: [] })
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'orders-service' }))
  commitAll(repo)

  const run = latestCompleteRun(findRunsDir(pkg))
  assert.equal(auditMismatch(run, 'orders-api'), null)
  assert.equal(auditMismatch(run, 'monorepo'), `its repository at ${at(audited)} was \`orders-api\`, not \`monorepo\``)
})

test('an audit that recorded no app shows no verdicts when the files that name its app had uncommitted changes', async () => {
  const repo = await gitRepo()
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'payments-api' }))
  const audited = commitAll(repo)
  const audit = async (run: Record<string, unknown>) => {
    await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, items: [{ id: 'b.caching', outcome: 'fail' }], ...run })
    return latestCompleteRun(findRunsDir(repo))
  }
  const withheld = (files: string) => `it recorded no app, and ${files} had uncommitted changes, so its ${at(audited)} may not name the app it saw`

  // The commit names payments-api, but the audit saw whatever the dirty files said.
  for (const file of ['package.json', '.vscode/settings.json', '.env', '.env.production', 'docker-compose.yml', 'compose.yaml', 'Dockerfile', 'Dockerfile.prod']) {
    assert.equal(auditMismatch(await audit({ dirty_paths: ['src/index.js', file] }), 'payments-api'), withheld(`\`${file}\``), file)
  }
  assert.equal(auditMismatch(await audit({ dirty_paths: ['package.json', '.env'] }), 'payments-api'), withheld('`package.json`, `.env`'))

  // Other files don't name the app: the commit's app holds.
  assert.equal(auditMismatch(await audit({ dirty_paths: ['src/index.js', 'config/.env', 'packages/web/package.json', 'docker/Dockerfile'] }), 'payments-api'), null)
  assert.equal(auditMismatch(await audit({ dirty_paths: [], dirty: false }), 'payments-api'), null)
  assert.equal(auditMismatch(await audit({ dirty: false }), 'payments-api'), null)

  // Without the dirty paths, the commit can't be trusted to hold the app the audit saw.
  const unknown = `it recorded no app, and not which files had uncommitted changes, so its ${at(audited)} may not name the app it saw`
  assert.equal(auditMismatch(await audit({ dirty: true }), 'payments-api'), unknown)
  assert.equal(auditMismatch(await audit({}), 'payments-api'), unknown)
  assert.equal(auditMismatch(await audit({ dirty_paths: [42] }), 'payments-api'), unknown)

  // An app recorded from N|Solid decides, whatever was dirty.
  assert.equal(auditMismatch(await audit({ app: 'payments-api', dirty_paths: ['package.json'] }), 'payments-api'), null)

  const run = await audit({ dirty_paths: ['.vscode/settings.json'] })
  const joined = joinVerdicts(LOOKUP, run, auditMismatch(run, 'payments-api'), { app: 'payments-api' })
  assert.equal(joined.audit, null)
  assert.deepEqual(joined.items.map((item: Record<string, any>) => item.verdict), [null, null])
  const markdown = renderSection(joined, repo)
  assert.doesNotMatch(markdown, /Latest audit|`fail`/)
  assert.match(markdown, /No verdicts from the latest audit, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z`: it recorded no app, and `\.vscode\/settings\.json` had uncommitted changes, so its commit `[0-9a-f]{7}` may not name the app it saw\./)
})

test('a package\'s audit reads the package\'s own app files and dirty paths, as the identity check does from inside it', async () => {
  const repo = await gitRepo()
  const pkg = path.join(repo, 'packages', 'api')
  await fs.mkdir(path.join(repo, '.vscode'), { recursive: true })
  await fs.mkdir(pkg, { recursive: true })
  // The repository maps its root to one app, and the package names its own.
  await fs.writeFile(path.join(repo, '.vscode', 'settings.json'), JSON.stringify({ 'nsolid.mappedApp': 'monorepo-app' }))
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'monorepo' }))
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@acme/api', nsolid: { app: 'orders-api' } }))
  const audited = commitAll(repo)

  // The same name workspace-delta.cjs gives the package from inside it.
  assert.equal(discoverWorkspaceIdentity(pkg).name, 'orders-api')
  assert.equal(discoverWorkspaceIdentity(repo).name, 'monorepo-app')

  // The audit records dirty paths relative to the directory that holds .nsolid.
  await writeRun(pkg, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, dirty_paths: ['src/server.js'], items: [] })
  let run = latestCompleteRun(findRunsDir(pkg))
  assert.equal(auditMismatch(run, 'orders-api'), null)
  assert.equal(auditMismatch(run, '@acme/api'), `its repository at ${at(audited)} was \`orders-api\`, not \`@acme/api\``)
  assert.equal(auditMismatch(run, 'monorepo-app'), `its repository at ${at(audited)} was \`orders-api\`, not \`monorepo-app\``)

  // The package's package.json had uncommitted changes: its commit may not hold the app it saw.
  await writeRun(pkg, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, dirty_paths: ['package.json'], items: [] })
  run = latestCompleteRun(findRunsDir(pkg))
  assert.equal(auditMismatch(run, 'orders-api'), `it recorded no app, and \`package.json\` had uncommitted changes, so its ${at(audited)} may not name the app it saw`)

  // At the root, the package's files don't name the root's app.
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, dirty_paths: ['packages/api/package.json', 'packages/api/.env'], items: [] })
  run = latestCompleteRun(findRunsDir(repo))
  assert.equal(auditMismatch(run, 'monorepo-app'), null)
})

test('the files a dirty path withholds an audit for are the ones the identity check reads', () => {
  const read: string[] = []
  const names = ['package.json', '.env', '.env.local', 'docker-compose.yml', 'docker-compose.prod.yaml', 'compose.yml', 'Dockerfile', 'Dockerfile.dev', 'README.md', 'index.js', 'environment.ts', 'composer.json']
  discoverWorkspaceIdentity('/nowhere', { list: () => names, read: (file: string) => { read.push(file); return null } })
  for (const file of read) assert.ok(isWorkspaceIdentityFile(file), `${file} is read, so it names the app`)
  for (const name of names) assert.equal(isWorkspaceIdentityFile(name), read.includes(name), name)
  assert.ok(read.includes('.vscode/settings.json'))
  // Only the top level's env, compose and Docker files are read.
  for (const file of ['config/.env', 'docker/Dockerfile', 'packages/api/package.json', '.vscode/extensions.json']) {
    assert.equal(isWorkspaceIdentityFile(file), false, file)
  }
})

test('an audit that recorded no app, and whose commit isn\'t in the checkout, shows no verdicts and says why', async () => {
  const repo = await gitRepo()
  // The checkout names the incident's app, but the audit's commit isn't here to say which app it judged.
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'payments-api' }))
  commitAll(repo)
  const missing = 'deadbeef'.repeat(5)
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: missing, dirty_paths: [], items: [{ id: 'b.caching', outcome: 'fail' }] })
  const run = latestCompleteRun(findRunsDir(repo))
  const reason = 'it recorded no app, and its commit `deadbee` isn\'t in this checkout to read its app from'
  assert.equal(auditMismatch(run, 'payments-api'), reason)

  const joined = joinVerdicts(LOOKUP, run, auditMismatch(run, 'payments-api'), { app: 'payments-api' })
  assert.equal(joined.audit, null)
  assert.deepEqual(joined.items.map((item: Record<string, any>) => item.verdict), [null, null])
  assert.equal(joined.auditSkipped.reason, reason)
  const markdown = renderSection(joined, repo)
  assert.doesNotMatch(markdown, /Latest audit|`fail`/)
  assert.match(markdown, /No verdicts from the latest audit, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z`: it recorded no app, and its commit `deadbee` isn't in this checkout to read its app from\./)

  // An audit that recorded no commit, or one that isn't a commit id, can't name its app either.
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', items: [] })
  assert.equal(auditMismatch(latestCompleteRun(findRunsDir(repo)), 'payments-api'), 'it recorded no app, and no commit to read its app from')
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: '--output=x', dirty_paths: [], items: [] })
  assert.equal(auditMismatch(latestCompleteRun(findRunsDir(repo)), 'payments-api'), 'it recorded no app, and its commit `--outpu` isn\'t in this checkout to read its app from')
})

test('a name the repository\'s app overrides doesn\'t tie an audit to the incident', async () => {
  const repo = await gitRepo()
  const audit = async () => {
    await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: commitAll(repo), dirty_paths: [], items: [] })
    return latestCompleteRun(findRunsDir(repo))
  }

  // package.json's nsolid.app over its name.
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'service-a', nsolid: { app: 'service-b' } }))
  let run = await audit()
  assert.equal(auditMismatch(run, 'service-a'), `its repository at ${at(run!.commit)} was \`service-b\`, not \`service-a\``)
  assert.equal(auditMismatch(run, 'service-b'), null)

  // VS Code's nsolid.mappedApp over package.json.
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'service-a' }))
  await fs.mkdir(path.join(repo, '.vscode'), { recursive: true })
  await fs.writeFile(path.join(repo, '.vscode', 'settings.json'), JSON.stringify({ 'nsolid.mappedApp': 'service-b' }))
  run = await audit()
  assert.equal(auditMismatch(run, 'service-a'), `its repository at ${at(run!.commit)} was \`service-b\`, not \`service-a\``)
  assert.equal(auditMismatch(run, 'service-b'), null)
})

test('app names compare exactly: names that differ only in punctuation, case or accents are two apps', async () => {
  const repo = await gitRepo()
  const audit = async () => {
    await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: commitAll(repo), dirty_paths: [], items: [] })
    return latestCompleteRun(findRunsDir(repo))
  }

  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'api-prod' }))
  let run = await audit()
  assert.equal(auditMismatch(run, 'api.prod'), `its repository at ${at(run!.commit)} was \`api-prod\`, not \`api.prod\``)
  assert.equal(auditMismatch(run, 'API-PROD'), `its repository at ${at(run!.commit)} was \`api-prod\`, not \`API-PROD\``)
  assert.equal(auditMismatch(run, 'api-prod'), null)

  await fs.mkdir(path.join(repo, '.vscode'), { recursive: true })
  await fs.writeFile(path.join(repo, '.vscode', 'settings.json'), JSON.stringify({ 'nsolid.mappedApp': 'pagos-añejo' }))
  run = await audit()
  assert.equal(auditMismatch(run, 'pagos-añejo'), null)
  assert.equal(auditMismatch(run, 'pagos-anejo'), `its repository at ${at(run!.commit)} was \`pagos-añejo\`, not \`pagos-anejo\``)
  assert.equal(auditMismatch(run, '決済'), `its repository at ${at(run!.commit)} was \`pagos-añejo\`, not \`決済\``)

  await writeRun(repo, '2026-11-03T09-00-00-000Z', { status: 'complete', app: 'api.prod', items: [] })
  assert.equal(auditMismatch(latestCompleteRun(findRunsDir(repo)), 'api-prod'), 'it audited `api.prod`, not `api-prod`')
  await writeRun(repo, '2026-11-04T09-00-00-000Z', { status: 'complete', app: '決済', items: [] })
  assert.equal(auditMismatch(latestCompleteRun(findRunsDir(repo)), '決済'), null)
  assert.equal(auditMismatch(latestCompleteRun(findRunsDir(repo)), '支払'), 'it audited `決済`, not `支払`')
})

test('another app\'s audit shows no verdicts, and says whose it is', async () => {
  const repo = await gitRepo()
  await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', app: 'billing-worker', items: [{ id: 'b.caching', outcome: 'fail' }] })
  const run = latestCompleteRun(findRunsDir(repo))
  const joined = joinVerdicts(LOOKUP, run, auditMismatch(run, 'payments-api'))
  assert.equal(joined.audit, null)
  assert.deepEqual(joined.items.map((item: Record<string, any>) => item.verdict), [null, null])
  assert.equal(joined.auditSkipped.run, '2026-11-02T09-00-00-000Z')

  const markdown = renderSection(joined, repo)
  assert.doesNotMatch(markdown, /Latest audit|`fail`/)
  assert.match(markdown, /No verdicts from the latest audit, `\.nsolid\/checklist\/runs\/2026-11-02T09-00-00-000Z`: it audited `billing-worker`, not `payments-api`\. The `ns-audit-checklist` skill checks these items in the app's own repository\./)
})

test('the skill copy runs end to end, and fails with the reason for an unknown symptom', async () => {
  const repo = await gitRepo()
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'payments-api' }))
  const audited = commitAll(repo)
  const lookup = lookupSymptom('high-cpu-or-rising-event-loop-delay', modulePath)
  const failed = lookup.items[0].id
  const runDir = await writeRun(repo, '2026-11-02T09-00-00-000Z', { status: 'complete', commit: audited, dirty_paths: [], tenant: 'acme-staging', items: [{ id: failed, outcome: 'fail' }] })
  await writeVerdicts(runDir, 'code', [{ id: failed, outcome: 'fail', live: { status: 'confirmed' } }])

  const ok = spawnSync(process.execPath, [skillScript, 'high-cpu-or-rising-event-loop-delay', '--app', 'payments-api', '--json'], { cwd: repo, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  const output = JSON.parse(ok.stdout)
  assert.equal(output.symptom.id, 'high-cpu-or-rising-event-loop-delay')
  assert.equal(output.audit.run, '2026-11-02T09-00-00-000Z')
  assert.equal(output.items.find((item: Record<string, any>) => item.id === failed).verdict, 'fail')
  assert.equal(output.audit.liveSkipped, 'its live results are from tenant `acme-staging`, and no tenant was named for this incident')

  // The audit's tenant: its live result decides.
  const sameTenant = spawnSync(process.execPath, [skillScript, 'high-cpu-or-rising-event-loop-delay', '--app', 'payments-api', '--tenant', 'acme-staging', '--json'], { cwd: repo, encoding: 'utf8' })
  assert.equal(sameTenant.status, 0, sameTenant.stderr)
  assert.equal(JSON.parse(sameTenant.stdout).items.find((item: Record<string, any>) => item.id === failed).verdict, 'pass')

  // Another tenant: the source check decides.
  const markdown = spawnSync(process.execPath, [skillScript, 'high-cpu-or-rising-event-loop-delay', '--app', 'payments-api', '--tenant', 'acme-prod', '--repo', repo], { encoding: 'utf8' })
  assert.equal(markdown.status, 0, markdown.stderr)
  assert.match(markdown.stdout, /^## What would have prevented this/)
  assert.match(markdown.stdout, /NodeSource's production-readiness checklist names for/)
  assert.match(markdown.stdout, /Latest audit/)
  assert.match(markdown.stdout, new RegExp(`\\(\`${failed.replace(/\./g, '\\.')}\`\\) \\| \\w+ \\| \`fail\` \\|`))
  assert.match(markdown.stdout, /Verdicts from the latest audit of app `payments-api` on N\|Solid tenant `acme-staging`/)
  assert.match(markdown.stdout, /its live results are from tenant `acme-staging`, not `acme-prod`\./)

  // The workspace is another app's: its audit's verdicts stay out of this incident.
  const other = spawnSync(process.execPath, [skillScript, 'high-cpu-or-rising-event-loop-delay', '--app', 'checkout-web', '--json'], { cwd: repo, encoding: 'utf8' })
  assert.equal(other.status, 0, other.stderr)
  const unrelated = JSON.parse(other.stdout)
  assert.equal(unrelated.audit, null)
  assert.equal(unrelated.auditSkipped.reason, `its repository at ${at(audited)} was \`payments-api\`, not \`checkout-web\``)
  assert.ok(unrelated.items.every((item: Record<string, any>) => item.verdict === null))

  const unknown = spawnSync(process.execPath, [skillScript, 'no-such-symptom'], { cwd: repo, encoding: 'utf8' })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /checklist-prevention: the troubleshooting guide has no symptom "no-such-symptom"/)
  assert.equal(unknown.stdout, '')
})
