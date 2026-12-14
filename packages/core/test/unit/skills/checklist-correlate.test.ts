import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const scriptPath = path.resolve(here, '../../../../../skill-assets/checklist-correlate.cjs')
const rendererPath = path.resolve(here, '../../../../../skill-assets/render-checklist-report.cjs')
const checklistRunFixtures = path.resolve(here, '../../fixtures/checklist-run')
// Each lockfile fixture is named <format>.<lockfile name>, so GitHub's dependency graph doesn't
// read it as this repository's own lockfile. Tests copy it into a scratch repository under its
// real name.
const lockfileFixtures = path.resolve(here, '../../fixtures/lockfiles')

interface Row {
  advisory: string | null
  severity: string
  evidence: string
  package: string
  deployed_version: string
  lockfile_versions: string[]
  match: string
}

interface Correlation {
  tenant?: string
  app: string
  observed_at: string
  lockfile: string | null
  lockfile_error?: string
  untracked_lockfiles?: string[]
  partial?: string
  findings: Row[]
  skipped?: Record<string, unknown>[]
}

interface SavedCall {
  call: Record<string, any>
  observedAt: string
}

const {
  correlate,
  parseNpmLockfile,
  parsePnpmLockfile,
  parseYarnLockfile,
  readSavedCall
} = require(scriptPath) as {
  correlate: (saved: SavedCall, repo: string, tracked: string[]) => Correlation
  parseNpmLockfile: (text: string) => Map<string, Set<string>>
  parsePnpmLockfile: (text: string) => Map<string, Set<string>>
  parseYarnLockfile: (text: string) => Map<string, Set<string>>
  readSavedCall: (file: string) => SavedCall
}
const { renderChecklistReport } = require(rendererPath) as {
  renderChecklistReport: (runDir: string) => Promise<{ markdown: string }>
}

// The list_vulnerabilities call of a recorded live tier run (tenant dev, app demo-loadbalancer):
// 61 findings, each naming the installed copies it affects.
const recording = JSON.parse(readFileSync(path.resolve(here, '../../fixtures/nsolid-mcp/live-tier-recording.json'), 'utf8')) as {
  calls: { tool: string, input: Record<string, unknown>, response: Record<string, any>[] }[]
}
const recorded = recording.calls.find(call => call.tool === 'list_vulnerabilities')
assert.ok(recorded, 'the recording has no list_vulnerabilities call')
const OBSERVED_AT = '2026-11-03T16:47:00Z'

const tempRoots: string[] = []

after(async () => {
  for (const root of tempRoots) await fs.rm(root, { recursive: true, force: true })
})

// A scratch git checkout with a run folder, holding the named lockfile fixtures.
async function makeRepo (lockfiles: Record<string, string> = {}): Promise<{ root: string, runDir: string }> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checklist-correlate-')))
  tempRoots.push(root)
  await fs.mkdir(path.join(root, '.git'))
  const runDir = path.join(root, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
  await fs.mkdir(runDir, { recursive: true })
  for (const [name, fixture] of Object.entries(lockfiles)) {
    await fs.copyFile(path.join(lockfileFixtures, fixture), path.join(root, name))
  }
  return { root, runDir }
}

async function saveCall (runDir: string, call: Record<string, unknown>): Promise<string> {
  const file = path.join(runDir, 'vulnerabilities.json')
  await fs.writeFile(file, `${JSON.stringify(call, null, 2)}\n`)
  return file
}

function recordedCall (overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { input: recorded!.input, observed_at: OBSERVED_AT, response: recorded!.response, ...overrides }
}

const LOCKFILE_NAMES = ['npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']

function exists (file: string): boolean {
  try {
    statSync(file)
    return true
  } catch {
    return false
  }
}

// What `git ls-files` would print in repo if git tracked every lockfile from repo up to the
// git root: paths relative to repo.
function trackAll (repo: string): string[] {
  const tracked: string[] = []
  for (let dir = repo; ; dir = path.dirname(dir)) {
    for (const name of LOCKFILE_NAMES) {
      if (exists(path.join(dir, name))) tracked.push(path.relative(repo, path.join(dir, name)).split(path.sep).join('/'))
    }
    if (exists(path.join(dir, '.git')) || path.dirname(dir) === dir) return tracked
  }
}

async function correlateIn (root: string, runDir: string, call = recordedCall(), tracked = trackAll(root)): Promise<Correlation> {
  return correlate(readSavedCall(await saveCall(runDir, call)), root, tracked)
}

async function saveTracked (runDir: string, tracked: string[]): Promise<string> {
  const file = path.join(runDir, 'tracked-lockfiles.txt')
  await fs.writeFile(file, tracked.map(entry => `${entry}\n`).join(''))
  return file
}

function row (correlation: Correlation, advisory: string, name: string, version: string): Row | undefined {
  return correlation.findings.find(entry =>
    entry.advisory === advisory && entry.package === name && entry.deployed_version === version)
}

