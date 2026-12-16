import { describe, it, beforeEach, afterEach, before, mock } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import http from 'node:http'
import type { BundleDescriptor, BrowserLauncher } from '../../src/types.js'
import type { ProgressReporter } from '../../src/utils/progress.js'
import type { TrackingData } from '../../src/skills/skill-tracker.js'
import { getFreePort } from './auth/ports.js'

// Capture-only browser launcher: the OAuth sign-in URL is recorded here and
// never passed to an OS browser launcher (rundll32/open/xdg-open), so a
// regression that routes authentication around the injected seam cannot
// silently spawn a real browser process from these tests.
const browserLaunches: string[] = []
const captureBrowserLauncher: BrowserLauncher = (url: string) => { browserLaunches.push(url) }
const authNotices: string[] = []
const captureAuthNotice = (text: string): void => { authNotices.push(text) }

async function pollForState (timeoutMs = 5000): Promise<{ state: string; port: number }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const noticeUrl = authNotices.join('').match(/https?:\/\/\S+\/sign-in\?\S+/)?.[0]
      const url = noticeUrl ? new URL(noticeUrl) : new URL(browserLaunches[browserLaunches.length - 1]!)
      const state = url.searchParams.get('state')
      const port = url.searchParams.get('port')
      if (state && port) return { state, port: Number(port) }
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('OAuth state not ready within timeout')
}

function sendCallback (port: number, state: string, overrides?: Record<string, string>): Promise<void> {
  const params = new URLSearchParams({
    success: 'true',
    token: 'oauth-token',
    consoleId: 'org-456',
    NSOLID_SAAS: 'oauth-saas-token',
    url: 'https://org-456.saas.nodesource.io',
    state,
    ...overrides,
  })
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/?${params}`, (res) => {
      res.resume()
      resolve()
    }).on('error', reject)
  })
}

// The corrected spec resolves npm exclusively from candidates anchored to the
// real Node.js installation, so npm_execpath can no longer inject a fake
// installer. The runtime manager is instead module-mocked: setup()/installWithRuntime()
// wiring is under test here (the runtime manager itself has dedicated unit
// tests). The mock is faithful to the real contract: a ready runtime is
// reused without provisioning, `fail` simulates an npm failure.
type RuntimeBehavior = 'provision' | 'fail'
const runtimeControl = {
  behavior: 'provision' as RuntimeBehavior,
  ensureCalls: 0,
  provisions: 0,
}
function resetRuntimeControl (behavior: RuntimeBehavior = 'provision'): void {
  runtimeControl.behavior = behavior
  runtimeControl.ensureCalls = 0
  runtimeControl.provisions = 0
}

mock.module('../../src/mcp/mcp-remote-runtime.js', {
  namedExports: {
    MCP_REMOTE_VERSION: '0.1.38',
    McpRemoteRuntimeError: class McpRemoteRuntimeError extends Error {
      override readonly name = 'McpRemoteRuntimeError'
      readonly code = 'MCP_REMOTE_RUNTIME_SETUP_FAILED'
    },
    getMcpRemoteRuntimeParent: () => join(tmpDir, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote'),
    getMcpRemoteRuntimeRoot: () => join(tmpDir, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', '0.1.38'),
    resolveNpmCommand: () => { throw new Error('resolveNpmCommand is not part of these tests') },
    inspectMcpRemoteRuntime: () => {
      const root = join(tmpDir, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', '0.1.38')
      if (!existsSync(root)) return { status: 'missing', version: '0.1.38', root }
      try {
        const pkg = JSON.parse(readFileSync(join(root, 'node_modules', 'mcp-remote', 'package.json'), 'utf8')) as { name?: string; version?: string }
        const proxyPath = join(root, 'node_modules', 'mcp-remote', 'dist', 'proxy.js')
        if (pkg.name !== 'mcp-remote' || pkg.version !== '0.1.38' || !statSync(proxyPath).isFile()) {
          return { status: 'invalid', version: '0.1.38', root, reason: 'invalid fixture' }
        }
        return { status: 'ready', version: '0.1.38', root, proxyPath }
      } catch {
        return { status: 'invalid', version: '0.1.38', root, reason: 'unreadable fixture' }
      }
    },
    ensureMcpRemoteRuntime: async () => {
      runtimeControl.ensureCalls++
      const root = join(tmpDir, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', '0.1.38')
      const proxyPath = join(root, 'node_modules', 'mcp-remote', 'dist', 'proxy.js')
      if (existsSync(proxyPath)) {
        return { installed: false, version: '0.1.38', root, proxyPath }
      }
      if (runtimeControl.behavior === 'fail') {
        throw new Error('simulated npm failure (no network)')
      }
      seedMcpRemoteRuntime()
      runtimeControl.provisions++
      return { installed: true, version: '0.1.38', root, proxyPath }
    },
  },
})

let tmpDir: string
let originalHome: string | undefined
let originalUserProfile: string | undefined
let originalProgressEnv: string | undefined
let originalFetch: typeof globalThis.fetch
let originalNpmExecpath: string | undefined

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-installer-'))
  originalHome = process.env.HOME
  originalUserProfile = process.env.USERPROFILE
  originalProgressEnv = process.env.NSOLID_PLUGIN_PROGRESS
  originalFetch = globalThis.fetch
  originalNpmExecpath = process.env.npm_execpath
  process.env.HOME = tmpDir
  process.env.USERPROFILE = tmpDir
  browserLaunches.length = 0
  authNotices.length = 0
  delete process.env.NSOLID_PLUGIN_PROGRESS
  delete process.env.npm_execpath
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  if (originalHome !== undefined) {
    process.env.HOME = originalHome
  } else {
    delete process.env.HOME
  }
  if (originalUserProfile !== undefined) {
    process.env.USERPROFILE = originalUserProfile
  } else {
    delete process.env.USERPROFILE
  }
  if (originalProgressEnv !== undefined) {
    process.env.NSOLID_PLUGIN_PROGRESS = originalProgressEnv
  } else {
    delete process.env.NSOLID_PLUGIN_PROGRESS
  }
  if (originalNpmExecpath !== undefined) {
    process.env.npm_execpath = originalNpmExecpath
  } else {
    delete process.env.npm_execpath
  }
  globalThis.fetch = originalFetch
})

function createBundle (overrides?: Partial<BundleDescriptor>): BundleDescriptor {
  return {
    name: 'test-bundle',
    version: '1.0.0',
    skills: [
      { name: 'ns-test-skill', path: 'skills/ns-test-skill', description: 'Test skill' },
    ],
    mcpServers: [
      { name: 'ns-test-mcp', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer test' } },
    ],
    ...overrides,
  }
}

function writeBundle (bundle: BundleDescriptor, dir?: string): string {
  const bundleDir = dir ?? join(tmpDir, 'bundle')
  mkdirSync(bundleDir, { recursive: true })
  const bundlePath = join(bundleDir, 'bundle.json')
  writeFileSync(bundlePath, JSON.stringify(bundle, null, 2))
  return bundlePath
}

function createSkillSource (skillName: string, dir?: string): string {
  const sourceDir = dir ?? join(tmpDir, 'source')
  const skillDir = join(sourceDir, 'skills', skillName)
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), `# ${skillName}`)
  return sourceDir
}

function seedCredentials (overrides: Partial<{
  serviceToken: string
  organizationId: string
  saasToken: string
  consoleUrl: string
  mcpUrl: string
}> = {}): void {
  const agentsDir = join(tmpDir, '.agents')
  mkdirSync(agentsDir, { recursive: true })
  writeFileSync(join(agentsDir, '.nodesource-auth.json'), JSON.stringify({
    serviceToken: 'test-token',
    organizationId: 'test-org',
    saasToken: 'test-saas',
    consoleUrl: 'https://console.nodesource.com',
    mcpUrl: 'https://mcp.nodesource.com',
    expiresAt: '2099-01-01T00:00:00.000Z',
    permissions: [],
    ...overrides,
  }))
}

/** Seed a valid shared MCP bridge runtime so setup() finds it ready (no npm). */
function seedMcpRemoteRuntime (): void {
  const mcpRemoteDir = join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote')
  mkdirSync(join(mcpRemoteDir, 'dist'), { recursive: true })
  writeFileSync(join(mcpRemoteDir, 'package.json'), JSON.stringify({
    name: 'mcp-remote',
    version: '0.1.38',
    dependencies: {},
  }))
  writeFileSync(join(mcpRemoteDir, 'dist', 'proxy.js'), '// proxy\n')
}

const OK_FETCH = (async () => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => ({ permissions: [] }),
})) as unknown as typeof fetch

const SILENT_PROGRESS: ProgressReporter = {
  header: () => {},
  step: () => {},
  done: () => {},
  warn: () => {},
}

