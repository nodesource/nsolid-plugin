/* eslint-disable no-template-curly-in-string */

// What pi-mcp-adapter itself makes of the ~/.pi/agent/mcp.json this plugin
// writes. Runs only when NSOLID_TEST_PI_ADAPTER_DIR names a local copy of the
// package (its root, holding dist/config.js); nothing is downloaded. The
// adapter runs in a child process with a temporary HOME and Pi agent dir, in
// Pi 0.99+ mode (where it translates Pi's own mcp.json), and reports which
// servers it loads, their headers, and whether it would use OAuth for them.

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { BundleDescriptor } from '../../src/types.js'
import type { ProgressReporter } from '../../src/utils/progress.js'

const ADAPTER_DIR = process.env.NSOLID_TEST_PI_ADAPTER_DIR ? resolve(process.env.NSOLID_TEST_PI_ADAPTER_DIR) : undefined
const skip = !ADAPTER_DIR || !existsSync(join(ADAPTER_DIR, 'dist', 'config.js'))
  ? 'set NSOLID_TEST_PI_ADAPTER_DIR to a local pi-mcp-adapter package to run'
  : false

const PROBE = `
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const dir = process.argv[2]
const config = await import(pathToFileURL(join(dir, 'dist', 'config.js')).href)
const utils = await import(pathToFileURL(join(dir, 'dist', 'utils.js')).href)
config.setPiMcpConfigEnabled(true)
console.warn = () => {}
const loaded = config.loadMcpConfig(undefined, process.cwd())
const servers = {}
for (const [name, definition] of Object.entries(loaded.mcpServers)) {
  servers[name] = { headers: definition.headers ?? {}, auth: definition.auth, oauth: utils.supportsOAuth(definition) }
}
process.stdout.write(JSON.stringify(servers))
`

const SILENT: ProgressReporter = { header: () => {}, step: () => {}, done: () => {}, warn: () => {} }
const NSOLID_ENV = ['NSOLID_MCP_URL', 'NSOLID_API_TOKEN', 'NSOLID_MCP_AUTH'] as const

let tmpDir: string
let home: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-pi-adapter-'))
  home = join(tmpDir, 'home')
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
  mkdirSync(join(home, 'work'), { recursive: true })
  mkdirSync(join(tmpDir, 'probe'))
  writeFileSync(join(tmpDir, 'probe', 'probe.mjs'), PROBE)
  for (const name of ['HOME', 'USERPROFILE', 'NSOLID_PLUGIN_PROGRESS', ...NSOLID_ENV]) saved[name] = process.env[name]
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.NSOLID_PLUGIN_PROGRESS
  for (const name of NSOLID_ENV) delete process.env[name]
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

type Loaded = Record<string, { headers: Record<string, string>, auth?: unknown, oauth: boolean }>

function adapterView (): Loaded {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, '.pi', 'agent') }
  for (const name of Object.keys(env)) if (name.startsWith('NSOLID_')) delete env[name]
  const result = spawnSync(process.execPath, [join(tmpDir, 'probe', 'probe.mjs'), ADAPTER_DIR!], { cwd: join(home, 'work'), env, encoding: 'utf8', timeout: 30000 })
  assert.strictEqual(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as Loaded
}

const piConfig = () => join(home, '.pi', 'agent', 'mcp.json')

