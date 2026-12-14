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

/**
 * A child's environment: the parent's, without any variable whose name starts
 * with NSOLID_, NODE_, XDG_ or npm_ in any letter case (Windows treats names
 * case-insensitively, so Node_Options is NODE_OPTIONS there), and with the
 * overrides set. A parent variable spelled like an override in another case is
 * dropped too, so Windows never sees two spellings of one name.
 */
const SCRUBBED_PREFIXES = ['nsolid_', 'node_', 'xdg_', 'npm_']
function childEnv (overrides: Record<string, string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const overridden = new Set(Object.keys(overrides).map((name) => name.toLowerCase()))
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) {
    const lower = name.toLowerCase()
    if (SCRUBBED_PREFIXES.some((prefix) => lower.startsWith(prefix)) || overridden.has(lower)) continue
    env[name] = value
  }
  return { ...env, ...overrides }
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
  const env = childEnv({ TMPDIR: buildTmp, TMP: buildTmp, TEMP: buildTmp })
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
function isolatedEnv (base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const tmp = join(tmpDir, 'tmp')
  return childEnv({ HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: join(tmpDir, 'cache'), NO_COLOR: '1' }, base)
}

function guarded (args: string[], options: { preload?: boolean, base?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [...(options.preload === false ? [] : ['--require', join(tmpDir, 'no-spawn.cjs')]), ...args], {
    cwd: tmpDir, env: isolatedEnv(options.base), encoding: 'utf8', timeout: CLI_TIMEOUT_MS,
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
    const sources = probes(writer)
    for (const [name, source] of Object.entries(sources)) writeFileSync(join(tmpDir, name), source)
    return sources
  }

  // The ES module probe runs from its source (`--input-type=module -e`, the
  // source as its own argument), not from its file: Node resolves an ES module
  // entry as a URL, and rejects a path holding a backslash (encoded in that
  // URL) before the probe runs. The CommonJS probe runs from its file.
  const launch = (probe: 'esm.mjs' | 'cjs.cjs', sources: ReturnType<typeof probes>) =>
    probe === 'esm.mjs' ? ['--input-type=module', '-e', sources[probe]] : [join(tmpDir, probe)]

  for (const probe of ['esm.mjs', 'cjs.cjs'] as const) {
    it(`blocks every way of starting a process from ${probe === 'esm.mjs' ? 'ES modules' : 'CommonJS'}`, () => {
      const marker = join(tmpDir, 'marker')
      const result = guarded(launch(probe, writeProbes(marker)))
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

  // The control's source is fixed: the marker path travels only as argv, to
  // the control and from it to `node -e` (read there as process.argv[1]), so
  // no path is ever interpolated into source or passed through a shell.
  const CONTROL = `const marker = process.argv[2]
require('node:child_process').execFileSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker])
`
  // Windows forbids backslashes in names (it is the separator there).
  const awkwardName = process.platform === 'win32' ? "it's here" : "it's a \\ here"

  for (const [label, where] of [['a plain', () => tmpDir], ['an apostrophe-and-backslash', () => join(tmpDir, awkwardName)]] as const) {
    it(`without the guard, one harmless child does run, under ${label} path (the checks above mean something)`, () => {
      const dir = where()
      if (dir !== tmpDir) {
        assert.ok(dir.includes("'"), 'the path holds an apostrophe')
        if (process.platform !== 'win32') assert.ok(basename(dir).includes('\\'), 'the name holds a backslash')
      }
      mkdirSync(dir, { recursive: true })
      const control = join(dir, 'control.cjs')
      const marker = join(dir, 'marker')
      writeFileSync(control, CONTROL)
      const result = guarded([control, marker], { preload: false })
      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, 'the control ran')
      assert.strictEqual(readFileSync(marker, 'utf8'), 'ran', 'the child wrote the marker at the exact path')
    })
  }
})

describe('the environment of the test\'s children', () => {
  // Synthetic names and values; assertions and messages use names only.
  const scrubbed = ['NSOLID_MCP_AUTH', 'nsolid_api_token', 'NSolid_Mcp_Url', 'NODE_OPTIONS', 'Node_Options', 'node_path', 'XDG_CONFIG_HOME', 'Xdg_Cache_Home', 'npm_config_registry', 'NPM_CONFIG_CACHE', 'Npm_Execpath']
  const kept = ['KEEP_SYNTHETIC', 'MY_NODE_OPTIONS', 'NODEX_SYNTHETIC', 'NPMRC_SYNTHETIC']
  const synthetic = (): NodeJS.ProcessEnv => Object.fromEntries([...scrubbed, ...kept, 'Tmp', 'home'].map((name) => [name, 'synthetic-value']))

  it('drops NSOLID_, NODE_, XDG_ and npm_ variables in any letter case, and other spellings of overridden names', () => {
    const names = Object.keys(childEnv({ TMP: 'synthetic-tmp', HOME: 'synthetic-home' }, synthetic()))
    for (const name of scrubbed) assert.ok(!names.includes(name), `${name} is removed`)
    for (const name of kept) assert.ok(names.includes(name), `${name} is kept`)
    assert.ok(!names.includes('Tmp') && !names.includes('home'), 'one spelling per overridden name')
    assert.deepStrictEqual(names.filter((name) => ['tmp', 'home'].includes(name.toLowerCase())).sort(), ['HOME', 'TMP'])
  })

  it('the guarded child receives none of them: only the cache directory the test sets', () => {
    writeFileSync(join(tmpDir, 'names.cjs'), 'process.stdout.write(JSON.stringify(Object.keys(process.env).filter((name) => /^(nsolid|node|xdg|npm)_/i.test(name)).sort()))\n')
    const result = guarded([join(tmpDir, 'names.cjs')], { base: { ...process.env, ...synthetic() } })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, 'the child ran')
    assert.deepStrictEqual(JSON.parse(result.stdout), ['XDG_CACHE_HOME'])
  })
})