/** Path of the shared MCP bridge runtime under the test HOME. */
function mcpRuntimeRoot (): string {
  return join(tmpDir, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', '0.1.38')
}

describe('install()', () => {
  it('copies skills, links, and tracks on happy path', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    const result = await install({
      harness: 'claude',
      bundlePath,
      skillsSource,
    })

    assert.strictEqual(result.success, true)
    assert.strictEqual(result.skillsInstalled, 1)
    assert.deepStrictEqual(result.mcpServersConfigured, ['ns-test-mcp'])
    assert.strictEqual(result.hadToAuthenticate, false)
    assert.deepStrictEqual(result.errors, [])

    const skillsDir = join(tmpDir, '.agents', 'skills', 'ns-test-skill')
    assert.ok(existsSync(skillsDir), 'skill was copied')

    const harnessSkillsLink = join(tmpDir, '.claude', 'skills', 'ns-test-skill')
    assert.ok(existsSync(harnessSkillsLink), 'skill was linked to harness')
  })

  it('setup for Claude authenticates only and leaves skills/MCPs to the plugin', async () => {
    const { setup } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    seedMcpRemoteRuntime()
    globalThis.fetch = OK_FETCH
    const progress = SILENT_PROGRESS

    const result = await setup({ harness: 'claude', bundlePath, skillsSource, progress, browserLauncher: captureBrowserLauncher })

    assert.strictEqual(result.success, true)
    assert.strictEqual(result.skillsInstalled, 0)
    assert.deepStrictEqual(result.mcpServersConfigured, [])
    assert.strictEqual(existsSync(join(tmpDir, '.claude', 'skills', 'ns-test-skill')), false)
    assert.strictEqual(existsSync(join(tmpDir, '.claude.json')), false)
  })

  it('setup with force forces a fresh OAuth round-trip and switches organization', { timeout: 10000 }, async () => {
    const { setup, loadCredentials } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
        callbackPort: await getFreePort(8400, 8500),
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({ organizationId: 'org-original' })
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ permissions: [] }),
    })) as unknown as typeof fetch
    const progress: ProgressReporter = {
      header: () => {},
      step: () => {},
      done: () => {},
      warn: () => {},
    }

    const promise = setup({ harness: 'claude', bundlePath, skillsSource, progress, force: true, notify: captureAuthNotice, browserLauncher: captureBrowserLauncher })

    const { state, port } = await pollForState()
    assert.strictEqual(browserLaunches.length, 1, 'the injected launcher must be used exactly once')
    const launchUrl = new URL(browserLaunches[0]!)
    assert.strictEqual(launchUrl.pathname, '/sign-in')
    assert.strictEqual(launchUrl.searchParams.get('extension'), 'nsolid-plugin')
    assert.strictEqual(launchUrl.searchParams.get('state'), state)
    assert.strictEqual(launchUrl.searchParams.get('port'), String(port))
    assert.match(authNotices.join(''), /\/sign-in\?.*state=/, 'force should start a fresh browser authentication flow')
    assert.ok(authNotices.join('').includes(browserLaunches[0]!), 'the manual notice must still surface the sign-in URL')
    await sendCallback(port, state, { consoleId: 'org-456' })
    const result = await promise

    assert.strictEqual(result.success, true)
    assert.strictEqual(result.hadToAuthenticate, true, 'a forced run always counts as having authenticated')
    assert.strictEqual(loadCredentials()?.organizationId, 'org-456')
  })

  it('setup with force rewrites the OpenCode on-disk MCP config with the new org url/token', { timeout: 10000 }, async () => {
    const { setup, loadCredentials } = await import('../../src/index.js')
    const { readJsonFile } = await import('../../src/utils/config.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
        callbackPort: await getFreePort(8400, 8500),
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({ organizationId: 'org-original' })
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ permissions: [] }),
    })) as unknown as typeof fetch
    const progress: ProgressReporter = { header: () => {}, step: () => {}, done: () => {}, warn: () => {} }

    const promise = setup({ harness: 'opencode', bundlePath, skillsSource, progress, force: true, harnessSpecificSkills: true, notify: captureAuthNotice, browserLauncher: captureBrowserLauncher })

    const { state, port } = await pollForState()
    await sendCallback(port, state, { consoleId: 'org-456' })
    const result = await promise

    assert.strictEqual(result.authSucceeded, true)
    assert.strictEqual(result.success, true)
    assert.strictEqual(browserLaunches.length, 1, 'the injected launcher must be used exactly once')
    assert.strictEqual(loadCredentials()?.organizationId, 'org-456', 'shared credentials must be switched')
    const cfg = readJsonFile<Record<string, any>>(join(tmpDir, '.config', 'opencode', 'opencode.jsonc'))
    const server = (cfg?.mcp as Record<string, { url?: string; headers?: Record<string, string> }>)?.['nsolid-console']
    assert.ok(server, 'opencode.jsonc must contain an nsolid-console server')
    assert.strictEqual(server.url, 'https://org-456.mcp.saas.nodesource.io/')
    assert.strictEqual(server.headers?.['X-Nsolid-Service-Token'], 'oauth-token')
  })

  it('setup with force rewrites the Pi on-disk MCP config with the new org url/token', { timeout: 10000 }, async () => {
    const { setup, loadCredentials } = await import('../../src/index.js')
    const { readJsonFile } = await import('../../src/utils/config.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
        callbackPort: await getFreePort(8400, 8500),
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({ organizationId: 'org-original' })
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ permissions: [] }),
    })) as unknown as typeof fetch
    const progress: ProgressReporter = { header: () => {}, step: () => {}, done: () => {}, warn: () => {} }

    const promise = setup({ harness: 'pi', bundlePath, skillsSource, progress, force: true, packageOwnedSkills: true, notify: captureAuthNotice, browserLauncher: captureBrowserLauncher })

    const { state, port } = await pollForState()
    await sendCallback(port, state, { consoleId: 'org-456' })
    const result = await promise

    assert.strictEqual(result.authSucceeded, true)
    assert.strictEqual(result.success, true)
    assert.strictEqual(browserLaunches.length, 1, 'the injected launcher must be used exactly once')
    assert.strictEqual(loadCredentials()?.organizationId, 'org-456', 'shared credentials must be switched')
    const cfg = readJsonFile<Record<string, any>>(join(tmpDir, '.pi', 'agent', 'mcp.json'))
    const server = (cfg?.mcpServers as Record<string, { url?: string; headers?: Record<string, string> }>)?.['nsolid-console']
    assert.ok(server, 'Pi mcp.json must contain an nsolid-console server')
    assert.strictEqual(server.url, 'https://org-456.mcp.saas.nodesource.io/')
    assert.strictEqual(server.headers?.['X-Nsolid-Service-Token'], 'oauth-token')
  })

  it('reports partial success when the post-auth MCP config refresh fails but the org already switched', { timeout: 10000 }, async () => {
    const { setup, loadCredentials } = await import('../../src/index.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
        callbackPort: await getFreePort(8400, 8500),
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({ organizationId: 'org-original' })
    // Make the OpenCode MCP config path un-writable after auth by colliding it
    // with a directory: skills still copy, but the config write must fail.
    mkdirSync(join(tmpDir, '.config', 'opencode', 'opencode.jsonc'), { recursive: true })
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ permissions: [] }),
    })) as unknown as typeof fetch
    const progress: ProgressReporter = { header: () => {}, step: () => {}, done: () => {}, warn: () => {} }

    const promise = setup({ harness: 'opencode', bundlePath, skillsSource, progress, force: true, harnessSpecificSkills: true, notify: captureAuthNotice, browserLauncher: captureBrowserLauncher })

    const { state, port } = await pollForState()
    await sendCallback(port, state, { consoleId: 'org-456' })
    const result = await promise

    // Auth succeeded (the org switch itself is done and saved globally)...
    assert.strictEqual(result.authSucceeded, true)
    // ...but the config refresh after it failed.
    assert.strictEqual(result.success, false)
    assert.strictEqual(browserLaunches.length, 1, 'the injected launcher must be used exactly once')
    assert.ok(result.errors.some((e) => e.includes('MCP configuration failed')), 'config write failure must be surfaced')
    // The switched credentials MUST NOT be rolled back.
    assert.strictEqual(loadCredentials()?.organizationId, 'org-456', 'globally switched credentials are kept despite the refresh failure')
  })

  it('setup for Antigravity authenticates only and does not write global skills/MCP config', async () => {
    const { setup } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    seedMcpRemoteRuntime()
    globalThis.fetch = OK_FETCH
    const progress = SILENT_PROGRESS

    const result = await setup({ harness: 'antigravity', bundlePath, skillsSource, progress, browserLauncher: captureBrowserLauncher })

    assert.strictEqual(result.success, true)
    assert.strictEqual(result.skillsInstalled, 0)
    assert.deepStrictEqual(result.mcpServersConfigured, [])
    assert.strictEqual(existsSync(join(tmpDir, '.gemini', 'config', 'skills', 'ns-test-skill')), false)
    assert.strictEqual(existsSync(join(tmpDir, '.gemini', 'config', 'mcp_config.json')), false)
  })

  it('setup for Codex authenticates only and does not write user-level skills/MCP config', async () => {
    const { setup } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    seedMcpRemoteRuntime()
    globalThis.fetch = OK_FETCH
    const progress = SILENT_PROGRESS

    const result = await setup({ harness: 'codex', bundlePath, skillsSource, progress, browserLauncher: captureBrowserLauncher })

    assert.strictEqual(result.success, true)
    assert.strictEqual(result.skillsInstalled, 0)
    assert.deepStrictEqual(result.mcpServersConfigured, [])
    assert.strictEqual(existsSync(join(tmpDir, '.codex', 'skills', 'ns-test-skill')), false)
    assert.strictEqual(existsSync(join(tmpDir, '.codex', 'config.toml')), false)
  })

  describe('setup for Codex switched to OAuth for the N|Solid MCP server', () => {
    const NSOLID_ENV = ['NSOLID_MCP_URL', 'NSOLID_API_TOKEN', 'NSOLID_MCP_AUTH'] as const
    const savedEnv: Record<string, string | undefined> = {}
    beforeEach(() => {
      for (const name of NSOLID_ENV) {
        savedEnv[name] = process.env[name]
        delete process.env[name]
      }
    })
    afterEach(() => {
      for (const name of NSOLID_ENV) {
        if (savedEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedEnv[name]
      }
    })

    const PLUGIN_TABLE = ['[plugins."nsolid-plugin@nodesource"]', 'enabled = true', '']
    function writeCodexConfig (lines: string[]): string {
      const configPath = join(tmpDir, '.codex', 'config.toml')
      mkdirSync(join(tmpDir, '.codex'), { recursive: true })
      writeFileSync(configPath, [...PLUGIN_TABLE, ...lines].join('\n'))
      return configPath
    }
    function writeNsolidSettings (settings: Record<string, unknown>): void {
      mkdirSync(join(tmpDir, '.agents'), { recursive: true })
      writeFileSync(join(tmpDir, '.agents', '.nsolid-auth.json'), JSON.stringify(settings))
    }
    async function runCodexSetup () {
      const { setup } = await import('../../src/index.js')
      const bundlePath = writeBundle(createBundle({
        auth: { type: 'oauth', provider: 'nodesource', accountsUrl: 'https://accounts.nodesource.com' },
        // eslint-disable-next-line no-template-curly-in-string -- the bundle's own placeholders
        mcpServers: [{ name: 'nsolid', url: '${NSOLID_MCP_URL}', headers: { Authorization: 'Bearer ${NSOLID_API_TOKEN}' }, credentials: 'nsolid' }],
      }))
      seedCredentials()
      seedMcpRemoteRuntime()
      globalThis.fetch = OK_FETCH
      return await setup({ harness: 'codex', bundlePath, skillsSource: createSkillSource('ns-test-skill'), progress: SILENT_PROGRESS, browserLauncher: captureBrowserLauncher })
    }

    it('succeeds for an existing install whose config gives the server no token', async () => {
      writeCodexConfig(['[mcp_servers.other]', 'url = "https://other.example.test/mcp"', 'bearer_token_env_var = "OTHER_TOKEN"', ''])
      writeNsolidSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
      const result = await runCodexSetup()
      assert.strictEqual(result.success, true, result.errors.join('\n'))
    })

    it('fails, naming the entry and its keys, when config.toml still gives the server the token', async () => {
      const configPath = writeCodexConfig([
        '[mcp_servers.nsolid]',
        'url = "https://nsolid.example.test/mcp"',
        'bearer_token_env_var = "NSOLID_API_TOKEN"',
        'http_headers = { authorization = "Bearer synthetic-token", X-Custom = "keep-me" }',
        'env_http_headers = { Authorization = "NSOLID_AUTH_HEADER" }',
        '',
      ])
      const before = readFileSync(configPath, 'utf8')
      writeNsolidSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
      const result = await runCodexSetup()
      assert.strictEqual(result.success, false)
      const message = result.errors.join('\n')
      assert.match(message, /N\|Solid MCP is not on OAuth yet: \[mcp_servers\.nsolid\] in .*config\.toml can still send the API token/)
      assert.match(message, /bearer_token_env_var, http_headers\.authorization, env_http_headers\.Authorization\)/)
      assert.ok(!message.includes('synthetic-token'), 'never quotes the token')
      assert.strictEqual(readFileSync(configPath, 'utf8'), before, 'the person\'s entry is left as it was')
    })

    it('fails when the entry\'s env picks token mode for the wrapper', async () => {
      writeCodexConfig(['[mcp_servers.nsolid]', 'command = "node"', 'args = ["wrapper.js", "nsolid", "codex"]', 'env = { NSOLID_MCP_AUTH = "token" }', ''])
      writeNsolidSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
      const result = await runCodexSetup()
      assert.strictEqual(result.success, false)
      assert.match(result.errors.join('\n'), /\[mcp_servers\.nsolid\] .* \(env\.NSOLID_MCP_AUTH\)/)
    })

    it('fails when NSOLID_MCP_AUTH=oauth is only in the shell, which Codex does not pass on; the file fixes it', async () => {
      writeCodexConfig([])
      writeNsolidSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token' })
      process.env.NSOLID_MCP_AUTH = 'oauth'
      const result = await runCodexSetup()
      assert.strictEqual(result.success, false)
      assert.match(result.errors.join('\n'), /NSOLID_MCP_AUTH=oauth is set in this shell only\. Codex starts nsolid without it, .* Set "mcpAuth": "oauth" in that file\./)

      writeNsolidSettings({ mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
      const fixed = await runCodexSetup()
      assert.strictEqual(fixed.success, true, fixed.errors.join('\n'))
    })
  })

  it('setup for Pi writes MCP config but skips user-level skills when package owns skills', async () => {
    const { setup } = await import('../../src/index.js')
    const { readJsonFile } = await import('../../src/utils/config.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    seedMcpRemoteRuntime()
    globalThis.fetch = OK_FETCH
    const progress = SILENT_PROGRESS

    const result = await setup({ harness: 'pi', bundlePath, skillsSource, progress, packageOwnedSkills: true, browserLauncher: captureBrowserLauncher })

    assert.strictEqual(result.success, true)
    assert.strictEqual(result.skillsInstalled, 0)
    assert.deepStrictEqual(result.mcpServersConfigured, ['ns-test-mcp'])
    assert.strictEqual(existsSync(join(tmpDir, '.agents', 'skills', 'ns-test-skill')), false)
    assert.strictEqual(existsSync(join(tmpDir, '.pi', 'agent', 'skills', 'ns-test-skill')), false)
    const piConfig = readJsonFile<Record<string, unknown>>(join(tmpDir, '.pi', 'agent', 'mcp.json'))
    const piServer = (piConfig?.mcpServers as Record<string, { auth?: boolean }> | undefined)?.['ns-test-mcp']
    assert.ok(piServer)
    // Pi 0.99+ skips an entry whose auth is not a provider object: none is written.
    assert.ok(!('auth' in piServer), JSON.stringify(piServer))
  })

  it('setup installs the MCP bridge runtime on first run and is offline-safe afterwards', async () => {
    const { setup } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: { type: 'oauth', provider: 'nodesource', accountsUrl: 'https://accounts.nodesource.com' },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    globalThis.fetch = OK_FETCH
    resetRuntimeControl('provision')

    const result = await setup({ harness: 'claude', bundlePath, skillsSource, progress: SILENT_PROGRESS, browserLauncher: captureBrowserLauncher })

    assert.strictEqual(result.success, true)
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true)
    assert.strictEqual(result.hadToAuthenticate, false, 'valid credentials: no browser')
    assert.strictEqual(browserLaunches.length, 0, 'valid credentials must never reach the browser launcher')
    assert.strictEqual(runtimeControl.provisions, 1, 'first run installed the runtime')

    // Second run: the runtime is ready, so npm must not be invoked again.
    resetRuntimeControl('fail')
    const second = await setup({ harness: 'claude', bundlePath, skillsSource, progress: SILENT_PROGRESS, browserLauncher: captureBrowserLauncher })
    assert.strictEqual(second.success, true, 'idempotent rerun must not need npm')
    assert.strictEqual(browserLaunches.length, 0, 'valid credentials must never reach the browser launcher')
    assert.strictEqual(runtimeControl.provisions, 0, 'ready runtime reused without provisioning')
  })

  it('setup fails without npm but keeps credentials valid and is retryable', async () => {
    const { setup } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: { type: 'oauth', provider: 'nodesource', accountsUrl: 'https://accounts.nodesource.com' },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    globalThis.fetch = OK_FETCH
    resetRuntimeControl('fail')

    const failed = await setup({ harness: 'codex', bundlePath, skillsSource, progress: SILENT_PROGRESS, browserLauncher: captureBrowserLauncher })

    assert.strictEqual(failed.success, false)
    assert.strictEqual(failed.errors.length, 1)
    assert.strictEqual(browserLaunches.length, 0, 'valid credentials must never reach the browser launcher')
    assert.match(failed.errors[0], /MCP runtime setup failed/)
    // Credentials survive for the retry.
    assert.strictEqual(existsSync(join(tmpDir, '.agents', '.nodesource-auth.json')), true)
    assert.strictEqual(existsSync(mcpRuntimeRoot()), false, 'nothing published')

    // Retry with a working npm completes.
    resetRuntimeControl('provision')
    const retried = await setup({ harness: 'codex', bundlePath, skillsSource, progress: SILENT_PROGRESS, browserLauncher: captureBrowserLauncher })
    assert.strictEqual(retried.success, true)
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote')), true)
  })

  it('setup for all five harnesses converges on the same shared runtime', async () => {
    const { setup } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: { type: 'oauth', provider: 'nodesource', accountsUrl: 'https://accounts.nodesource.com' },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    globalThis.fetch = OK_FETCH
    resetRuntimeControl('provision')

    for (const harness of ['claude', 'codex', 'antigravity', 'opencode', 'pi'] as const) {
      const result = await setup({
        harness,
        bundlePath,
        skillsSource,
        progress: SILENT_PROGRESS,
        browserLauncher: captureBrowserLauncher,
        ...(harness === 'pi' ? { packageOwnedSkills: true } : {}),
        ...(harness === 'opencode' ? { harnessSpecificSkills: true } : {}),
      })
      assert.strictEqual(result.success, true, `${harness} setup must succeed`)
    }

    // Exactly one shared runtime installation for all five.
    const runtimeParent = join(tmpDir, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote')
    assert.deepStrictEqual(readdirSync(runtimeParent), ['0.1.38'])
    assert.strictEqual(runtimeControl.provisions, 1, 'one installation, four idempotent reuses')
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true)
    // OpenCode wrote its harness-specific skills and MCP config.
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode', 'skills', 'ns-test-skill')), true)
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode', 'opencode.jsonc')), true)
  })

  it('uninstall and logout preserve the shared runtime', async () => {
    const { install, uninstall, logout } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: { type: 'oauth', provider: 'nodesource', accountsUrl: 'https://accounts.nodesource.com' },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()
    seedMcpRemoteRuntime()
    globalThis.fetch = OK_FETCH

    await install({ harness: 'opencode', bundlePath, skillsSource, harnessSpecificSkills: true, progress: SILENT_PROGRESS })
    const uninstallResult = await uninstall('opencode', { bundlePath })
    assert.deepStrictEqual(uninstallResult.errors, [])
    assert.strictEqual(existsSync(mcpRuntimeRoot()), true, 'runtime survives uninstall')

    await logout()
    assert.strictEqual(existsSync(join(tmpDir, '.agents', '.nodesource-auth.json')), false)
    assert.strictEqual(existsSync(mcpRuntimeRoot()), true, 'runtime survives logout')
  })

  it('prefers stored explicit MCP URL over derived console URL', async () => {
    const { install } = await import('../../src/index.js')
    const { readJsonFile } = await import('../../src/utils/config.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({
      consoleUrl: 'https://test-org.saas.nodesource.io',
      mcpUrl: 'https://custom-mcp.example.com/entry',
    })

    const result = await install({ harness: 'claude', bundlePath, skillsSource })

    assert.strictEqual(result.success, true)
    const claudeConfig = readJsonFile<Record<string, unknown>>(join(tmpDir, '.claude.json'))
    assert.ok(claudeConfig?.mcpServers && typeof claudeConfig.mcpServers === 'object')
    const servers = claudeConfig.mcpServers as Record<string, { type?: string; url?: string }>
    assert.strictEqual(servers['nsolid-console'].type, 'http')
    assert.strictEqual(servers['nsolid-console'].url, 'https://custom-mcp.example.com/entry')
  })

  it('derives console MCP URL without appending /mcp when no explicit MCP URL is stored', async () => {
    const { install } = await import('../../src/index.js')
    const { readJsonFile } = await import('../../src/utils/config.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({
      consoleUrl: 'https://test-org.saas.nodesource.io',
      mcpUrl: '',
    })

    const result = await install({ harness: 'claude', bundlePath, skillsSource })

    assert.strictEqual(result.success, true)
    const claudeConfig = readJsonFile<Record<string, unknown>>(join(tmpDir, '.claude.json'))
    assert.ok(claudeConfig?.mcpServers && typeof claudeConfig.mcpServers === 'object')
    const servers = claudeConfig.mcpServers as Record<string, { type?: string; url?: string }>
    assert.strictEqual(servers['nsolid-console'].type, 'http')
    assert.strictEqual(servers['nsolid-console'].url, 'https://test-org.mcp.saas.nodesource.io/')
  })

  it('migrates a stored legacy alias-derived MCP URL to the org-UUID route', async () => {
    const { install } = await import('../../src/index.js')
    const { readJsonFile } = await import('../../src/utils/config.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials({
      organizationId: '3f2a9c1e-7b4d-4e8a-9c2f-5d6e7f8a9b0c',
      consoleUrl: 'https://acme-stage.saas.nodesource.io',
      mcpUrl: 'https://acme-stage.mcp.saas.nodesource.io/',
    })

    const result = await install({ harness: 'claude', bundlePath, skillsSource })

    assert.strictEqual(result.success, true)
    const claudeConfig = readJsonFile<Record<string, unknown>>(join(tmpDir, '.claude.json'))
    assert.ok(claudeConfig?.mcpServers && typeof claudeConfig.mcpServers === 'object')
    const servers = claudeConfig.mcpServers as Record<string, { type?: string; url?: string }>
    assert.strictEqual(servers['nsolid-console'].type, 'http')
    assert.strictEqual(servers['nsolid-console'].url, 'https://3f2a9c1e-7b4d-4e8a-9c2f-5d6e7f8a9b0c.mcp.saas.nodesource.io/')
  })

  it('writes MCP config for Pi', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    const result = await install({
      harness: 'pi',
      bundlePath,
      skillsSource,
    })

    assert.strictEqual(result.success, true)
    assert.deepStrictEqual(result.mcpServersConfigured, ['ns-test-mcp'])

    const { readJsonFile } = await import('../../src/utils/config.js')
    const piConfig = readJsonFile<Record<string, unknown>>(join(tmpDir, '.pi', 'agent', 'mcp.json'))
    assert.ok(piConfig, 'Pi MCP config file exists')
    assert.ok(piConfig.mcpServers && typeof piConfig.mcpServers === 'object')
    const piServer = (piConfig.mcpServers as Record<string, { auth?: boolean }>)['ns-test-mcp']
    assert.ok(piServer)
    // Pi 0.99+ skips an entry whose auth is not a provider object: none is written.
    assert.ok(!('auth' in piServer), JSON.stringify(piServer))
  })

  it('skips MCP config when credentials are missing and bundle has auth', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle({
      mcpServers: [
        { name: 'nsolid-console', url: '$' + '{MCP_URL}', headers: { 'X-Nsolid-Service-Token': '$' + '{AUTH_TOKEN}' } },
      ],
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    const result = await install({ harness: 'claude', bundlePath, skillsSource })

    assert.strictEqual(result.hadToAuthenticate, true)
    assert.deepStrictEqual(result.mcpServersConfigured, [])
    const configPath = join(tmpDir, '.claude.json')
    if (existsSync(configPath)) {
      const { readJsonFile } = await import('../../src/utils/config.js')
      const config = readJsonFile<Record<string, unknown>>(configPath)
      const servers = config?.mcpServers as Record<string, { url?: string }> | undefined
      assert.ok(!servers || !servers['nsolid-console'],
        'MCP server with placeholders must not be written')
    }
  })

  it('returns error when bundle not found', async () => {
    const { install } = await import('../../src/index.js')

    const result = await install({
      harness: 'claude',
      bundlePath: join(tmpDir, 'nonexistent', 'bundle.json'),
      skillsSource: tmpDir,
    })

    assert.strictEqual(result.success, false)
    assert.ok(result.errors[0].includes('Bundle not found'))
  })

  it('returns error on invalid bundle', async () => {
    const { install } = await import('../../src/index.js')
    const bundlePath = writeBundle({ name: 'bad', version: '1.0.0', skills: [], mcpServers: [] })

    const result = await install({
      harness: 'claude',
      bundlePath,
      skillsSource: tmpDir,
    })

    assert.strictEqual(result.success, false)
    assert.ok(result.errors[0].includes('validation failed'))
  })

  it('returns error on skill copy failure', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-other-skill')

    const result = await install({
      harness: 'claude',
      bundlePath,
      skillsSource,
    })

    assert.strictEqual(result.success, false)
    assert.ok(result.errors[0].includes('Failed to copy skill'))
  })

  it('tracks MCP entries with valid config path', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    await install({ harness: 'claude', bundlePath, skillsSource })

    const { readJsonFile } = await import('../../src/utils/config.js')
    const { getTrackingFilePath } = await import('../../src/utils/path.js')
    const tracking = readJsonFile<TrackingData>(await getTrackingFilePath())

    assert.ok(tracking, 'tracking file exists')
    assert.ok(tracking.mcpServers.length > 0, 'MCP entries tracked')
    assert.strictEqual(tracking.mcpServers[0].name, 'ns-test-mcp')
    assert.ok(tracking.mcpServers[0].configPath.includes('.claude'))
  })

  it('tracks MCP entries for Pi', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    await install({ harness: 'pi', bundlePath, skillsSource })

    const { readJsonFile } = await import('../../src/utils/config.js')
    const { getTrackingFilePath } = await import('../../src/utils/path.js')
    const tracking = readJsonFile<TrackingData>(await getTrackingFilePath())

    assert.ok(tracking, 'tracking file exists')
    assert.strictEqual(tracking.mcpServers.length, 1, 'MCP entry tracked for Pi')
    assert.strictEqual(tracking.mcpServers[0].name, 'ns-test-mcp')
    assert.ok(tracking.mcpServers[0].configPath.includes(['.pi', 'agent', 'mcp.json'].join(sep)))
  })

  it('emits ordered progress events with valid credentials', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    seedCredentials()

    const calls: Array<{ method: keyof ProgressReporter; label: string; detail?: string }> = []
    const fakeProgress: ProgressReporter = {
      header (title: string): void { calls.push({ method: 'header', label: title }) },
      step (label: string, detail?: string): void { calls.push({ method: 'step', label, detail }) },
      done (label: string): void { calls.push({ method: 'done', label }) },
      warn (label: string, detail?: string): void { calls.push({ method: 'warn', label, detail }) },
    }

    const result = await install({ harness: 'claude', bundlePath, skillsSource, progress: fakeProgress })

    assert.strictEqual(result.success, true)

    const methods = calls.map((c) => c.method)
    assert.deepStrictEqual(methods, [
      'header',
      'step',
      'step',
      'step',
      'step',
      'step',
      'done',
    ])

    assert.strictEqual(calls[0].label, 'NodeSource installer — claude')
    assert.strictEqual(calls[1].label, 'Reading bundle config')
    assert.strictEqual(calls[2].label, 'Checking NodeSource login')
    assert.ok(calls[2].detail?.includes('already signed in'))
    assert.strictEqual(calls[3].label, 'Copying skills')
    assert.strictEqual(calls[4].label, 'Linking skills')
    assert.strictEqual(calls[5].label, 'Merging MCP servers')
    assert.ok(calls[5].detail?.includes('ns-test-mcp'))
    assert.strictEqual(calls[6].label, 'Done — 1 skills installed for claude')
  })

  it('shows default progress on initial harness install and stays quiet on tracked re-run', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle({
      auth: {
        type: 'oauth',
        provider: 'nodesource',
        accountsUrl: 'https://accounts.nodesource.com',
      },
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')
    seedCredentials()

    const originalWrite = process.stderr.write
    let stderrOutput = ''
    process.stderr.write = ((chunk: unknown) => {
      stderrOutput += String(chunk)
      return true
    }) as typeof process.stderr.write

    try {
      const first = await install({ harness: 'claude', bundlePath, skillsSource })
      assert.strictEqual(first.success, true)
      assert.ok(stderrOutput.includes('NodeSource installer — claude'))
      assert.ok(stderrOutput.includes('Reading bundle config'))
      assert.ok(stderrOutput.includes('Done — 1 skills installed for claude'))

      stderrOutput = ''
      const second = await install({ harness: 'claude', bundlePath, skillsSource })
      assert.strictEqual(second.success, true)
      assert.strictEqual(stderrOutput, '')
    } finally {
      process.stderr.write = originalWrite
    }
  })
})