function matches (correlation: Correlation): string[] {
  return [...new Set(correlation.findings.map(entry => entry.match))].sort()
}

const FORMATS = [
  { label: 'package-lock.json version 3', name: 'package-lock.json', fixture: 'npm-v3.package-lock.json' },
  { label: 'package-lock.json version 2', name: 'package-lock.json', fixture: 'npm-v2.package-lock.json' },
  { label: 'pnpm-lock.yaml version 9', name: 'pnpm-lock.yaml', fixture: 'pnpm-v9.pnpm-lock.yaml' },
  { label: 'yarn.lock version 1', name: 'yarn.lock', fixture: 'yarn-v1.yarn.lock' },
  { label: 'yarn.lock from Berry', name: 'yarn.lock', fixture: 'yarn-berry.yarn.lock' }
]

for (const format of FORMATS) {
  test(`the recorded findings meet ${format.label}`, async () => {
    const { root, runDir } = await makeRepo({ [format.name]: format.fixture })
    const correlation = await correlateIn(root, runDir)

    assert.equal(correlation.tenant, 'dev')
    assert.equal(correlation.app, 'demo-loadbalancer')
    assert.equal(correlation.observed_at, OBSERVED_AT)
    assert.equal(correlation.lockfile, format.name)
    assert.equal(correlation.lockfile_error, undefined)
    assert.equal(correlation.partial, undefined)
    assert.equal(correlation.skipped, undefined)

    // The deployed version is the one the lockfile pins.
    assert.deepEqual(row(correlation, 'GHSA-jqcg-44mw-7w3h', 'proxy-addr', '2.0.7'), {
      advisory: 'GHSA-jqcg-44mw-7w3h',
      severity: 'critical',
      evidence: 'loaded',
      package: 'proxy-addr',
      deployed_version: '2.0.7',
      lockfile_versions: ['2.0.7'],
      match: 'same-version'
    })
    assert.equal(row(correlation, 'GHSA-83w8-p2f5-377r', '@fastify/static', '7.0.4')?.match, 'same-version')
    // One finding names two installed copies: each is checked on its own.
    assert.deepEqual(row(correlation, 'GHSA-23c5-xmqv-rm74', 'minimatch', '3.1.2')?.match, 'same-version')
    assert.deepEqual(row(correlation, 'GHSA-23c5-xmqv-rm74', 'minimatch', '9.0.5'), {
      advisory: 'GHSA-23c5-xmqv-rm74',
      severity: 'high',
      evidence: 'loaded',
      package: 'minimatch',
      deployed_version: '9.0.5',
      lockfile_versions: ['3.1.2', '9.0.6'],
      match: 'other-version'
    })
    // The deployed version isn't in the lockfile, which pins another.
    assert.deepEqual(row(correlation, 'GHSA-pxg6-pf52-xh8x', 'cookie', '0.6.0'), {
      advisory: 'GHSA-pxg6-pf52-xh8x',
      severity: 'low',
      evidence: 'installed',
      package: 'cookie',
      deployed_version: '0.6.0',
      lockfile_versions: ['0.7.2'],
      match: 'other-version'
    })
    // The deployed package isn't in the lockfile at all.
    assert.deepEqual(row(correlation, 'GHSA-96hv-2xvq-fx4p', 'ws', '8.18.0'), {
      advisory: 'GHSA-96hv-2xvq-fx4p',
      severity: 'high',
      evidence: 'loaded',
      package: 'ws',
      deployed_version: '8.18.0',
      lockfile_versions: [],
      match: 'not-in-lockfile'
    })
    // A package N|Solid saw installed but not loaded is kept, with its evidence.
    assert.equal(row(correlation, 'GHSA-g7r4-m6w7-qqqr', 'esbuild', '0.27.3')?.evidence, 'installed')
    // A Node.js core advisory is about the runtime, which no lockfile pins.
    assert.deepEqual(row(correlation, 'NODE-CORE-196', 'node', '24.19.0'), {
      advisory: 'NODE-CORE-196',
      severity: 'high',
      evidence: 'loaded',
      package: 'node',
      deployed_version: '24.19.0',
      lockfile_versions: [],
      match: 'runtime'
    })

    // Every recorded finding is deployed in the app, so each one is correlated.
    assert.equal(new Set(correlation.findings.map(entry => entry.advisory)).size, recorded!.response.length)
    assert.equal(correlation.findings.length, 86)
    assert.equal(correlation.findings.filter(entry => entry.match === 'runtime').length, 8)
    assert.deepEqual(matches(correlation), ['not-in-lockfile', 'other-version', 'runtime', 'same-version'])
  })
}

