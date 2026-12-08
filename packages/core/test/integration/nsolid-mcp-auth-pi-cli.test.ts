/* eslint-disable no-template-curly-in-string */

// The Pi OAuth header warning through the real CLI (`nsolid-plugin install
// --harness pi`) and its console progress, with synthetic settings in a
// temporary HOME. The MCP bridge runtime is seeded as ready, and a preload
// makes any child process spawn throw, so neither npm nor anything else can
// run. Nothing leaves this machine. The CLI runs from the repository (so
// `--import tsx/esm` resolves); every path it writes is under the temporary
// HOME. Callers that pass silent progress, or the CLI's --quiet, get no
// warning (the logger prints it too, but only with --verbose).

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(import.meta.dirname, '..', '..', '..', '..')
const CLI = join(REPO, 'packages', 'core', 'src', 'cli.ts')
const MCP_REMOTE_VERSION = '0.1.38'

const NO_SPAWN = `
const cp = require('node:child_process')
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  cp[name] = () => { throw new Error('child processes are blocked in this test: ' + name) }
}
`

let tmpDir: string
let home: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-pi-cli-'))
  home = join(tmpDir, 'home')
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

function cliInstall (...extra: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' }
  for (const name of Object.keys(env)) if (name.startsWith('NSOLID_')) delete env[name]
  return spawnSync(process.execPath, [
    '--require', join(tmpDir, 'no-spawn.cjs'),
    '--import', 'tsx/esm',
    CLI, 'install', '--harness', 'pi', '--yes',
    '--bundle', join(tmpDir, 'bundle', 'bundle.json'),
    '--skills-source', join(tmpDir, 'bundle'),
    ...extra,
  ], { cwd: REPO, env, encoding: 'utf8', timeout: 60_000 })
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