describe('installWithRuntime() dispatcher precondition', () => {
  it('provisions the runtime before OpenCode assets (success path)', async () => {
    const { installWithRuntime } = await import('../../src/index.js')
    const bundlePath = writeBundle(createBundle())
    const skillsSource = createSkillSource('ns-test-skill')
    resetRuntimeControl('provision')

    const result = await installWithRuntime({
      harness: 'opencode',
      bundlePath,
      skillsSource,
      harnessSpecificSkills: true,
      progress: SILENT_PROGRESS,
    })

    assert.strictEqual(result.success, true)
    assert.strictEqual(runtimeControl.ensureCalls, 1, 'dispatcher satisfied the precondition exactly once')
    // Runtime ready AND harness assets installed — in that order.
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true)
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode', 'opencode.jsonc')), true)
  })

  it('aborts OpenCode onboarding before any assets when the runtime fails', async () => {
    const { installWithRuntime } = await import('../../src/index.js')
    const bundlePath = writeBundle(createBundle())
    const skillsSource = createSkillSource('ns-test-skill')
    resetRuntimeControl('fail')

    const result = await installWithRuntime({
      harness: 'opencode',
      bundlePath,
      skillsSource,
      harnessSpecificSkills: true,
      progress: SILENT_PROGRESS,
    })

    assert.strictEqual(result.success, false)
    assert.match(result.errors[0] ?? '', /MCP runtime setup failed: simulated npm failure/)
    // Nothing was installed: the precondition aborts onboarding before assets.
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode')), false, 'no OpenCode assets')
    assert.strictEqual(existsSync(join(tmpDir, '.agents', 'skills')), false, 'no shared skills')
  })

  it('provisions the runtime before Pi MCP config (success path)', async () => {
    const { installWithRuntime } = await import('../../src/index.js')
    const bundlePath = writeBundle(createBundle())
    const skillsSource = createSkillSource('ns-test-skill')
    resetRuntimeControl('provision')

    const result = await installWithRuntime({
      harness: 'pi',
      bundlePath,
      skillsSource,
      packageOwnedSkills: true,
      progress: SILENT_PROGRESS,
    })

    assert.strictEqual(result.success, true)
    assert.strictEqual(runtimeControl.ensureCalls, 1)
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true)
    assert.strictEqual(existsSync(join(tmpDir, '.pi', 'agent', 'mcp.json')), true)
  })

  it('aborts Pi onboarding before any config when the runtime fails', async () => {
    const { installWithRuntime } = await import('../../src/index.js')
    const bundlePath = writeBundle(createBundle())
    const skillsSource = createSkillSource('ns-test-skill')
    resetRuntimeControl('fail')

    const result = await installWithRuntime({
      harness: 'pi',
      bundlePath,
      skillsSource,
      packageOwnedSkills: true,
      progress: SILENT_PROGRESS,
    })

    assert.strictEqual(result.success, false)
    assert.match(result.errors[0] ?? '', /MCP runtime setup failed/)
    assert.strictEqual(existsSync(join(tmpDir, '.pi')), false, 'no Pi config written')
  })

  it('install() purity: a direct install never consults the runtime manager', async () => {
    const { install } = await import('../../src/index.js')
    const bundlePath = writeBundle(createBundle())
    const skillsSource = createSkillSource('ns-test-skill')
    // Even a failing runtime manager must not be consulted: install() is the
    // offline, auth-free direct installer.
    resetRuntimeControl('fail')

    const result = await install({ harness: 'claude', bundlePath, skillsSource, progress: SILENT_PROGRESS })

    assert.strictEqual(result.success, true)
    assert.strictEqual(runtimeControl.ensureCalls, 0, 'install() never provisions')
    assert.strictEqual(existsSync(mcpRuntimeRoot()), false, 'install() never downloads')
  })
})