test('a repository without a lockfile marks every package no-lockfile', async () => {
  const { root, runDir } = await makeRepo()
  const correlation = await correlateIn(root, runDir)

  assert.equal(correlation.lockfile, null)
  assert.equal(correlation.lockfile_error, undefined)
  assert.deepEqual(row(correlation, 'GHSA-jqcg-44mw-7w3h', 'proxy-addr', '2.0.7'), {
    advisory: 'GHSA-jqcg-44mw-7w3h',
    severity: 'critical',
    evidence: 'loaded',
    package: 'proxy-addr',
    deployed_version: '2.0.7',
    lockfile_versions: [],
    match: 'no-lockfile'
  })
  assert.deepEqual(matches(correlation), ['no-lockfile', 'runtime'])
  assert.equal(correlation.findings.filter(entry => entry.match === 'no-lockfile').length, 78)
})

test('a finding the app does not run is skipped, not correlated', async () => {
  const { root, runDir } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const first = recorded!.response[0]
  const correlation = await correlateIn(root, runDir, recordedCall({
    response: [
      ...recorded!.response,
      { ...first, advisory: 'GHSA-resolved-0001', state: 'resolved' },
      { ...first, advisory: 'GHSA-other-app-0001', app: 'demo-uiserver' },
      { ...first, advisory: 'GHSA-no-package-0001', packages: [] }
    ]
  }))

  assert.deepEqual(correlation.skipped, [
    { advisory: 'GHSA-resolved-0001', reason: 'resolved' },
    { advisory: 'GHSA-other-app-0001', reason: 'other-app', app: 'demo-uiserver' },
    { advisory: 'GHSA-no-package-0001', reason: 'no-package' }
  ])
  const advisories = new Set(correlation.findings.map(entry => entry.advisory))
  assert.equal(advisories.size, recorded!.response.length)
  for (const skipped of ['GHSA-resolved-0001', 'GHSA-other-app-0001', 'GHSA-no-package-0001']) {
    assert.ok(!advisories.has(skipped), `${skipped} was correlated`)
  }
})

test('a listing that fills its limit, or carries a cut notice, is partial', async () => {
  const { root, runDir } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const count = recorded!.response.length

  const full = await correlateIn(root, runDir, recordedCall({ input: { ...recorded!.input, limit: count } }))
  assert.equal(full.partial, `filled its limit of ${count}`)
  assert.equal(full.findings.length, 86)

  const cut = await correlateIn(root, runDir, recordedCall({ partial: 'output cut at 20,000 bytes' }))
  assert.equal(cut.partial, 'output cut at 20,000 bytes')

  const both = await correlateIn(root, runDir, recordedCall({
    input: { ...recorded!.input, limit: count },
    partial: 'output cut at 20,000 bytes'
  }))
  assert.equal(both.partial, `output cut at 20,000 bytes; filled its limit of ${count}`)

  // Without an explicit limit, the server's default of 50 applies.
  const noLimit = await correlateIn(root, runDir, recordedCall({ input: { tenant: 'dev', app: 'demo-loadbalancer' } }))
  assert.equal(noLimit.partial, 'filled its limit of 50')

  const complete = await correlateIn(root, runDir, recordedCall({ partial: false }))
  assert.equal(complete.partial, undefined)
})

test('a package of a monorepo is checked against the lockfile at the git root', async () => {
  const { root } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const packageDir = path.join(root, 'packages', 'api')
  const runDir = path.join(packageDir, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
  await fs.mkdir(runDir, { recursive: true })
  const correlation = await correlateIn(packageDir, runDir)

  assert.equal(correlation.lockfile, '../../pnpm-lock.yaml')
  assert.equal(row(correlation, 'GHSA-jqcg-44mw-7w3h', 'proxy-addr', '2.0.7')?.match, 'same-version')
})

test("a lockfile above the git root is another repository's, and isn't read", async () => {
  const { root } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const inner = path.join(root, 'vendor', 'service')
  const runDir = path.join(inner, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
  await fs.mkdir(path.join(inner, '.git'), { recursive: true })
  await fs.mkdir(runDir, { recursive: true })
  // Even listed as tracked, it is past the git root.
  const correlation = await correlateIn(inner, runDir, recordedCall(), ['../../pnpm-lock.yaml'])

  assert.equal(correlation.lockfile, null)
  assert.deepEqual(matches(correlation), ['no-lockfile', 'runtime'])
})

test("a tracked lockfile that can't be parsed, or has conflict markers, fails and names the file", async () => {
  const { root, runDir } = await makeRepo()
  await fs.writeFile(path.join(root, 'package-lock.json'), '{ "lockfileVersion": 3, "packages": {\n')
  await assert.rejects(correlateIn(root, runDir),
    /^Error: could not parse the lockfile package-lock\.json: .+/)

  await fs.writeFile(path.join(root, 'package-lock.json'), '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> main\n')
  await assert.rejects(correlateIn(root, runDir),
    /^Error: could not parse the lockfile package-lock\.json: it has git conflict markers$/)
  await fs.rm(path.join(root, 'package-lock.json'))

  // Each side of a pnpm conflict reads as a lockfile on its own: proxy-addr is in one of them.
  const pnpm = await fs.readFile(path.join(lockfileFixtures, 'pnpm-v9.pnpm-lock.yaml'), 'utf8')
  const conflicted = pnpm.replace(/^ {2}proxy-addr@2\.0\.7:$/m, '<<<<<<< HEAD\n  proxy-addr@2.0.7:\n=======\n  proxy-addr@2.0.8:\n>>>>>>> main')
  assert.notEqual(conflicted, pnpm)
  assert.throws(() => parsePnpmLockfile(conflicted), /^Error: it has git conflict markers$/)
  const packageDir = path.join(root, 'packages', 'api')
  await fs.mkdir(packageDir, { recursive: true })
  await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), conflicted)
  await assert.rejects(correlateIn(packageDir, runDir),
    /^Error: could not parse the lockfile \.\.\/\.\.\/pnpm-lock\.yaml: it has git conflict markers$/)
  await fs.rm(path.join(root, 'pnpm-lock.yaml'))

  const yarn = await fs.readFile(path.join(lockfileFixtures, 'yarn-v1.yarn.lock'), 'utf8')
  assert.throws(() => parseYarnLockfile(`<<<<<<< HEAD\n${yarn}=======\n${yarn}>>>>>>> main\n`), /^Error: it has git conflict markers$/)
})

