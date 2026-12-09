/* eslint-disable no-template-curly-in-string */

// The Pi OAuth header warning through the real CLI (`nsolid-plugin install
// --harness pi`) and its console progress, with synthetic settings in a
// temporary HOME. The MCP bridge runtime is seeded as ready, and a preload
// makes any child process spawn throw, so neither npm nor anything else can
// run. Nothing leaves this machine. Callers that pass silent progress, or the
// CLI's --quiet, get no warning (the logger prints it too, but only with
// --verbose).
//
// The guarded child runs the CLI compiled by the local TypeScript, not tsx:
// on a cold cache tsx starts esbuild as a child process, which the guard
// blocks. The build goes to a fresh directory inside packages/core (so the
// CLI's package root, two levels above dist-style src/cli.js, and module
// resolution stay those of the package), compiled once from the current
// sources for this file and removed afterwards; the shared dist is neither
// used nor touched. HOME, TMPDIR/TMP/TEMP and the cache directory of the
// child point to empty directories of the test.

import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'

const CORE = join(import.meta.dirname, '..', '..')
const BUILD_PREFIX = '.test-build-pi-cli-'
const BUILD_TIMEOUT_MS = 180_000
const CLI_TIMEOUT_MS = 60_000
const MCP_REMOTE_VERSION = '0.1.38'

const NO_SPAWN = `
const cp = require('node:child_process')
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  cp[name] = () => { throw new Error('child processes are blocked in this test: ' + name) }
}
`

let buildDir: string | undefined
let cli: string

/** Throws with what went wrong: exit status, signal, timeout or spawn error, and the output. */
function assertRan (result: SpawnSyncReturns<string>, what: string): void {
  if (result.error || result.status !== 0) {
    const cause = result.error ? `${result.error.message}${result.signal ? ` (${result.signal})` : ''}` : `exit ${result.status}${result.signal ? `, ${result.signal}` : ''}`
    throw new Error(`${what} failed: ${cause}\n${result.stdout ?? ''}${result.stderr ?? ''}`)
  }
}

/** Only ever removes a directory this file created: directly in packages/core, named with the prefix. */
function removeBuildDir (dir: string): void {
  const rel = relative(CORE, dir)
  if (rel.includes(sep) || rel.startsWith('..') || !basename(dir).startsWith(BUILD_PREFIX) || dirname(dir) !== CORE) {
    throw new Error(`refusing to remove ${dir}: not a build directory of this test`)
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

before(() => {
  buildDir = mkdtempSync(join(CORE, BUILD_PREFIX))
  // Sources only, no declarations or maps: rootDir is packages/core, so the CLI
  // lands at <buildDir>/src/cli.js, like dist/src/cli.js.
  writeFileSync(join(buildDir, 'tsconfig.json'), JSON.stringify({
    extends: '../tsconfig.json',
    compilerOptions: { rootDir: '..', outDir: '.', declaration: false, declarationMap: false, sourceMap: false, incremental: false },
    include: ['../src'],
  }))
  const tsc = createRequire(join(CORE, 'package.json')).resolve('typescript/lib/tsc.js')
  const buildTmp = join(buildDir, '.tmp')
  mkdirSync(buildTmp)
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: buildTmp, TMP: buildTmp, TEMP: buildTmp }
  delete env.NODE_OPTIONS
  assertRan(spawnSync(process.execPath, [tsc, '-p', join(buildDir, 'tsconfig.json')], { cwd: CORE, env, encoding: 'utf8', timeout: BUILD_TIMEOUT_MS }), 'compiling the core CLI')
  cli = join(buildDir, 'src', 'cli.js')
  assert.ok(existsSync(cli), `the build did not produce ${cli}`)
})

after(() => {
  if (buildDir === undefined) return
  const dir = buildDir
  buildDir = undefined
  try {
    removeBuildDir(dir)
  } catch (err) {
    // Fail visibly rather than leave a build in the worktree unnoticed.
    throw new Error(`could not remove the test build ${dir}: ${(err as Error).message}`)
  }
  assert.ok(!existsSync(dir), `the test build ${dir} is still there`)
})

let tmpDir: string
let home: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-pi-cli-'))
  home = join(tmpDir, 'home')
  mkdirSync(join(tmpDir, 'tmp'))
  mkdirSync(join(tmpDir, 'cache'))
  const mcpRemote = join(home, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', MCP_REMOTE_VERSION, 'node_modules', 'mcp-remote')
  mkdirSync(join(mcpRemote, 'dist'), { recursive: true })
  writeFileSync(join(mcpRemote, 'package.json'), JSON.stringify({ name: 'mcp-remote', version: MCP_REMOTE_VERSION, dependencies: {} }))
  writeFileSync(join(mcpRemote, 'dist', 'proxy.js'), '// synthetic\n')
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
  writeFileSync(join(tmpDir, 'no-spawn.cjs'), NO_SPAWN)

  const bundleDir = join(tmpDir, 'bundle')
  mkdirSync(join(bundleDir, 'skills', 'ns-test-skill'), { recursive: true })
  writeFileSync(join(bundleDir, 'skills', 'ns-test-skill', 'SKILL.md'), '# ns-test-skill')
  writeFileSync(join(bundleDir, 'bundle.json'), JSON.stringify({
    name: 'test-bundle',
    version: '1.0.0',
    skills: [{ name: 'ns-test-skill', path: 'skills/ns-test-skill', description: 'Test skill' }],
    mcpServers: [
      { name: 'nsolid', url: '${NSOLID_MCP_URL}', headers: { Authorization: 'Bearer ${NSOLID_API_TOKEN}' }, credentials: 'nsolid' },
      { name: 'other', url: 'https://other.example.test/mcp', headers: { 'X-Other': 'literal' } },
    ],
  }))
  writeFileSync(join(home, '.agents', '.nsolid-auth.json'), JSON.stringify({
    mcpUrl: 'https://nsolid.example.test/mcp',
    token: 'synthetic-token-for-skills',
    mcpAuth: 'oauth',
  }))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

const piConfig = () => join(home, '.pi', 'agent', 'mcp.json')
const adapterConfig = () => join(home, '.pi', 'agent', 'mcp-adapter.json')

/** The guarded child's environment: everything it may write or cache is the test's own. */
function isolatedEnv (): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('NSOLID_') || name.startsWith('NODE_') || name.startsWith('XDG_') || name.startsWith('npm_')) delete env[name]
  }
  const tmp = join(tmpDir, 'tmp')
  return { ...env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: join(tmpDir, 'cache'), NO_COLOR: '1' }
}