describe('dispatcher scripts (setup.mjs and the CLI install command)', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..', '..')
  const setupScript = join(repoRoot, 'packages', 'core', 'scripts', 'setup.mjs')
  const cliEntry = join(repoRoot, 'packages', 'core', 'src', 'cli.ts')

  before(() => {
    // CI may attest that a clean repository build completed immediately before
    // the test run. Standalone/local runs still rebuild because an existing
    // dist may belong to an older branch and silently omit newer exports.
    if (process.env.NSOLID_TEST_CORE_ALREADY_BUILT === '1') return

    const build = spawnSync('pnpm', ['--filter', './packages/core', 'build'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 180_000,
      shell: process.platform === 'win32',
    })
    assert.strictEqual(build.status, 0, `core build failed: ${build.error?.message ?? (build.stderr || build.stdout)}`)
  })

  /**
   * A --require preload that patches child_process.spawn: npm-shaped spawns
   * install the fixture offline; everything else passes through. This lets
   * the real dispatcher scripts run the real resolver + runner + install
   * flow without network access. (Self-reference resolves `nsolid-plugin`
   * from packages/core, so setup.mjs tests run against the built dist —
   * exactly what the plugin ships.)
   */
  function writeSpawnPreload (file: string): void {
    writeFileSync(file, [
      "const cp = require('node:child_process')",
      'const origSpawn = cp.spawn',
      'cp.spawn = function patchedSpawn (command, args, options) {',
      "  if (Array.isArray(args) && args.some((a) => typeof a === 'string' && a.startsWith('mcp-remote@'))) {",
      "    const { EventEmitter, PassThrough } = require('node:stream')",
      "    const fs = require('node:fs')",
      "    const path = require('node:path')",
      '    const child = new EventEmitter()',
      '    child.pid = 424242',
      '    child.stderr = new PassThrough()',
      '    process.nextTick(() => {',
      '      try {',
      "        if (process.env.NSOLID_STUB_NPM === 'fail') {",
      "          child.stderr.end('simulated npm failure\\n')",
      "          child.emit('close', 1)",
      '          return',
      '        }',
      '        const cwd = options && options.cwd',
      "        fs.mkdirSync(path.join(cwd, 'node_modules', 'mcp-remote', 'dist'), { recursive: true })",
      "        fs.writeFileSync(path.join(cwd, 'node_modules', 'mcp-remote', 'package.json'), JSON.stringify({ name: 'mcp-remote', version: '0.1.38', dependencies: {} }))",
      "        fs.writeFileSync(path.join(cwd, 'node_modules', 'mcp-remote', 'dist', 'proxy.js'), '// proxy')",
      "        child.emit('close', 0)",
      "      } catch (err) { child.emit('error', err) }",
      '    })',
      '    return child',
      '  }',
      '  return origSpawn.apply(this, arguments)',
      '}',
    ].join('\n'))
  }

  /** Seed valid stored credentials so install() writes MCP config in spawned dispatchers. */
  function seedSpawnCredentials (): void {
    mkdirSync(join(tmpDir, '.agents'), { recursive: true })
    writeFileSync(join(tmpDir, '.agents', '.nodesource-auth.json'), JSON.stringify({
      serviceToken: 'stub-token',
      organizationId: 'stub-org',
      saasToken: 'stub-saas',
      consoleUrl: 'https://console.example.test',
      mcpUrl: 'https://mcp.example.test',
      expiresAt: '2099-01-01T00:00:00.000Z',
      permissions: [],
    }))
  }

  it('setup.mjs provisions the runtime before OpenCode assets (real chain, offline npm)', () => {
    const preload = join(tmpDir, 'stub-spawn.cjs')
    writeSpawnPreload(preload)
    seedSpawnCredentials()

    const result = spawnSync(process.execPath, ['--require', preload, setupScript, 'install'], {
      cwd: tmpDir,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir, NSOLID_HARNESS: 'opencode' },
      encoding: 'utf8',
      timeout: 60_000,
    })

    assert.strictEqual(result.status, 0, result.stderr)
    // The real dispatcher satisfied the runtime precondition before assets.
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true, 'runtime provisioned under HOME')
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode', 'opencode.jsonc')), true, 'assets installed after the precondition')
    assert.match(result.stdout, /MCP bridge and skills ready for opencode/)
    assert.doesNotMatch(result.stdout, /credentials, MCP bridge/, 'install()-routed paths never claim authentication')
  })

  it('setup.mjs aborts OpenCode onboarding on a runtime failure without a success message', () => {
    const preload = join(tmpDir, 'stub-spawn.cjs')
    writeSpawnPreload(preload)

    const result = spawnSync(process.execPath, ['--require', preload, setupScript, 'install'], {
      cwd: tmpDir,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir, NSOLID_HARNESS: 'opencode', NSOLID_STUB_NPM: 'fail' },
      encoding: 'utf8',
      timeout: 60_000,
    })

    assert.strictEqual(result.status, 1)
    assert.match(result.stderr, /MCP runtime setup failed/)
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode')), false, 'no assets installed when the precondition fails')
    assert.strictEqual(existsSync(mcpRuntimeRoot()), false, 'nothing published')
    assert.doesNotMatch(result.stdout, /ready/, 'no success message on failure')
  })

  it('setup.mjs provisions the runtime before Pi MCP config (real chain, offline npm)', () => {
    const preload = join(tmpDir, 'stub-spawn.cjs')
    writeSpawnPreload(preload)
    seedSpawnCredentials()

    const result = spawnSync(process.execPath, ['--require', preload, setupScript, 'install'], {
      cwd: tmpDir,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir, NSOLID_HARNESS: 'pi' },
      encoding: 'utf8',
      timeout: 60_000,
    })

    assert.strictEqual(result.status, 0, result.stderr)
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true, 'runtime provisioned')
    assert.strictEqual(existsSync(join(tmpDir, '.pi', 'agent', 'mcp.json')), true, 'Pi MCP config written after the precondition')
    assert.match(result.stdout, /MCP bridge and MCP config ready for pi/)
  })

  it('the CLI install command provisions the runtime before OpenCode assets (real chain, offline npm)', () => {
    const preload = join(tmpDir, 'stub-spawn.cjs')
    writeSpawnPreload(preload)
    seedSpawnCredentials()

    const result = spawnSync(process.execPath, [
      '--require', preload,
      '--import', 'tsx/esm',
      cliEntry, 'install', '--harness', 'opencode', '--yes',
      '--bundle', join(repoRoot, 'bundle.json'),
      '--skills-source', repoRoot,
    ], {
      cwd: repoRoot,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir },
      encoding: 'utf8',
      timeout: 60_000,
    })

    assert.strictEqual(result.status, 0, result.stderr)
    // The real resolver + real runner ran: the runtime was published under HOME.
    assert.strictEqual(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), true, 'runtime provisioned')
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode', 'opencode.jsonc')), true, 'assets installed after the precondition')
  })

  it('the CLI install command aborts onboarding when npm fails (real chain)', () => {
    const preload = join(tmpDir, 'stub-spawn.cjs')
    writeSpawnPreload(preload)

    const result = spawnSync(process.execPath, [
      '--require', preload,
      '--import', 'tsx/esm',
      cliEntry, 'install', '--harness', 'opencode', '--yes',
      '--bundle', join(repoRoot, 'bundle.json'),
      '--skills-source', repoRoot,
    ], {
      cwd: repoRoot,
      env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir, NSOLID_STUB_NPM: 'fail' },
      encoding: 'utf8',
      timeout: 60_000,
    })

    assert.strictEqual(result.status, 1)
    assert.match(result.stderr, /MCP runtime setup failed/)
    assert.strictEqual(existsSync(join(tmpDir, '.config', 'opencode')), false, 'no assets on failure')
    assert.strictEqual(existsSync(mcpRuntimeRoot()), false, 'nothing published')
  })
})

