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

const NSOLID_SERVER = { name: 'nsolid', url: '${NSOLID_MCP_URL}', headers: { Authorization: 'Bearer ${NSOLID_API_TOKEN}' }, credentials: 'nsolid' as const }
const OTHER_SERVER = { name: 'other', url: 'https://other.example.test/mcp', headers: { 'X-Other': 'literal' } }

function writeBundle (mcpServers: BundleDescriptor['mcpServers'] = [NSOLID_SERVER, OTHER_SERVER]): string {
  const bundle: BundleDescriptor = {
    name: 'test-bundle',
    version: '1.0.0',
    skills: [{ name: 'ns-test-skill', path: 'skills/ns-test-skill', description: 'Test skill' }],
    mcpServers,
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

async function runInstall (harness: HarnessType, options: { mcpServers?: BundleDescriptor['mcpServers'], progress?: ProgressReporter } = {}) {
  const { install } = await import('../../src/index.js')
  const bundlePath = writeBundle(options.mcpServers)
  return await install({ harness, bundlePath, skillsSource: join(tmpDir, 'bundle'), packageOwnedSkills: true, progress: options.progress ?? SILENT_PROGRESS })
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

  // ~/.pi/agent/mcp.json is Pi's own format on Pi 0.99+: pi-mcp-adapter skips
  // an entry whose "auth" is not a provider object, so none is written.
  const capture = () => {
    const warnings: string[] = []
    const progress: ProgressReporter = { header: () => {}, step: () => {}, done: () => {}, warn: (label, detail) => { warnings.push(`${label}: ${detail ?? ''}`) } }
    return { warnings, progress }
  }

  it('Pi: OAuth writes no "auth" and no headers, so pi-mcp-adapter detects OAuth; no warning', async () => {
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const { warnings, progress } = capture()
    const result = await runInstall('pi', { progress })
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    const entries = servers(piConfig())
    assert.deepStrictEqual(entries.nsolid, { url: 'https://nsolid.example.test/mcp', headers: {} })
    assert.deepStrictEqual(entries.other, { url: 'https://other.example.test/mcp', headers: { 'X-Other': 'literal' } })
    assert.deepStrictEqual(warnings, [])
  })

  it('Pi: OAuth drops a legacy "auth": false and the stale token, keeps a custom header, and says it turns OAuth detection off', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(piConfig(), JSON.stringify({
      mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', auth: false, headers: { Authorization: 'Bearer stale-token', 'X-Custom': 'keep-me' } } },
    }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const { warnings, progress } = capture()
    const result = await runInstall('pi', { progress })
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    const entries = servers(piConfig())
    assert.deepStrictEqual(entries.nsolid, { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me' } })
    assert.strictEqual(warnings.length, 1, warnings.join('\n'))
    assert.match(warnings[0]!, /Pi may not sign in to nsolid with OAuth: .*keeps headers of your own \(X-Custom\)\. .*only when it is set explicitly: "nsolid": \{ "auth": "oauth" \}.*mcp-adapter\.json.*If that is not set, add it or remove the headers\. Then run \/mcp-auth nsolid/)
    assert.ok(!warnings[0]!.includes('keep-me') && !warnings[0]!.includes('synthetic-token'), 'header values are never shown')

    // Removing another server leaves the entry as it is.
    const { removeMcpConfig } = await import('../../src/mcp/mcp-config-writer.js')
    await removeMcpConfig('pi', ['other'])
    const after = servers(piConfig())
    assert.strictEqual(after.other, undefined)
    assert.deepStrictEqual(after.nsolid, { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me' } })
  })

  it('Pi: token mode sends the token in a header and writes no "auth"', async () => {
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'token' })
    const { warnings, progress } = capture()
    assert.strictEqual((await runInstall('pi', { progress })).success, true)
    assert.deepStrictEqual(servers(piConfig()).nsolid, { url: 'https://nsolid.example.test/mcp', headers: { Authorization: 'Bearer synthetic-token' } })
    assert.deepStrictEqual(warnings, [])
  })

  it('Pi: a config written by earlier versions ("auth": false on token servers) is repaired on reinstall; other entries untouched', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    const mine = { url: 'https://mine.example.test/mcp', auth: false, headers: { 'X-Mine': 'mine' } }
    writeFileSync(piConfig(), JSON.stringify({
      mcpServers: {
        nsolid: { url: 'https://nsolid.example.test/mcp', auth: false, headers: { Authorization: 'Bearer old-token' } },
        other: { url: 'https://other.example.test/mcp', auth: false, headers: { 'X-Other': 'literal' } },
        mine,
      },
    }))
    // Legacy settings: a token and no mcpAuth.
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token' })
    assert.strictEqual((await runInstall('pi')).success, true)
    const entries = servers(piConfig())
    assert.deepStrictEqual(entries.nsolid, { url: 'https://nsolid.example.test/mcp', headers: { Authorization: 'Bearer synthetic-token' } })
    assert.deepStrictEqual(entries.other, { url: 'https://other.example.test/mcp', headers: { 'X-Other': 'literal' } })
    assert.deepStrictEqual(entries.mine, mine, 'not this plugin\'s entry')
  })

  it('Pi: a person\'s own non-false "auth" on the entry is left as it is', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', auth: { provider: 'synthetic' }, headers: {} } } }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', mcpAuth: 'oauth' })
    assert.strictEqual((await runInstall('pi')).success, true)
    assert.deepStrictEqual(servers(piConfig()).nsolid.auth, { provider: 'synthetic' })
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

  it('Codex (TOML): OAuth fails, naming the entry, when Codex\'s own token keys remain', async () => {
    // Codex reads bearer_token_env_var and http_headers, never `headers`.
    const configPath = join(tmpDir, '.codex', 'config.toml')
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(configPath, [
      '[mcp_servers.nsolid]',
      'url = "https://nsolid.example.test/mcp"',
      'bearer_token_env_var = "NSOLID_API_TOKEN"',
      'http_headers = { Authorization = "Bearer stale-token" }',
      '',
    ].join('\n'))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const result = await runInstall('codex')
    assert.strictEqual(result.success, false)
    assert.deepStrictEqual(result.errors, [
      `N|Solid MCP is not on OAuth yet: [mcp_servers.nsolid] in ${configPath} can still send the API token (bearer_token_env_var, http_headers.Authorization). Remove them, then run setup again.`,
    ])
  })
})

describe('direct install of the N|Solid MCP server: reinstalls, tracking and hints', () => {
  const trackingFile = () => join(tmpDir, '.agents', '.nodesource-installed.json')
  const tracked = () => (JSON.parse(readFileSync(trackingFile(), 'utf8')) as { mcpServers: Array<{ name: string, harness: string }> }).mcpServers.map((m) => `${m.harness}:${m.name}`)

  it('Pi: a reinstall that leaves N|Solid out leaves its OAuth entry, and entries it does not manage, as they were', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { mine: { url: 'https://mine.example.test/mcp', headers: {} } } }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    assert.strictEqual((await runInstall('pi')).success, true)
    assert.ok(!('auth' in servers(piConfig()).nsolid))

    // Settings gone: N|Solid is skipped, "other" is rewritten.
    rmSync(join(tmpDir, '.agents', '.nsolid-auth.json'))
    const skipped = await runInstall('pi')
    assert.strictEqual(skipped.success, true, skipped.errors.join('\n'))
    assert.deepStrictEqual(skipped.mcpServersConfigured, ['other'])
    let entries = servers(piConfig())
    assert.ok(!('auth' in entries.nsolid), JSON.stringify(entries.nsolid))
    assert.ok(!('auth' in entries.other), JSON.stringify(entries.other))
    assert.deepStrictEqual(entries.mine, { url: 'https://mine.example.test/mcp', headers: {} }, 'a server the install does not manage is left as it was')

    // Settings invalid: same, and the error says why.
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: null })
    const invalid = await runInstall('pi')
    assert.strictEqual(invalid.success, false)
    assert.match(invalid.errors.join('\n'), /"mcpAuth" must be "oauth" or "token"/)
    entries = servers(piConfig())
    assert.ok(!('auth' in entries.nsolid), JSON.stringify(entries.nsolid))
    assert.deepStrictEqual(entries.nsolid.headers, {})

    // Only the other server: same again.
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    assert.strictEqual((await runInstall('pi', { mcpServers: [OTHER_SERVER] })).success, true)
    assert.ok(!('auth' in servers(piConfig()).nsolid))
  })

  it('Pi: token → oauth → token switches the header each time, never writes "auth", keeps custom headers', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me' } } } }))
    const step = async (mcpAuth: string) => {
      writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth })
      const result = await runInstall('pi')
      assert.strictEqual(result.success, true, result.errors.join('\n'))
      return servers(piConfig()).nsolid
    }
    let nsolid = await step('token')
    assert.deepStrictEqual(nsolid, { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me', Authorization: 'Bearer synthetic-token' } })
    nsolid = await step('oauth')
    assert.deepStrictEqual(nsolid, { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me' } })
    nsolid = await step('token')
    assert.deepStrictEqual(nsolid, { url: 'https://nsolid.example.test/mcp', headers: { 'X-Custom': 'keep-me', Authorization: 'Bearer synthetic-token' } })
  })

  it('tracks only the servers it configured: uninstall keeps a person\'s own "nsolid" entry when the settings were invalid', async () => {
    const { uninstall } = await import('../../src/index.js')
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    const own = { url: 'https://my-own.example.test/mcp', headers: { Authorization: 'Bearer my-own' }, auth: false }
    writeFileSync(piConfig(), JSON.stringify({ mcpServers: { nsolid: own } }))
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'bogus' })

    const result = await runInstall('pi')
    assert.strictEqual(result.success, false)
    assert.deepStrictEqual(result.mcpServersConfigured, ['other'])
    assert.deepStrictEqual(tracked(), ['pi:other'])
    assert.deepStrictEqual(servers(piConfig()).nsolid, own)

    const removal = await uninstall('pi', { keepCredentials: true, logger: undefined })
    assert.deepStrictEqual(removal.errors, [])
    const after = servers(piConfig())
    assert.strictEqual(after.other, undefined, 'what the install wrote is removed')
    assert.deepStrictEqual(after.nsolid, own, 'the person\'s own entry stays')
  })

  it('also when the settings are missing', async () => {
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    const result = await runInstall('pi')
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.deepStrictEqual(tracked(), ['pi:other'])
  })

  it('says how to configure N|Solid when it is skipped, even as the only server', async () => {
    const steps: string[] = []
    const progress: ProgressReporter = { header: () => {}, step: (label, detail) => { steps.push(`${label}: ${detail ?? ''}`) }, done: () => {}, warn: () => {} }
    const result = await runInstall('claude', { mcpServers: [NSOLID_SERVER], progress })
    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.deepStrictEqual(result.mcpServersConfigured, [])
    const hint = steps.find((line) => line.startsWith('N|Solid MCP'))
    assert.ok(hint, steps.join('\n'))
    assert.match(hint, /skipped nsolid — set NSOLID_MCP_URL and either NSOLID_MCP_AUTH=oauth .* or NSOLID_API_TOKEN, or write .*\.nsolid-auth\.json/)
  })

  it('does not give the not-configured hint when the settings are invalid: the error says why', async () => {
    const steps: string[] = []
    const progress: ProgressReporter = { header: () => {}, step: (label, detail) => { steps.push(`${label}: ${detail ?? ''}`) }, done: () => {}, warn: () => {} }
    writeSettings({ mcpUrl: 'https://nsolid.example.test/mcp', mcpAuth: '' })
    const result = await runInstall('claude', { progress })
    assert.strictEqual(result.success, false)
    assert.match(result.errors.join('\n'), /N\|Solid MCP not configured: "mcpAuth" must be "oauth" or "token"/)
    assert.ok(!steps.some((line) => line.startsWith('N|Solid MCP')), steps.join('\n'))
  })

  it('a broken settings file is an error even with every setting in the environment, and is not quoted', async () => {
    mkdirSync(join(tmpDir, '.agents'), { recursive: true })
    writeFileSync(join(tmpDir, '.agents', '.nsolid-auth.json'), '{"token": "synthetic-secret-in-broken-json"')
    process.env.NSOLID_MCP_URL = 'https://nsolid.example.test/mcp'
    process.env.NSOLID_API_TOKEN = 'synthetic-token'
    process.env.NSOLID_MCP_AUTH = 'token'
    const result = await runInstall('claude')
    assert.strictEqual(result.success, false)
    const message = result.errors.join('\n')
    assert.match(message, /N\|Solid MCP not configured: .*\.nsolid-auth\.json is not valid JSON/)
    assert.ok(!message.includes('synthetic-secret'))
    assert.deepStrictEqual(result.mcpServersConfigured, ['other'])
  })
})