function guarded (args: string[], options: { preload?: boolean } = {}) {
  return spawnSync(process.execPath, [...(options.preload === false ? [] : ['--require', join(tmpDir, 'no-spawn.cjs')]), ...args], {
    cwd: tmpDir, env: isolatedEnv(), encoding: 'utf8', timeout: CLI_TIMEOUT_MS,
  })
}

function cliInstall (...extra: string[]) {
  const result = guarded([
    cli, 'install', '--harness', 'pi', '--yes',
    '--bundle', join(tmpDir, 'bundle', 'bundle.json'),
    '--skills-source', join(tmpDir, 'bundle'),
    ...extra,
  ])
  assert.ifError(result.error)
  return result
}

const warningLine = (stderr: string) => stderr.split('\n').find((line) => line.includes('sign in to nsolid with OAuth'))

describe('nsolid-plugin install --harness pi: the OAuth header warning', () => {
  it('warns, conditionally, when the OAuth entry keeps headers of the person\'s own', () => {
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', auth: false, headers: { 'X-Custom': 'synthetic-custom-value' } } } }))
    const result = cliInstall()
    assert.strictEqual(result.status, 0, result.stderr)
    const line = warningLine(result.stderr)
    assert.ok(line, result.stderr)
    assert.match(line, /Pi may not sign in to nsolid with OAuth/)
    assert.match(line, /keeps headers of your own \(X-Custom\)/)
    assert.match(line, /uses OAuth for nsolid only when it is set explicitly: "nsolid": \{ "auth": "oauth" \} under "mcpServers" in the mcp-adapter\.json beside it/)
    assert.match(line, /If that is not set, add it or remove the headers\. Then run \/mcp-auth nsolid in Pi\./)
    assert.doesNotMatch(result.stderr, /will not sign in/)
    assert.ok(!result.stderr.includes('synthetic-custom-value') && !result.stderr.includes('synthetic-token-for-skills'), 'no header value nor token is printed')

    const entry = JSON.parse(readFileSync(piConfig(), 'utf8')).mcpServers.nsolid
    assert.deepStrictEqual(entry, { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'synthetic-custom-value' } })
    assert.ok(!existsSync(adapterConfig()), 'setup never writes mcp-adapter.json')
  })

  it('leaves an existing mcp-adapter.json alone; the warning stays conditional since setup does not read it', () => {
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'v' } } } }))
    const override = JSON.stringify({ mcpServers: { nsolid: { auth: 'oauth' } } })
    writeFileSync(adapterConfig(), override)
    const result = cliInstall()
    assert.strictEqual(result.status, 0, result.stderr)
    assert.match(warningLine(result.stderr) ?? '', /only when it is set explicitly.*If that is not set/)
    assert.strictEqual(readFileSync(adapterConfig(), 'utf8'), override)
  })

  it('no warning when the OAuth entry has no headers', () => {
    const result = cliInstall()
    assert.strictEqual(result.status, 0, result.stderr)
    assert.strictEqual(warningLine(result.stderr), undefined, result.stderr)
    assert.deepStrictEqual(JSON.parse(readFileSync(piConfig(), 'utf8')).mcpServers.nsolid, { url: 'https://nsolid.example.test/mcp', headers: {} })
  })

  it('--quiet suppresses it with the rest of the progress output', () => {
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'v' } } } }))
    const result = cliInstall('--quiet')
    assert.strictEqual(result.status, 0, result.stderr)
    assert.strictEqual(warningLine(result.stderr), undefined, result.stderr)
  })
})