async function install (settings: Record<string, unknown>, progress: ProgressReporter = SILENT) {
  mkdirSync(join(home, '.agents'), { recursive: true })
  writeFileSync(join(home, '.agents', '.nsolid-auth.json'), JSON.stringify(settings))
  const bundleDir = join(tmpDir, 'bundle')
  mkdirSync(join(bundleDir, 'skills', 'ns-test-skill'), { recursive: true })
  writeFileSync(join(bundleDir, 'skills', 'ns-test-skill', 'SKILL.md'), '# ns-test-skill')
  const bundle: BundleDescriptor = {
    name: 'test-bundle',
    version: '1.0.0',
    skills: [{ name: 'ns-test-skill', path: 'skills/ns-test-skill', description: 'Test skill' }],
    mcpServers: [
      { name: 'nsolid', url: '${NSOLID_MCP_URL}', headers: { Authorization: 'Bearer ${NSOLID_API_TOKEN}' }, credentials: 'nsolid' },
      { name: 'ncm', url: 'https://ncm.example.test/mcp', headers: { 'X-Nsolid-Service-Token': 'synthetic-service-token' } },
    ],
  }
  writeFileSync(join(bundleDir, 'bundle.json'), JSON.stringify(bundle))
  const { install } = await import('../../src/index.js')
  const result = await install({ harness: 'pi', bundlePath: join(bundleDir, 'bundle.json'), skillsSource: bundleDir, packageOwnedSkills: true, progress })
  assert.strictEqual(result.success, true, result.errors.join('\n'))
}

describe('pi-mcp-adapter reading the Pi MCP config this plugin writes', { skip }, () => {
  it('OAuth with an API token for the skills: nsolid loads without Authorization and with OAuth; token servers keep their header', async () => {
    await install({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const loaded = adapterView()
    assert.deepStrictEqual(loaded.nsolid, { headers: {}, oauth: true })
    assert.deepStrictEqual(loaded.ncm, { headers: { 'X-Nsolid-Service-Token': 'synthetic-service-token' }, oauth: false })
    assert.ok(!readFileSync(piConfig(), 'utf8').includes('synthetic-token'))
  })

  it('token mode and legacy settings: every server loads with its header, no OAuth', async () => {
    await install({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'token' })
    let loaded = adapterView()
    assert.deepStrictEqual(loaded.nsolid, { headers: { Authorization: 'Bearer synthetic-token' }, oauth: false })
    assert.strictEqual(loaded.ncm?.oauth, false)

    await install({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token' })
    loaded = adapterView()
    assert.deepStrictEqual(loaded.nsolid, { headers: { Authorization: 'Bearer synthetic-token' }, oauth: false })
  })

  it('a config from earlier versions ("auth": false) is skipped by the adapter, and loads after a reinstall', async () => {
    writeFileSync(piConfig(), JSON.stringify({
      mcpServers: {
        nsolid: { url: 'https://nsolid.example.test/mcp', auth: false, headers: { Authorization: 'Bearer old-token' } },
        ncm: { url: 'https://ncm.example.test/mcp', auth: false, headers: { 'X-Nsolid-Service-Token': 'old' } },
      },
    }))
    assert.deepStrictEqual(adapterView(), {}, 'the adapter skips both: the regression this fixes')
    await install({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token' })
    const loaded = adapterView()
    assert.deepStrictEqual(Object.keys(loaded).sort(), ['ncm', 'nsolid'])
    assert.deepStrictEqual(loaded.ncm, { headers: { 'X-Nsolid-Service-Token': 'synthetic-service-token' }, oauth: false })
  })

  it('OAuth with a custom header kept: the adapter does not use OAuth, the install says so, and the advised override works', async () => {
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me' } } } }))
    const warnings: string[] = []
    await install({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' }, { ...SILENT, warn: (label, detail) => { warnings.push(`${label}: ${detail ?? ''}`) } })
    assert.deepStrictEqual(adapterView().nsolid, { headers: { 'X-Custom': 'keep-me' }, oauth: false })
    assert.strictEqual(warnings.length, 1, warnings.join('\n'))

    // What the warning advises, done by hand (the plugin never writes this file).
    assert.ok(!existsSync(join(home, '.pi', 'agent', 'mcp-adapter.json')))
    writeFileSync(join(home, '.pi', 'agent', 'mcp-adapter.json'), JSON.stringify({ mcpServers: { nsolid: { auth: 'oauth' } } }))
    assert.deepStrictEqual(adapterView().nsolid, { headers: { 'X-Custom': 'keep-me' }, auth: 'oauth', oauth: true })
  })
})