test("a tracked lockfile that lists no package, or that the script doesn't read, leaves every package no-lockfile", async () => {
  const { root, runDir } = await makeRepo()
  await fs.writeFile(path.join(root, 'package-lock.json'), '{ "lockfileVersion": 3, "packages": { "": { "name": "app" } } }\n')
  const empty = await correlateIn(root, runDir)
  assert.equal(empty.lockfile_error, 'lists no packages the correlation could read')
  assert.deepEqual(matches(empty), ['no-lockfile', 'runtime'])

  await fs.rm(path.join(root, 'package-lock.json'))
  await fs.writeFile(path.join(root, 'bun.lockb'), Buffer.from([0x23, 0x21, 0x2f, 0x75]))
  const bun = await correlateIn(root, runDir)
  assert.equal(bun.lockfile, 'bun.lockb')
  assert.equal(bun.lockfile_error, "isn't a lockfile format the correlation reads yet")
  assert.deepEqual(matches(bun), ['no-lockfile', 'runtime'])
})

test("package.json's packageManager picks between two lockfiles", async () => {
  const { root, runDir } = await makeRepo({
    'package-lock.json': 'npm-v3.package-lock.json',
    'yarn.lock': 'yarn-v1.yarn.lock'
  })
  assert.equal((await correlateIn(root, runDir)).lockfile, 'package-lock.json')

  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', packageManager: 'yarn@1.22.22' }))
  assert.equal((await correlateIn(root, runDir)).lockfile, 'yarn.lock')
})

test('an untracked lockfile is skipped, never chosen, over the fixed order and packageManager', async () => {
  const { root, runDir } = await makeRepo({
    'package-lock.json': 'npm-v3.package-lock.json',
    'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml'
  })
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'app', packageManager: 'npm@10.9.0' }))
  // With both tracked, the order and packageManager pick package-lock.json.
  assert.equal((await correlateIn(root, runDir)).lockfile, 'package-lock.json')

  const tracked = await correlateIn(root, runDir, recordedCall(), ['pnpm-lock.yaml'])
  assert.equal(tracked.lockfile, 'pnpm-lock.yaml')
  assert.deepEqual(tracked.untracked_lockfiles, ['package-lock.json'])
  assert.equal(row(tracked, 'GHSA-jqcg-44mw-7w3h', 'proxy-addr', '2.0.7')?.match, 'same-version')

  // None tracked: no lockfile is read, and the skipped ones are named.
  const none = await correlateIn(root, runDir, recordedCall(), [])
  assert.equal(none.lockfile, null)
  assert.deepEqual(none.untracked_lockfiles, ['package-lock.json', 'pnpm-lock.yaml'])
  assert.deepEqual(matches(none), ['no-lockfile', 'runtime'])
})

test('a call saved with only the fields the script reads correlates the same', async () => {
  const { root, runDir } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const fields = ['advisory', 'app', 'evidence', 'kind', 'packages', 'severity', 'state']
  const trimmed = recorded!.response.map(finding =>
    Object.fromEntries(Object.entries(finding).filter(([key]) => fields.includes(key))))
  assert.deepEqual(
    await correlateIn(root, runDir, recordedCall({ response: trimmed })),
    await correlateIn(root, runDir)
  )
})

