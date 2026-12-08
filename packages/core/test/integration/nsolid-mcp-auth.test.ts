/* eslint-disable no-template-curly-in-string */

// Direct installs of the N|Solid MCP server under each MCP auth mode
// (NSOLID_MCP_AUTH / "mcpAuth"). Everything lives in a temporary HOME with
// synthetic settings: no real profile, credential or network is touched.

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { BundleDescriptor, HarnessType } from '../../src/types.js'
import type { ProgressReporter } from '../../src/utils/progress.js'

const SILENT_PROGRESS: ProgressReporter = { header: () => {}, step: () => {}, done: () => {}, warn: () => {} }

const NSOLID_ENV = ['NSOLID_MCP_URL', 'NSOLID_API_TOKEN', 'NSOLID_MCP_AUTH'] as const

let tmpDir: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-mcp-auth-'))
  for (const name of ['HOME', 'USERPROFILE', 'NSOLID_PLUGIN_PROGRESS', ...NSOLID_ENV]) saved[name] = process.env[name]
  process.env.HOME = tmpDir
  process.env.USERPROFILE = tmpDir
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

function writeBundle (): string {
  const bundle: BundleDescriptor = {
    name: 'test-bundle',
    version: '1.0.0',
    skills: [{ name: 'ns-test-skill', path: 'skills/ns-test-skill', description: 'Test skill' }],
    mcpServers: [
      { name: 'nsolid', url: '${NSOLID_MCP_URL}', headers: { Authorization: 'Bearer ${NSOLID_API_TOKEN}' }, credentials: 'nsolid' },
      { name: 'other', url: 'https://other.example.test/mcp', headers: { 'X-Other': 'literal' } },
    ],
  }
  const dir = join(tmpDir, 'bundle')
  mkdirSync(join(dir, 'skills', 'ns-test-skill'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'ns-test-skill', 'SKILL.md'), '# ns-test-skill')
  writeFileSync(join(dir, 'bundle.json'), JSON.stringify(bundle))
  return join(dir, 'bundle.json')
}

function writeSettings (settings: Record<string, unknown>): void {
  mkdirSync(join(tmpDir, '.agents'), { recursive: true })
  writeFileSync(join(tmpDir, '.agents', '.nsolid-auth.json'), JSON.stringify(settings))
}

async function runInstall (harness: HarnessType) {
  const { install } = await import('../../src/index.js')
  const bundlePath = writeBundle()
  return await install({ harness, bundlePath, skillsSource: join(tmpDir, 'bundle'), packageOwnedSkills: true, progress: SILENT_PROGRESS })
}

const claudeConfig = () => join(tmpDir, '.claude.json')
const piConfig = () => join(tmpDir, '.pi', 'agent', 'mcp.json')
type Entry = { url?: string; headers?: Record<string, string>; auth?: unknown; [key: string]: unknown }
const servers = (path: string) => (JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, Entry> }).mcpServers