describe('the no-spawn guard of the CLI child', () => {
  // Each probe tries, in several ways, to start writer.cjs, which would
  // create the marker file.
  const probes = (writer: string) => ({
    'esm.mjs': `
import { spawnSync, spawn, execFileSync, fork } from 'node:child_process'
import * as namespace from 'node:child_process'
const writer = ${JSON.stringify(writer)}
const results = {}
for (const [name, start] of Object.entries({
  named: () => spawnSync(process.execPath, [writer]),
  namedAsync: () => spawn(process.execPath, [writer]),
  namedExecFile: () => execFileSync(process.execPath, [writer]),
  namedFork: () => fork(writer),
  namespace: () => namespace.spawnSync(process.execPath, [writer]),
  dynamic: async () => (await import('node:child_process')).spawnSync(process.execPath, [writer]),
})) {
  try { await start(); results[name] = 'ran' } catch (err) { results[name] = err.message }
}
process.stdout.write(JSON.stringify(results))
`,
    'cjs.cjs': `
const { spawnSync, execSync, fork } = require('node:child_process')
const writer = ${JSON.stringify(writer)}
const results = {}
for (const [name, start] of Object.entries({
  destructured: () => spawnSync(process.execPath, [writer]),
  execSync: () => execSync(JSON.stringify(process.execPath) + ' ' + JSON.stringify(writer)),
  fork: () => fork(writer).on('error', () => {}),
  module: () => require('node:child_process').spawnSync(process.execPath, [writer]),
})) {
  try { start(); results[name] = 'ran' } catch (err) { results[name] = err.message }
}
process.stdout.write(JSON.stringify(results))
`,
  })

  const writeProbes = (marker: string) => {
    const writer = join(tmpDir, 'writer.cjs')
    writeFileSync(writer, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')\n`)
    for (const [name, source] of Object.entries(probes(writer))) writeFileSync(join(tmpDir, name), source)
  }

  for (const probe of ['esm.mjs', 'cjs.cjs']) {
    it(`blocks every way of starting a process from ${probe === 'esm.mjs' ? 'ES modules' : 'CommonJS'}`, () => {
      const marker = join(tmpDir, 'marker')
      writeProbes(marker)
      const result = guarded([join(tmpDir, probe)])
      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
      const results = JSON.parse(result.stdout) as Record<string, string>
      assert.ok(Object.keys(results).length >= 4)
      for (const [name, outcome] of Object.entries(results)) {
        assert.match(outcome, /^child processes are blocked in this test: /, `${probe} ${name}`)
      }
      assert.ok(!existsSync(marker), 'no child ran')
    })
  }

  it('the probes do start processes without the guard (the check above means something)', () => {
    const marker = join(tmpDir, 'marker')
    writeProbes(marker)
    const result = guarded([join(tmpDir, 'cjs.cjs')], { preload: false })
    assert.ifError(result.error)
    assert.strictEqual((JSON.parse(result.stdout) as Record<string, string>).destructured, 'ran')
    assert.strictEqual(readFileSync(marker, 'utf8'), 'ran')
  })
})