test('observed_at defaults to when the call was saved', async () => {
  const { root, runDir } = await makeRepo()
  const file = await saveCall(runDir, { input: recorded!.input, response: [] })
  await fs.utimes(file, new Date('2026-11-03T16:45:30.250Z'), new Date('2026-11-03T16:45:30.250Z'))
  const correlation = correlate(readSavedCall(file), root, [])
  assert.equal(correlation.observed_at, '2026-11-03T16:45:30Z')
  assert.deepEqual(correlation.findings, [])
})

test('a call saved as UTF-16 or with a byte order mark still reads', async () => {
  const { root, runDir } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const file = path.join(runDir, 'vulnerabilities.json')
  const text = JSON.stringify(recordedCall())
  await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
  assert.equal(correlate(readSavedCall(file), root, ['pnpm-lock.yaml']).findings.length, 86)
  await fs.writeFile(file, `\uFEFF${text}`)
  assert.equal(correlate(readSavedCall(file), root, ['pnpm-lock.yaml']).findings.length, 86)
})

test('npm aliases, links and version 1 lockfiles name the installed package', () => {
  const v3 = parseNpmLockfile(JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'app', version: '1.0.0' },
      'node_modules/cookie-legacy': { name: 'cookie', version: '0.6.0' },
      'node_modules/shared': { resolved: 'packages/shared', link: true },
      // A workspace whose folder has another name, and whose entry doesn't repeat it.
      'node_modules/@acme/api': { resolved: 'services/server', link: true },
      'packages/shared': { name: 'shared', version: '2.0.0' },
      'packages/shared/node_modules/@scope/tool': { version: '1.2.3' },
      'services/server': { version: '3.1.0' }
    }
  }))
  assert.deepEqual([...v3].map(([name, versions]) => [name, [...versions]]), [
    ['cookie', ['0.6.0']],
    ['shared', ['2.0.0']],
    ['@acme/api', ['3.1.0']],
    ['@scope/tool', ['1.2.3']]
  ])

  const v1 = parseNpmLockfile(JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      fastify: { version: '4.28.1', dependencies: { cookie: { version: '0.7.2' } } },
      'cookie-legacy': { version: 'npm:cookie@0.6.0' }
    }
  }))
  assert.deepEqual([...v1].map(([name, versions]) => [name, [...versions]]), [
    ['fastify', ['4.28.1']],
    ['cookie', ['0.7.2', '0.6.0']]
  ])
})

test('pnpm-lock.yaml versions 5 and 6 drop peer suffixes, and fields win over the key', () => {
  const v5 = parsePnpmLockfile([
    'lockfileVersion: 5.4',
    '',
    'packages:',
    '',
    '  /@fastify/static/7.0.4:',
    '    resolution: {integrity: sha512-x}',
    '',
    '  /minimatch/9.0.6_supports-color@8.1.1:',
    '    dev: false',
    '',
    '  github.com/user/proxy-addr/0123abc:',
    '    resolution: {tarball: https://codeload.github.com/user/proxy-addr/tar.gz/0123abc}',
    '    name: proxy-addr',
    '    version: 2.0.7',
    ''
  ].join('\n'))
  assert.deepEqual([...v5].map(([name, versions]) => [name, [...versions]]), [
    ['@fastify/static', ['7.0.4']],
    ['minimatch', ['9.0.6']],
    ['proxy-addr', ['2.0.7']]
  ])

  const v6 = parsePnpmLockfile([
    "lockfileVersion: '6.0'",
    '',
    'packages:',
    '',
    '  /@fastify/static@7.0.4:',
    '    resolution: {integrity: sha512-x}',
    '',
    '  /minimatch@9.0.6(supports-color@8.1.1):',
    '    dev: false',
    '',
    "  '@local/tool@file:vendor/tool-1.0.0.tgz':",
    '    resolution: {tarball: file:vendor/tool-1.0.0.tgz}',
    '    version: 1.0.0',
    ''
  ].join('\n'))
  assert.deepEqual([...v6].map(([name, versions]) => [name, [...versions]]), [
    ['@fastify/static', ['7.0.4']],
    ['minimatch', ['9.0.6']],
    ['@local/tool', ['1.0.0']]
  ])
})

test('a yarn alias names the package it installs', () => {
  const v1 = parseYarnLockfile([
    '# yarn lockfile v1',
    '',
    '"cookie-legacy@npm:cookie@^0.6.0":',
    '  version "0.6.0"',
    ''
  ].join('\n'))
  assert.deepEqual([...v1].map(([name, versions]) => [name, [...versions]]), [['cookie', ['0.6.0']]])

  const berry = parseYarnLockfile([
    '__metadata:',
    '  version: 8',
    '',
    '"cookie-legacy@npm:cookie@^0.6.0":',
    '  version: 0.6.0',
    '  resolution: "cookie@npm:0.6.0"',
    ''
  ].join('\n'))
  assert.deepEqual([...berry].map(([name, versions]) => [name, [...versions]]), [['cookie', ['0.6.0']]])
})

function runCli (args: string[], permissions: string[] = []) {
  return spawnSync(process.execPath, [...permissions, scriptPath, ...args], { encoding: 'utf8' })
}