describe('direct install of the N|Solid MCP server: MCP auth mode', () => {
  it('keeps the legacy behavior by default: the token when there is one', async () => {
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token' })
    const result = await runInstall('claude')
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.deepStrictEqual(servers(claudeConfig()).nsolid.headers, { Authorization: 'Bearer synthetic-token' })
  })

  it('"mcpAuth": "oauth" sends no token although the file has one for the skills', async () => {
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', apiUrl: 'https://nsolid.example.test/api', token: 'synthetic-token', mcpAuth: 'oauth' })
    const result = await runInstall('claude')
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    const nsolid = servers(claudeConfig()).nsolid
    assert.strictEqual(nsolid.url, 'https://nsolid.example.test/mcp')
    assert.deepStrictEqual(nsolid.headers, {})
    assert.ok(!readFileSync(claudeConfig(), 'utf8').includes('synthetic-token'), 'the token must not reach the MCP config')
    // The skills' settings are left as they were.
    const file = JSON.parse(readFileSync(join(tmpDir, '.agents', '.nsolid-auth.json'), 'utf8'))
    assert.strictEqual(file.token, 'synthetic-token')
    assert.strictEqual(file.apiUrl, 'https://nsolid.example.test/api')
  })

  it('NSOLID_MCP_AUTH wins over "mcpAuth", both ways', async () => {
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'token' })
    process.env.NSOLID_MCP_AUTH = 'OAuth'
    assert.strictEqual((await runInstall('claude')).success, true)
    assert.deepStrictEqual(servers(claudeConfig()).nsolid.headers, {})

    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    process.env.NSOLID_MCP_AUTH = 'token'
    assert.strictEqual((await runInstall('claude')).success, true)
    assert.deepStrictEqual(servers(claudeConfig()).nsolid.headers, { Authorization: 'Bearer synthetic-token' })
  })

  it('switching to OAuth removes a stale Authorization (any spelling) and keeps custom headers', async () => {
    writeFileSync(claudeConfig(), JSON.stringify({
      theme: 'dark',
      mcpServers: {
        nsolid: {
          type: 'http',
          url: 'https://old.example.test/mcp',
          headers: { Authorization: 'Bearer stale-token', authorization: 'Bearer stale-lower', 'X-Custom': 'keep-me' },
          timeout: 1234,
        },
        unrelated: { type: 'http', url: 'https://unrelated.example.test', headers: { Authorization: 'Bearer theirs' } },
      },
    }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const result = await runInstall('claude')
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    const config = JSON.parse(readFileSync(claudeConfig(), 'utf8'))
    assert.strictEqual(config.theme, 'dark')
    const nsolid = config.mcpServers.nsolid as Entry
    assert.deepStrictEqual(nsolid.headers, { 'X-Custom': 'keep-me' })
    assert.strictEqual(nsolid.url, 'https://nsolid.example.test/mcp')
    assert.strictEqual(nsolid.timeout, 1234)
    // Another server's Authorization is not ours to remove.
    assert.deepStrictEqual(config.mcpServers.unrelated.headers, { Authorization: 'Bearer theirs' })
  })

  it('legacy mode without a token also removes a stale Authorization', async () => {
    writeFileSync(claudeConfig(), JSON.stringify({
      mcpServers: { nsolid: { type: 'http', url: 'https://nsolid.example.test/mcp', headers: { Authorization: 'Bearer stale-token', 'X-Custom': 'keep-me' } } },
    }))
    process.env.NSOLID_MCP_URL = 'https://nsolid.example.test/mcp'
    assert.strictEqual((await runInstall('claude')).success, true)
    assert.deepStrictEqual(servers(claudeConfig()).nsolid.headers, { 'X-Custom': 'keep-me' })
  })

  it('token mode replaces a differently spelled Authorization instead of keeping both', async () => {
    writeFileSync(claudeConfig(), JSON.stringify({
      mcpServers: { nsolid: { type: 'http', url: 'https://nsolid.example.test/mcp', headers: { authorization: 'Bearer stale-token', 'X-Custom': 'keep-me' } } },
    }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'token' })
    assert.strictEqual((await runInstall('claude')).success, true)
    assert.deepStrictEqual(servers(claudeConfig()).nsolid.headers, { Authorization: 'Bearer synthetic-token', 'X-Custom': 'keep-me' })
  })

  for (const [label, setup] of [
    ['an unknown NSOLID_MCP_AUTH', () => { process.env.NSOLID_MCP_AUTH = 'synthetic-secret-looking-value' }],
    ['a non-string "mcpAuth"', () => writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: true })],
    ['"token" mode without a token', () => writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', mcpAuth: 'token' })],
  ] as const) {
    it(`fails closed on ${label}: the N|Solid entry is left as it was, the rest installs`, async () => {
      const before = { type: 'http', url: 'https://nsolid.example.test/mcp', headers: { Authorization: 'Bearer existing', 'X-Custom': 'keep-me' } }
      writeFileSync(claudeConfig(), JSON.stringify({ mcpServers: { nsolid: before } }))
      writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token' })
      setup()
      const result = await runInstall('claude')
      assert.strictEqual(result.success, false)
      const message = result.errors.join('\n')
      assert.match(message, /N\|Solid MCP not configured: (NSOLID_MCP_AUTH|"mcpAuth")/)
      assert.ok(!message.includes('synthetic-secret-looking-value'), 'the invalid value is not echoed')
      assert.ok(!message.includes('synthetic-token'), 'the token is not echoed')
      assert.deepStrictEqual(result.mcpServersConfigured, ['other'])
      assert.deepStrictEqual(servers(claudeConfig()).nsolid, before)
    })
  }

  it('Pi: OAuth keeps the adapter\'s OAuth detection on and drops a stale "auth": false', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(piConfig(), JSON.stringify({
      mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', auth: false, headers: { Authorization: 'Bearer stale-token', 'X-Custom': 'keep-me' } } },
    }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const result = await runInstall('pi')
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    const entries = servers(piConfig())
    assert.ok(!('auth' in entries.nsolid), JSON.stringify(entries.nsolid))
    assert.deepStrictEqual(entries.nsolid.headers, { 'X-Custom': 'keep-me' })
    // Token-header servers keep the detection off, as before.
    assert.strictEqual(entries.other.auth, false)

    // Removing another server does not put "auth": false back on the OAuth entry.
    const { removeMcpConfig } = await import('../../src/mcp/mcp-config-writer.js')
    await removeMcpConfig('pi', ['other'])
    const after = servers(piConfig())
    assert.strictEqual(after.other, undefined)
    assert.ok(!('auth' in after.nsolid), JSON.stringify(after.nsolid))
  })

  it('Pi: token mode keeps "auth": false and sends the token', async () => {
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'token' })
    assert.strictEqual((await runInstall('pi')).success, true)
    const nsolid = servers(piConfig()).nsolid
    assert.strictEqual(nsolid.auth, false)
    assert.deepStrictEqual(nsolid.headers, { Authorization: 'Bearer synthetic-token' })
  })

  it('Pi: a user\'s own "auth" value on an OAuth entry is kept', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', auth: 'oauth', headers: {} } } }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', mcpAuth: 'oauth' })
    assert.strictEqual((await runInstall('pi')).success, true)
    assert.strictEqual(servers(piConfig()).nsolid.auth, 'oauth')
  })

  it('Codex (TOML): OAuth removes a stale Authorization and keeps custom headers', async () => {
    const { parse } = await import('smol-toml')
    const configPath = join(tmpDir, '.codex', 'config.toml')
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(configPath, [
      'model = "synthetic"',
      '[mcp_servers.nsolid]',
      'url = "https://nsolid.example.test/mcp"',
      '[mcp_servers.nsolid.headers]',
      'Authorization = "Bearer stale-token"',
      'X-Custom = "keep-me"',
      '',
    ].join('\n'))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const result = await runInstall('codex')
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    const toml = parse(readFileSync(configPath, 'utf8')) as { model: string; mcp_servers: Record<string, Entry> }
    assert.strictEqual(toml.model, 'synthetic')
    assert.deepStrictEqual(toml.mcp_servers.nsolid.headers, { 'X-Custom': 'keep-me' })
  })
})