describe('uninstall()', () => {
  it('removes MCP configs, unlinks skills, deletes tracking', async () => {
    const { install, uninstall } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    await install({ harness: 'claude', bundlePath, skillsSource })

    const harnessSkillsPath = join(tmpDir, '.claude', 'skills', 'ns-test-skill')
    assert.ok(existsSync(harnessSkillsPath), 'skill linked before uninstall')

    await uninstall('claude')

    assert.ok(!existsSync(harnessSkillsPath), 'skill unlinked after uninstall')

    const sharedSkillsPath = join(tmpDir, '.agents', 'skills', 'ns-test-skill')
    assert.ok(!existsSync(sharedSkillsPath), 'shared skill source removed after uninstall')

    const { readJsonFile } = await import('../../src/utils/config.js')
    const { getTrackingFilePath } = await import('../../src/utils/path.js')
    const tracking = readJsonFile<TrackingData>(await getTrackingFilePath())

    if (tracking) {
      assert.strictEqual(tracking.skills.length, 0, 'skills removed from tracking')
      assert.strictEqual(
        tracking.mcpServers.filter((m) => m.harness === 'claude').length,
        0,
        'MCP entries removed from tracking'
      )
    }
  })

  it('copies OpenCode harness-specific skills without writing shared skills', async () => {
    const { install } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    const result = await install({
      harness: 'opencode',
      bundlePath,
      skillsSource,
      harnessSpecificSkills: true,
    })

    assert.strictEqual(result.success, true)
    assert.ok(existsSync(join(tmpDir, '.config', 'opencode', 'skills', 'ns-test-skill')), 'skill copied to OpenCode')
    assert.ok(!existsSync(join(tmpDir, '.agents', 'skills', 'ns-test-skill')), 'shared skill source not created')
  })

  it('preserves artifacts from other harnesses', async () => {
    const { install, uninstall } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    await install({ harness: 'claude', bundlePath, skillsSource })
    await install({ harness: 'codex', bundlePath, skillsSource })

    await uninstall('claude')

    const { readJsonFile } = await import('../../src/utils/config.js')
    const { getTrackingFilePath } = await import('../../src/utils/path.js')
    const tracking = readJsonFile<TrackingData>(await getTrackingFilePath())

    assert.ok(tracking, 'tracking file still exists')
    const codexSkills = tracking.skills.filter((s) => s.harnesses.includes('codex'))
    assert.ok(codexSkills.length > 0, 'codex skills preserved')
  })

  it('handles missing tracking file with best-effort cleanup', async () => {
    const { uninstall } = await import('../../src/index.js')

    const skillsDir = join(tmpDir, '.agents', 'skills', 'ns-orphan-skill')
    mkdirSync(skillsDir, { recursive: true })
    writeFileSync(join(skillsDir, 'SKILL.md'), '# orphan')

    await uninstall('claude')

    assert.ok(!existsSync(skillsDir), 'orphan skill removed from shared directory')
  })

  it('does nothing when no tracking and no orphan skills', async () => {
    const { uninstall } = await import('../../src/index.js')

    await assert.doesNotReject(() => uninstall('claude'))
  })

  it('suppresses the hardcoded-MCP-list warning for plugin-owned harnesses', async () => {
    // For plugin-owned harnesses (claude/codex/antigravity) the MCP servers are
    // owned by the native plugin, so best-effort MCP cleanup is redundant and its
    // warning is noise. The warning must not surface without a tracking file.
    const { uninstall } = await import('../../src/index.js')

    for (const harness of ['claude', 'codex', 'antigravity'] as const) {
      const result = await uninstall(harness)
      assert.ok(
        !result.errors.some((e) => e.includes('No tracking file and no bundle provided')),
        `${harness} must not emit the hardcoded-MCP-list warning`
      )
    }
  })

  it('emits the hardcoded-MCP-list warning for non-plugin-owned harnesses', async () => {
    // For CLI-owned harnesses (opencode) the warning is still useful, since the
    // harness-level MCP config is the source of truth and a hardcoded fallback
    // genuinely may leave user-added servers behind.
    const { uninstall } = await import('../../src/index.js')

    const result = await uninstall('opencode')
    assert.ok(
      result.errors.some((e) => e.includes('No tracking file and no bundle provided')),
      'opencode should still emit the hardcoded-MCP-list warning'
    )
  })
})