test("the CLI writes correlation.json under the skill's permission flags", async () => {
  const { root, runDir } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const file = await saveCall(runDir, recordedCall())
  const tracked = await saveTracked(runDir, ['pnpm-lock.yaml'])
  const out = path.join(runDir, 'correlation.json')
  const result = runCli(
    ['--vulnerabilities', file, '--repo', root, '--tracked', tracked, '--out', out],
    ['--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${root}`, `--allow-fs-write=${runDir}`]
  )

  assert.equal(result.stderr, '')
  assert.equal(result.status, 0)
  assert.equal(result.stdout, 'Correlation: 61 deployed findings, 86 installed packages against pnpm-lock.yaml: 16 same-version, 5 other-version, 57 not-in-lockfile, 8 runtime.\n')
  const written = JSON.parse(await fs.readFile(out, 'utf8'))
  assert.deepEqual(written, correlate(readSavedCall(file), root, ['pnpm-lock.yaml']))
  if (process.platform !== 'win32') assert.equal((await fs.stat(out)).mode & 0o777, 0o600)
})

test('under the permission flags, a package audit reads the root lockfile only with the root granted', async () => {
  const { root } = await makeRepo({ 'pnpm-lock.yaml': 'pnpm-v9.pnpm-lock.yaml' })
  const packageDir = path.join(root, 'packages', 'api')
  const runDir = path.join(packageDir, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
  await fs.mkdir(runDir, { recursive: true })
  const file = await saveCall(runDir, recordedCall())
  const args = ['--vulnerabilities', file, '--repo', packageDir, '--tracked', await saveTracked(runDir, ['../../pnpm-lock.yaml'])]

  const granted = runCli(args, ['--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${root}`])
  assert.equal(granted.status, 0, granted.stderr)
  assert.equal(JSON.parse(granted.stdout).lockfile, '../../pnpm-lock.yaml')

  // Granted only the package, the search stops at the grant instead of failing.
  const narrow = runCli(args, ['--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${packageDir}`])
  assert.equal(narrow.status, 0, narrow.stderr)
  assert.equal(JSON.parse(narrow.stdout).lockfile, null)
})

// The pre-commit hook runs this suite with GIT_DIR and GIT_INDEX_FILE pointing at the real
// repository. git here must see only the scratch repository, never that one.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))

function git (cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

// A git checkout reached through a link: what the skill sees when the user opens the repository
// by a symlinked or junctioned path, or with another drive letter case on Windows.
async function makeLinkedGitRepo (): Promise<{ root: string, link: string }> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checklist-correlate-link-')))
  tempRoots.push(base)
  const root = path.join(base, 'real')
  await fs.mkdir(root)
  git(root, ['init', '-q'])
  const link = path.join(base, 'link')
  await fs.symlink(root, link, 'junction')
  return { root, link }
}

// The tracked lockfiles, listed the way SKILL.md says: git ls-files run in <repo>, saved in the
// run folder.
async function saveTrackedByGit (repo: string, runDir: string): Promise<string> {
  const pathspecs = LOCKFILE_NAMES.map(name => `:(top,glob)**/${name}`)
  const listed = git(repo, ['-c', 'core.quotePath=false', 'ls-files', '--', ...pathspecs])
  return saveTracked(runDir, listed === '' ? [] : listed.split('\n'))
}

test('a stray untracked lockfile in the package loses to the tracked one at the root', async () => {
  const { root, link } = await makeLinkedGitRepo()
  await fs.copyFile(path.join(lockfileFixtures, 'pnpm-v9.pnpm-lock.yaml'), path.join(root, 'pnpm-lock.yaml'))
  git(root, ['add', 'pnpm-lock.yaml'])
  // An npm install run by mistake in a pnpm workspace package.
  const repo = path.join(link, 'packages', 'api')
  await fs.mkdir(repo, { recursive: true })
  await fs.copyFile(path.join(lockfileFixtures, 'npm-v3.package-lock.json'), path.join(repo, 'package-lock.json'))
  const runDir = path.join(repo, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
  await fs.mkdir(runDir, { recursive: true })
  const file = await saveCall(runDir, recordedCall())
  const permissions = [
    '--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${repo}/${git(repo, ['rev-parse', '--show-cdup'])}`
  ]

  const tracked = runCli(['--vulnerabilities', file, '--repo', repo, '--tracked', await saveTrackedByGit(repo, runDir)], permissions)
  assert.equal(tracked.status, 0, tracked.stderr)
  const correlation = JSON.parse(tracked.stdout) as Correlation
  assert.equal(correlation.lockfile, '../../pnpm-lock.yaml')
  assert.deepEqual(correlation.untracked_lockfiles, ['package-lock.json'])
  assert.equal(row(correlation, 'GHSA-jqcg-44mw-7w3h', 'proxy-addr', '2.0.7')?.match, 'same-version')

  // With nothing tracked, no lockfile is read, and the script says so.
  git(root, ['rm', '-q', '--cached', 'pnpm-lock.yaml'])
  const out = path.join(runDir, 'correlation.json')
  const none = runCli([
    '--vulnerabilities', file, '--repo', repo, '--tracked', await saveTrackedByGit(repo, runDir), '--out', out
  ], [...permissions, `--allow-fs-write=${runDir}`])
  assert.equal(none.status, 0, none.stderr)
  assert.equal(none.stdout, 'Correlation: 61 deployed findings, 86 installed packages with no tracked lockfile: 78 no-lockfile, 8 runtime. Skipped untracked package-lock.json, ../../pnpm-lock.yaml.\n')
  const written = JSON.parse(await fs.readFile(out, 'utf8')) as Correlation
  assert.equal(written.lockfile, null)
  assert.deepEqual(written.untracked_lockfiles, ['package-lock.json', '../../pnpm-lock.yaml'])
})

test('the CLI fails, naming the lockfile, when the tracked lockfile has conflict markers', async () => {
  const { root, runDir } = await makeRepo()
  await fs.writeFile(path.join(root, 'yarn.lock'), '<<<<<<< HEAD\n"a@^1":\n  version "1.0.0"\n=======\n"a@^1":\n  version "1.0.1"\n>>>>>>> main\n')
  const file = await saveCall(runDir, recordedCall())
  const result = runCli(['--vulnerabilities', file, '--repo', root, '--tracked', await saveTracked(runDir, ['yarn.lock'])])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'Error: could not parse the lockfile yarn.lock: it has git conflict markers\n')
  assert.equal(result.stdout, '')
})

test("the skill's read grant, <repo>/<show-cdup>, covers a repository reached through a link", async () => {
  const { root, link } = await makeLinkedGitRepo()
  await fs.copyFile(path.join(lockfileFixtures, 'pnpm-v9.pnpm-lock.yaml'), path.join(root, 'pnpm-lock.yaml'))
  git(root, ['add', 'pnpm-lock.yaml'])
  await fs.mkdir(path.join(root, 'packages', 'api'), { recursive: true })

  for (const [audited, lockfile] of [['.', 'pnpm-lock.yaml'], ['packages/api', '../../pnpm-lock.yaml']]) {
    // The skill's paths, written the way the agent has them: through the link.
    const repo = path.join(link, audited)
    const runDir = path.join(repo, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
    await fs.mkdir(runDir, { recursive: true })
    const file = await saveCall(runDir, recordedCall())
    const out = path.join(runDir, 'correlation.json')
    const args = ['--vulnerabilities', file, '--repo', repo, '--tracked', await saveTrackedByGit(repo, runDir), '--out', out]
    const cdup = git(repo, ['rev-parse', '--show-cdup'])
    const toplevel = git(repo, ['rev-parse', '--show-toplevel'])
    assert.equal(await fs.realpath(toplevel), root)

    const granted = runCli(args, [
      '--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${repo}/${cdup}`, `--allow-fs-write=${runDir}`
    ])
    assert.equal(granted.stderr, '')
    assert.equal(granted.status, 0)
    assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).lockfile, lockfile)

    // Granting the resolved root, as --show-toplevel prints it, denies the linked paths.
    await fs.rm(out)
    const resolved = runCli(args, [
      '--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${toplevel}`, `--allow-fs-write=${runDir}`
    ])
    assert.equal(resolved.status, 1)
    assert.match(resolved.stderr, /ERR_ACCESS_DENIED/)
  }
})

test('under the read grant, the lockfile search stops at the git root', async () => {
  const { link } = await makeLinkedGitRepo()
  // Beside the link, above the git root: another repository's lockfile.
  await fs.copyFile(path.join(lockfileFixtures, 'pnpm-v9.pnpm-lock.yaml'), path.join(path.dirname(link), 'pnpm-lock.yaml'))
  const repo = path.join(link, 'packages', 'api')
  const runDir = path.join(repo, '.nsolid', 'checklist', 'runs', '2026-11-03T16-40-00-000Z')
  await fs.mkdir(runDir, { recursive: true })
  const file = await saveCall(runDir, recordedCall())
  // Even listed as tracked, it is past the git root.
  const tracked = await saveTracked(runDir, ['../../../pnpm-lock.yaml'])
  const result = runCli(['--vulnerabilities', file, '--repo', repo, '--tracked', tracked], [
    '--permission', `--allow-fs-read=${scriptPath}`, `--allow-fs-read=${repo}/${git(repo, ['rev-parse', '--show-cdup'])}`
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).lockfile, null)
})

test('the CLI prints JSON on stdout without --out, and errors in the scripts\' format', async () => {
  const { root, runDir } = await makeRepo({ 'yarn.lock': 'yarn-berry.yarn.lock' })
  const file = await saveCall(runDir, recordedCall())
  const tracked = await saveTracked(runDir, ['yarn.lock'])
  const result = runCli(['--vulnerabilities', file, '--repo', root, '--tracked', tracked])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).lockfile, 'yarn.lock')

  const usageText = 'Error: usage: node checklist-correlate.cjs --vulnerabilities <file> --repo <dir> --tracked <file> [--out <file>]\n'
  const usage = runCli(['--repo', root, '--tracked', tracked])
  assert.equal(usage.status, 1)
  assert.equal(usage.stderr, usageText)
  assert.equal(usage.stdout, '')
  // Without the tracked list, the script can't tell a stray lockfile from the workspace's.
  assert.equal(runCli(['--vulnerabilities', file, '--repo', root]).stderr, usageText)
  const missingTracked = runCli(['--vulnerabilities', file, '--repo', root, '--tracked', path.join(runDir, 'missing.txt')])
  assert.equal(missingTracked.status, 1)
  assert.match(missingTracked.stderr, /^Error: could not read .*missing\.txt: ENOENT\n$/)

  const bare = await saveCall(runDir, recorded!.response as unknown as Record<string, unknown>)
  const notWrapped = runCli(['--vulnerabilities', bare, '--repo', root, '--tracked', tracked])
  assert.equal(notWrapped.status, 1)
  assert.match(notWrapped.stderr, /^Error: vulnerabilities\.json must be \{ "input": <the arguments sent>, "response": <the list returned> \}\n$/)

  const noApp = await saveCall(runDir, { input: { tenant: 'dev' }, response: [] })
  assert.match(runCli(['--vulnerabilities', noApp, '--repo', root, '--tracked', tracked]).stderr, /input\.app must name the app/)

  const failed = await saveCall(runDir, { input: recorded!.input, error: 'list_vulnerabilities timed out' })
  assert.match(runCli(['--vulnerabilities', failed, '--repo', root, '--tracked', tracked]).stderr, /response must be the list of findings list_vulnerabilities returned/)

  const saved = await saveCall(runDir, recordedCall())
  const missingRepo = runCli(['--vulnerabilities', saved, '--repo', path.join(root, 'missing'), '--tracked', tracked])
  assert.equal(missingRepo.status, 1)
  assert.match(missingRepo.stderr, /^Error: --repo is not a readable directory: /)
})

test("the renderer reports the script's correlation by match", async () => {
  const { root, runDir } = await makeRepo({ 'package-lock.json': 'npm-v3.package-lock.json' })
  await fs.cp(checklistRunFixtures, runDir, { recursive: true })
  const correlation = await correlateIn(root, runDir)
  await fs.writeFile(path.join(runDir, 'correlation.json'), `${JSON.stringify(correlation, null, 2)}\n`)

  const { markdown } = await renderChecklistReport(runDir)
  const section = markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  assert.match(section, /N\|Solid reported these for tenant `dev`, app `demo-loadbalancer`, observed `2026-11-03T16:47:00Z`, lockfile `package-lock\.json`\./)
  assert.deepEqual(section.match(/^### .+$/gm), ['### same-version', '### other-version', '### not-in-lockfile', '### runtime'])
  assert.match(section, /^\| GHSA-jqcg-44mw-7w3h \| critical \| loaded \| proxy-addr \| 2\.0\.7 \| 2\.0\.7 \|$/m)
  assert.match(section, /^\| GHSA-pxg6-pf52-xh8x \| low \| installed \| cookie \| 0\.6\.0 \| 0\.7\.2 \|$/m)
  assert.match(section, /^\| NODE-CORE-196 \| high \| loaded \| node \| 24\.19\.0 \| the Node\.js runtime \|$/m)
})

test('the renderer names the untracked lockfiles the script skipped', async () => {
  const { root, runDir } = await makeRepo({ 'package-lock.json': 'npm-v3.package-lock.json' })
  await fs.cp(checklistRunFixtures, runDir, { recursive: true })
  const sectionFor = async (tracked: string[]) => {
    const correlation = await correlateIn(root, runDir, recordedCall(), tracked)
    await fs.writeFile(path.join(runDir, 'correlation.json'), `${JSON.stringify(correlation, null, 2)}\n`)
    const { markdown } = await renderChecklistReport(runDir)
    return markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  }

  const none = await sectionFor([])
  assert.match(none, /^No lockfile that git tracks was found from the audited directory up to the git root, so no deployed package was checked against one\. Skipped `package-lock\.json`: git doesn't track it\.$/m)

  await fs.copyFile(path.join(lockfileFixtures, 'yarn-v1.yarn.lock'), path.join(root, 'yarn.lock'))
  const chosen = await sectionFor(['yarn.lock'])
  assert.match(chosen, /lockfile `yarn\.lock`\./)
  assert.match(chosen, /^Skipped `package-lock\.json`: git doesn't track it\.$/m)
})