describe('doctor()', () => {
  it('returns healthy report when everything is in order', async () => {
    const { install, doctor } = await import('../../src/index.js')
    const { getAuthFilePath, getAgentsDir } = await import('../../src/utils/path.js')
    const { ensureDir } = await import('../../src/utils/fs.js')

    ensureDir(getAgentsDir())
    const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    writeFileSync(getAuthFilePath(), JSON.stringify({
      serviceToken: 'valid-token',
      organizationId: 'valid-org',
      saasToken: 'valid-saas',
      consoleUrl: 'https://console.nodesource.com',
      mcpUrl: 'https://mcp.nodesource.com',
      expiresAt: futureDate,
    }))

    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const skillsSource = createSkillSource('ns-test-skill')

    await install({ harness: 'claude', bundlePath, skillsSource })

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.healthy, true)
    assert.strictEqual(report.credentials.status, 'ok')
    assert.strictEqual(report.credentials.organizationId, 'valid-org')
    assert.strictEqual(report.skills.status, 'ok')
    assert.ok(report.skills.installed.includes('ns-test-skill'))
    assert.deepStrictEqual(report.skills.missing, [])
    assert.strictEqual(report.mcpServers.status, 'ok')
    assert.ok(report.mcpServers.reachable.includes('ns-test-mcp'))
    assert.deepStrictEqual(report.errors, [])
  })

  it('reports missing credentials', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.credentials.status, 'missing')
    assert.strictEqual(report.credentials.organizationId, undefined)
    assert.strictEqual(report.healthy, false)
  })

  it('reports expired credentials', async () => {
    const { doctor } = await import('../../src/index.js')
    const { getAuthFilePath, getAgentsDir } = await import('../../src/utils/path.js')
    const { ensureDir } = await import('../../src/utils/fs.js')

    ensureDir(getAgentsDir())
    writeFileSync(getAuthFilePath(), JSON.stringify({
      serviceToken: 'token',
      organizationId: 'org',
      saasToken: 'saas',
      consoleUrl: 'https://console.nodesource.com',
      mcpUrl: 'https://mcp.nodesource.com',
      expiresAt: '2020-01-01T00:00:00.000Z',
    }))

    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.credentials.status, 'expired')
    assert.strictEqual(report.credentials.organizationId, 'org')
    assert.strictEqual(report.healthy, false)
  })

  it('reports missing skills', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.skills.status, 'missing')
    assert.deepStrictEqual(report.skills.installed, [])
    assert.ok(report.skills.missing.includes('ns-test-skill'))
  })

  it('reports partial skills when some installed', async () => {
    const { install, doctor } = await import('../../src/index.js')
    const bundle = createBundle({
      skills: [
        { name: 'ns-test-skill', path: 'skills/ns-test-skill', description: 'Test' },
        { name: 'ns-another-skill', path: 'skills/ns-another-skill', description: 'Another' },
      ],
    })
    const bundlePath = writeBundle(bundle)
    const skillsSource = join(tmpDir, 'source')
    mkdirSync(join(skillsSource, 'skills', 'ns-test-skill'), { recursive: true })
    writeFileSync(join(skillsSource, 'skills', 'ns-test-skill', 'SKILL.md'), '# test')
    mkdirSync(join(skillsSource, 'skills', 'ns-another-skill'), { recursive: true })
    writeFileSync(join(skillsSource, 'skills', 'ns-another-skill', 'SKILL.md'), '# another')

    await install({ harness: 'claude', bundlePath, skillsSource })

    const { readJsonFile } = await import('../../src/utils/config.js')
    const { getTrackingFilePath } = await import('../../src/utils/path.js')
    const { writeJsonFile } = await import('../../src/utils/fs.js')
    const { rmSync } = await import('node:fs')
    const trackingPath = getTrackingFilePath()
    const tracking = readJsonFile<TrackingData>(trackingPath)
    assert.ok(tracking, 'tracking file exists after install')
    tracking.skills = tracking.skills.filter((s) => s.name === 'ns-test-skill')
    await writeJsonFile(trackingPath, tracking)

    rmSync(join(tmpDir, '.agents', 'skills', 'ns-another-skill'), { recursive: true, force: true })

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.skills.status, 'partial')
    assert.ok(report.skills.installed.includes('ns-test-skill'))
    assert.ok(report.skills.missing.includes('ns-another-skill'))
  })

  it('reports unreachable MCPs when not tracked', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.mcpServers.status, 'unreachable')
    assert.deepStrictEqual(report.mcpServers.reachable, [])
    assert.ok(report.mcpServers.unreachable.includes('ns-test-mcp'))
  })

  it('reports unreachable MCPs for Pi when not tracked', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('pi', bundlePath)

    assert.strictEqual(report.mcpServers.status, 'unreachable')
    assert.deepStrictEqual(report.mcpServers.reachable, [])
    assert.ok(report.mcpServers.unreachable.includes('ns-test-mcp'))
  })

  it('detects Pi package-owned skills from installed package settings', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    const packageRoot = join(tmpDir, 'pi-package')
    mkdirSync(join(packageRoot, 'skills', 'ns-test-skill'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
      name: 'nsolid-pi-plugin',
      pi: { skills: ['./skills'] },
    }))
    writeFileSync(join(packageRoot, 'skills', 'ns-test-skill', 'SKILL.md'), '# ns-test-skill')
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(join(tmpDir, '.pi', 'agent', 'settings.json'), JSON.stringify({
      packages: [packageRoot],
    }))

    const report = await doctor('pi', bundlePath)

    assert.strictEqual(report.skills.status, 'ok')
    assert.deepStrictEqual(report.skills.installed, ['ns-test-skill'])
    assert.deepStrictEqual(report.skills.missing, [])
  })

  it('detects a native Codex plugin from config.toml enabled flag', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    // Mirror what `codex plugin add nsolid-plugin@nodesource` writes.
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(join(tmpDir, '.codex', 'config.toml'), [
      '[marketplaces.nodesource]',
      'source = "https://github.com/NodeSource/nsolid-plugin.git"',
      '',
      '[plugins."nsolid-plugin@nodesource"]',
      'enabled = true',
      '',
    ].join('\n'))

    const report = await doctor('codex', bundlePath)

    assert.strictEqual(report.plugin.status, 'ok')
    assert.strictEqual(report.plugin.installed, true)
    assert.strictEqual(report.plugin.enabled, true)
    assert.strictEqual(report.plugin.label, 'nsolid-plugin@nodesource')
    // Plugin-owned harness satisfies skills/MCP from the plugin itself.
    assert.strictEqual(report.skills.status, 'ok')
    assert.ok(report.skills.installed.includes('ns-test-skill'))
    assert.deepStrictEqual(report.skills.missing, [])
    assert.strictEqual(report.mcpServers.status, 'ok')
    assert.ok(report.mcpServers.reachable.includes('ns-test-mcp'))
    assert.deepStrictEqual(report.mcpServers.unreachable, [])
  })

  it('keeps a disabled native Codex plugin on the normal tracking path', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(join(tmpDir, '.codex', 'config.toml'), [
      '[plugins."nsolid-plugin@nodesource"]',
      'enabled = false',
      '',
    ].join('\n'))

    const report = await doctor('codex', bundlePath)

    assert.strictEqual(report.plugin.status, 'ok')
    assert.strictEqual(report.plugin.installed, true)
    assert.strictEqual(report.plugin.enabled, false)
    assert.strictEqual(report.skills.status, 'missing')
    assert.strictEqual(report.mcpServers.status, 'unreachable')
  })

  it('does not treat a Codex marketplace clone as a plugin install', async () => {
    // A marketplace clone without [plugins.*] entry should not count as installed.
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    mkdirSync(join(tmpDir, '.codex', '.tmp', 'marketplaces', 'nodesource'), { recursive: true })
    writeFileSync(join(tmpDir, '.codex', '.tmp', 'marketplaces', 'nodesource', 'bundle.json'), '{}')

    const report = await doctor('codex', bundlePath)

    assert.strictEqual(report.plugin.status, 'missing')
    assert.strictEqual(report.plugin.installed, false)
  })

  it('detects a native Claude plugin from installed_plugins.json', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    mkdirSync(join(tmpDir, '.claude', 'plugins'), { recursive: true })
    writeFileSync(join(tmpDir, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: [{ id: 'nsolid-plugin@nodesource', enabled: true }],
    }))

    const report = await doctor('claude', bundlePath)

    assert.strictEqual(report.plugin.status, 'ok')
    assert.strictEqual(report.plugin.installed, true)
    assert.strictEqual(report.skills.status, 'ok')
    assert.strictEqual(report.mcpServers.status, 'ok')
  })

  it('detects a native Antigravity plugin from the staged plugins dir', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    mkdirSync(join(tmpDir, '.gemini', 'config', 'plugins', 'nsolid-plugin'), { recursive: true })

    const report = await doctor('antigravity', bundlePath)

    assert.strictEqual(report.plugin.status, 'ok')
    assert.strictEqual(report.plugin.installed, true)
    assert.strictEqual(report.skills.status, 'ok')
    assert.strictEqual(report.mcpServers.status, 'ok')
  })

  it('reports plugin missing for a plugin-owned harness with no native install', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('codex', bundlePath)

    // Plugin line is informational: missing here, but health is driven by the
    // other checks (creds/skills/mcp), not by this line alone.
    assert.strictEqual(report.plugin.status, 'missing')
    assert.strictEqual(report.plugin.installed, false)
  })

  it('marks plugin status as n/a for a non-native harness', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    const report = await doctor('opencode', bundlePath)

    assert.strictEqual(report.plugin.status, 'n/a')
  })

  it('reports a fully healthy report when a native plugin is installed and creds are valid', async () => {
    const { doctor } = await import('../../src/index.js')
    const { getAuthFilePath, getAgentsDir } = await import('../../src/utils/path.js')
    const { ensureDir } = await import('../../src/utils/fs.js')
    ensureDir(getAgentsDir())
    const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    writeFileSync(getAuthFilePath(), JSON.stringify({
      serviceToken: 'valid-token',
      organizationId: 'valid-org',
      saasToken: 'valid-saas',
      consoleUrl: 'https://console.nodesource.com',
      mcpUrl: 'https://mcp.nodesource.com',
      expiresAt: futureDate,
    }))
    seedMcpRemoteRuntime()

    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(join(tmpDir, '.codex', 'config.toml'), [
      '[plugins."nsolid-plugin@nodesource"]',
      'enabled = true',
      '',
    ].join('\n'))

    const report = await doctor('codex', bundlePath)

    assert.strictEqual(report.healthy, true)
    assert.strictEqual(report.credentials.status, 'ok')
    assert.strictEqual(report.plugin.status, 'ok')
    assert.strictEqual(report.skills.status, 'ok')
    assert.strictEqual(report.mcpServers.status, 'ok')
    assert.strictEqual(report.bridge?.status, 'ready')
    assert.strictEqual(report.bridge?.required, true)
    assert.deepStrictEqual(report.errors, [])
  })

  it('reports unhealthy for a wrapper-owned harness when the runtime is missing', async () => {
    const { doctor } = await import('../../src/index.js')
    const { getAuthFilePath, getAgentsDir } = await import('../../src/utils/path.js')
    const { ensureDir } = await import('../../src/utils/fs.js')
    ensureDir(getAgentsDir())
    const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
    writeFileSync(getAuthFilePath(), JSON.stringify({
      serviceToken: 'valid-token',
      organizationId: 'valid-org',
      saasToken: 'valid-saas',
      consoleUrl: 'https://console.nodesource.com',
      mcpUrl: 'https://mcp.nodesource.com',
      expiresAt: futureDate,
    }))

    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    // Native Codex plugin installed: MCPs are served through the wrapper.
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(join(tmpDir, '.codex', 'config.toml'), [
      '[plugins."nsolid-plugin@nodesource"]',
      'enabled = true',
      '',
    ].join('\n'))

    const report = await doctor('codex', bundlePath)

    assert.strictEqual(report.healthy, false, 'wrapper-owned harness with missing runtime is never healthy')
    assert.strictEqual(report.bridge?.status, 'missing')
    assert.strictEqual(report.bridge?.required, true)
    assert.ok(
      report.errors.some((e) => e.includes('MCP bridge runtime is missing') && e.includes('nsolid-plugin setup --harness codex')),
      `errors should carry the repair hint, got: ${JSON.stringify(report.errors)}`
    )
  })

  it('treats the bridge as informational for non-wrapper transports', async () => {
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    // No runtime anywhere; OpenCode uses native HTTP MCP config.

    const report = await doctor('opencode', bundlePath)

    assert.strictEqual(report.bridge?.required, false)
    assert.ok(!report.errors.some((e) => e.includes('MCP bridge runtime')))

    // Pi with its native package installed is still not wrapper-owned.
    const packageRoot = join(tmpDir, 'pi-package')
    mkdirSync(join(packageRoot, 'skills', 'ns-test-skill'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
      name: 'nsolid-pi-plugin',
      pi: { skills: ['./skills'] },
    }))
    writeFileSync(join(packageRoot, 'skills', 'ns-test-skill', 'SKILL.md'), '# ns-test-skill')
    mkdirSync(join(tmpDir, '.pi', 'agent'), { recursive: true })
    writeFileSync(join(tmpDir, '.pi', 'agent', 'settings.json'), JSON.stringify({
      packages: [packageRoot],
    }))

    const piReport = await doctor('pi', bundlePath)
    assert.strictEqual(piReport.plugin.status, 'ok')
    assert.strictEqual(piReport.bridge?.required, false)
    assert.ok(!piReport.errors.some((e) => e.includes('MCP bridge runtime')))
  })

  it('bridge stays informational for claude/codex/antigravity without the native plugin', async () => {
    // Direct (fallback) installs of the wrapper-owned harnesses use native
    // HTTP MCP config: no native plugin detected means the bridge is not
    // required — even when the runtime is missing.
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)

    for (const harness of ['claude', 'codex', 'antigravity'] as const) {
      const report = await doctor(harness, bundlePath)
      assert.strictEqual(report.bridge?.required, false, `${harness}: not wrapper-owned without the native plugin`)
      assert.strictEqual(report.bridge?.status, 'missing')
      assert.ok(
        !report.errors.some((e) => e.includes('MCP bridge runtime')),
        `${harness}: a missing bridge never breaks a direct install`
      )
    }
  })

  it('a ready bridge never claims remote MCP reachability', async () => {
    // Local bridge readiness and remote endpoint health are distinct axes:
    // with a ready runtime but no tracked MCP activity, the report must show
    // a ready bridge AND unreachable servers — never one proving the other.
    const { doctor } = await import('../../src/index.js')
    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    seedMcpRemoteRuntime()

    const report = await doctor('opencode', bundlePath)

    assert.strictEqual(report.bridge?.status, 'ready')
    assert.strictEqual(report.bridge?.required, false)
    assert.strictEqual(report.mcpServers.status, 'unreachable')
    assert.deepStrictEqual(report.mcpServers.reachable, [])
    assert.ok(!report.errors.some((e) => e.includes('MCP bridge runtime')))
  })

  it('a ready bridge never makes an otherwise unhealthy report healthy', async () => {
    const { doctor } = await import('../../src/index.js')
    const { getAuthFilePath, getAgentsDir } = await import('../../src/utils/path.js')
    const { ensureDir } = await import('../../src/utils/fs.js')
    ensureDir(getAgentsDir())
    writeFileSync(getAuthFilePath(), JSON.stringify({
      serviceToken: 'valid-token',
      organizationId: 'valid-org',
      saasToken: 'valid-saas',
      consoleUrl: 'https://console.nodesource.com',
      mcpUrl: 'https://mcp.nodesource.com',
      expiresAt: '2020-01-01T00:00:00.000Z', // expired
    }))
    seedMcpRemoteRuntime()

    const bundle = createBundle()
    const bundlePath = writeBundle(bundle)
    mkdirSync(join(tmpDir, '.codex'), { recursive: true })
    writeFileSync(join(tmpDir, '.codex', 'config.toml'), [
      '[plugins."nsolid-plugin@nodesource"]',
      'enabled = true',
      '',
    ].join('\n'))

    const report = await doctor('codex', bundlePath)

    assert.strictEqual(report.bridge?.status, 'ready')
    assert.strictEqual(report.bridge?.required, true)
    assert.strictEqual(report.credentials.status, 'expired')
    assert.strictEqual(report.healthy, false, 'bridge readiness cannot mask expired credentials')
  })

  it('reports errors when bundle path is invalid', async () => {
    const { doctor } = await import('../../src/index.js')

    const report = await doctor('claude', join(tmpDir, 'nonexistent', 'bundle.json'))

    assert.ok(report.errors.length > 0)
    assert.strictEqual(report.skills.status, 'unknown')
    assert.strictEqual(report.mcpServers.status, 'unknown')
  })
})

// An organization created in N|Solid Console 7 has no Console 6 console, so the
// NodeSource sign-in gives no nsolid-console endpoint (#108). The nsolid server
// signs in by itself and needs no NodeSource login at all (#83).
describe('an organization with no Console 6 console, and N|Solid without a NodeSource login', () => {
  const NSOLID_ENV = ['NSOLID_MCP_URL', 'NSOLID_API_TOKEN', 'NSOLID_MCP_AUTH', 'NSOLID_AUTH_FILE']
  const savedEnv: Record<string, string | undefined> = {}
  beforeEach(() => {
    resetRuntimeControl()
    for (const name of NSOLID_ENV) {
      savedEnv[name] = process.env[name]
      delete process.env[name]
    }
  })
  afterEach(() => {
    for (const name of NSOLID_ENV) {
      if (savedEnv[name] === undefined) delete process.env[name]
      else process.env[name] = savedEnv[name]
    }
  })

  /* eslint-disable no-template-curly-in-string -- the bundle's own placeholders */
  const SERVERS: BundleDescriptor['mcpServers'] = [
    { name: 'nsolid-console', url: '${MCP_URL}', headers: { 'X-Nsolid-Service-Token': '${AUTH_TOKEN}' } },
    { name: 'ncm', url: 'https://ncm.example.test/mcp', headers: { 'X-Nsolid-Service-Token': '${AUTH_TOKEN}' } },
    { name: 'nsolid', url: '${NSOLID_MCP_URL}', headers: { Authorization: 'Bearer ${NSOLID_API_TOKEN}' }, credentials: 'nsolid' },
  ]
  /* eslint-enable no-template-curly-in-string */

  async function bundleWithAuth (): Promise<string> {
    return writeBundle(createBundle({
      auth: { type: 'oauth', provider: 'nodesource', accountsUrl: 'https://accounts.nodesource.com', callbackPort: await getFreePort(8400, 8500) },
      mcpServers: SERVERS,
    }))
  }

  /** What a sign-in by a Console 7 organization stores: no console MCP URL. */
  function seedConsole7Credentials (): void {
    mkdirSync(join(tmpDir, '.agents'), { recursive: true })
    writeFileSync(join(tmpDir, '.agents', '.nodesource-auth.json'), JSON.stringify({
      serviceToken: 'test-token',
      organizationId: 'org-7',
      saasToken: 'test-saas',
      consoleUrl: 'https://console.example.com',
      expiresAt: '2099-01-01T00:00:00.000Z',
      permissions: [],
    }))
  }

  function writeNsolidSettings (): void {
    mkdirSync(join(tmpDir, '.agents'), { recursive: true })
    writeFileSync(join(tmpDir, '.agents', '.nsolid-auth.json'), JSON.stringify({ mcpUrl: 'https://nsolid.example.test/mcp', mcpAuth: 'oauth' }))
  }

  async function claudeServers (): Promise<Record<string, { url?: string }>> {
    const { readJsonFile } = await import('../../src/utils/config.js')
    const config = readJsonFile<{ mcpServers?: Record<string, { url?: string }> }>(join(tmpDir, '.claude.json'))
    return config?.mcpServers ?? {}
  }

  const NO_NETWORK = (async () => { throw new Error('no network in this test') }) as unknown as typeof fetch

  it('install leaves out the Console 6 server and configures the others', async () => {
    const { install } = await import('../../src/index.js')
    seedConsole7Credentials()
    writeNsolidSettings()

    const result = await install({ harness: 'claude', bundlePath: await bundleWithAuth(), skillsSource: createSkillSource('ns-test-skill') })

    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.deepStrictEqual(result.mcpServersConfigured, ['ncm', 'nsolid'])
    const servers = await claudeServers()
    assert.strictEqual(servers['nsolid-console'], undefined)
    assert.strictEqual(servers.ncm?.url, 'https://ncm.example.test/mcp')
  })

  it('install configures the N|Solid server without a NodeSource login, which only the others need', async () => {
    const { install } = await import('../../src/index.js')
    writeNsolidSettings()
    const steps: string[] = []
    const progress: ProgressReporter = { header: () => {}, step: (label, detail) => { steps.push(`${label}: ${detail ?? ''}`) }, done: () => {}, warn: () => {} }

    const result = await install({ harness: 'claude', bundlePath: await bundleWithAuth(), skillsSource: createSkillSource('ns-test-skill'), progress })

    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.strictEqual(result.hadToAuthenticate, true)
    assert.deepStrictEqual(result.mcpServersConfigured, ['nsolid'])
    assert.deepStrictEqual(Object.keys(await claudeServers()), ['nsolid'])
    assert.ok(
      steps.includes('MCP servers: skipped nsolid-console, ncm — they need the NodeSource sign-in: run nsolid-plugin setup --harness claude'),
      steps.join('\n')
    )
  })

  it('setup with skipLogin prepares the MCP bridge runtime and never signs in', async () => {
    const { setup, loadCredentials } = await import('../../src/index.js')
    globalThis.fetch = NO_NETWORK

    const result = await setup({ harness: 'claude', bundlePath: await bundleWithAuth(), skillsSource: createSkillSource('ns-test-skill'), progress: SILENT_PROGRESS, browserLauncher: captureBrowserLauncher, skipLogin: true })

    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.strictEqual(result.authSucceeded, false)
    assert.deepStrictEqual(browserLaunches, [])
    assert.strictEqual(loadCredentials(), null)
    assert.ok(existsSync(join(mcpRuntimeRoot(), 'node_modules', 'mcp-remote', 'dist', 'proxy.js')), 'the runtime is provisioned')
  })

  it('setup with skipLogin for OpenCode configures only the N|Solid server', async () => {
    const { setup } = await import('../../src/index.js')
    globalThis.fetch = NO_NETWORK
    writeNsolidSettings()

    const result = await setup({ harness: 'opencode', bundlePath: await bundleWithAuth(), skillsSource: createSkillSource('ns-test-skill'), progress: SILENT_PROGRESS, harnessSpecificSkills: true, browserLauncher: captureBrowserLauncher, skipLogin: true })

    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.deepStrictEqual(result.mcpServersConfigured, ['nsolid'])
    assert.deepStrictEqual(browserLaunches, [])
  })

  it('setup signs in an organization with no Console 6 console and configures the other servers', { timeout: 10000 }, async () => {
    const { setup, loadCredentials } = await import('../../src/index.js')
    globalThis.fetch = OK_FETCH
    writeNsolidSettings()

    const promise = setup({ harness: 'opencode', bundlePath: await bundleWithAuth(), skillsSource: createSkillSource('ns-test-skill'), progress: SILENT_PROGRESS, harnessSpecificSkills: true, notify: captureAuthNotice, browserLauncher: captureBrowserLauncher })
    const { state, port } = await pollForState()
    await sendCallback(port, state, { consoleId: 'org-7', url: 'https://console.example.com' })
    const result = await promise

    assert.strictEqual(result.success, true, result.errors.join('\n'))
    assert.strictEqual(result.authSucceeded, true)
    assert.deepStrictEqual(result.mcpServersConfigured, ['ncm', 'nsolid'])
    assert.strictEqual(loadCredentials()?.organizationId, 'org-7')
  })
})
