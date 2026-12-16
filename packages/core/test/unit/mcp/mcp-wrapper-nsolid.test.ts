import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// @ts-expect-error The repository's JavaScript generator intentionally has no TypeScript declarations.
import { generateMcpWrapper, MCP_REMOTE_VERSION } from '../../../../../scripts/plugin-generators.mjs'
import { readNsolidSettings, NsolidSettingsError } from '../../../src/auth/nsolid-settings.js'

const temporaryPaths: string[] = []

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) rmSync(temporaryPath, { recursive: true, force: true })
})

interface Fixture {
  directory: string
  home: string
  output: string
  wrapperPath: string
}

/** A home with an mcp-remote runtime whose proxy records its arguments, and no NodeSource credentials. */
function createFixture (): Fixture {
  const directory = mkdtempSync(join(tmpdir(), 'nsolid-server-wrapper-'))
  temporaryPaths.push(directory)
  const home = join(directory, 'home')
  const runtime = join(home, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', MCP_REMOTE_VERSION, 'node_modules', 'mcp-remote')
  mkdirSync(join(runtime, 'dist'), { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'mcp-remote', version: MCP_REMOTE_VERSION }))
  writeFileSync(join(runtime, 'dist', 'proxy.js'), "const { writeFileSync } = require('node:fs')\nwriteFileSync(process.env.NSOLID_TEST_OUTPUT, JSON.stringify(process.argv.slice(2)))\n")
  const wrapperPath = join(directory, 'mcp-wrapper.mjs')
  writeFileSync(wrapperPath, generateMcpWrapper())
  return { directory, home, output: join(directory, 'captured'), wrapperPath }
}

function runNsolid (fixture: Fixture, env: Record<string, string> = {}) {
  const base: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    NSOLID_TEST_OUTPUT: fixture.output,
  }
  delete base.NSOLID_MCP_RUNTIME_DEV_FALLBACK
  delete base.NSOLID_MCP_URL
  delete base.NSOLID_API_TOKEN
  delete base.NSOLID_MCP_AUTH
  return spawnSync(process.execPath, [fixture.wrapperPath, 'nsolid', 'claude'], {
    cwd: fixture.directory,
    env: { ...base, ...env },
    encoding: 'utf8',
    timeout: 15000,
  })
}

const proxyArgs = (fixture: Fixture) => JSON.parse(readFileSync(fixture.output, 'utf8')) as string[]

describe('nsolid MCP server through the wrapper', () => {
  it('bridges with nsolid settings from the environment, without NodeSource credentials', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_API_TOKEN: 'sk_test' })
    assert.strictEqual(result.status, 0, result.stderr)
    assert.deepEqual(proxyArgs(fixture).slice(0, 3), ['https://nsolid.example.test/mcp', '--header', 'Authorization:Bearer sk_test'])
  })

  it('reads them from ~/.agents/.nsolid-auth.json, the environment winning', () => {
    const fixture = createFixture()
    writeFileSync(join(fixture.home, '.agents', '.nsolid-auth.json'), JSON.stringify({
      mcpUrl: 'https://file.example.test/mcp',
      token: 'from-file',
    }))
    assert.strictEqual(runNsolid(fixture).status, 0)
    assert.deepEqual(proxyArgs(fixture).slice(0, 3), ['https://file.example.test/mcp', '--header', 'Authorization:Bearer from-file'])
    assert.strictEqual(runNsolid(fixture, { NSOLID_API_TOKEN: 'from-env' }).status, 0)
    assert.strictEqual(proxyArgs(fixture)[2], 'Authorization:Bearer from-env')
  })

  it('names a setup without the NodeSource sign-in when the runtime is missing, which is all nsolid needs', () => {
    const fixture = createFixture()
    rmSync(join(fixture.home, '.agents', 'nsolid-plugin'), { recursive: true, force: true })
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_MCP_AUTH: 'oauth' })
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /MCP bridge runtime is not ready\. Run: npx -y nsolid-plugin@\S+ setup --harness claude --skip-login/)
  })

  it('says how to configure the N|Solid server when nothing is set', () => {
    const result = runNsolid(createFixture())
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /N\|Solid is not configured: set NSOLID_MCP_URL and either NSOLID_MCP_AUTH=oauth .* or NSOLID_API_TOKEN/)
  })

  it('leaves sign-in to OAuth without a token: no Authorization header', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp' })
    assert.strictEqual(result.status, 0, result.stderr)
    const args = proxyArgs(fixture)
    assert.strictEqual(args[0], 'https://nsolid.example.test/mcp')
    assert.ok(!args.includes('--header'), args.join(' '))
  })

  // The hosted Console allows no self-registration: under OAuth, mcp-remote
  // signs in with the plugin's Client ID Metadata Document, which NodeSource
  // serves at that URL (#110).
  const PLUGIN_CLIENT_INFO = ['--static-oauth-client-info', JSON.stringify({ client_id: 'https://console.nodesource.com/oauth/nsolid-plugin.json' })]
  const indexOfSequence = (args: string[], sequence: string[]) =>
    args.findIndex((_, i) => sequence.every((value, j) => args[i + j] === value))

  it('signs in under OAuth as the N|Solid plugin, with its Client ID Metadata Document', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_API_TOKEN: 'synthetic-token', NSOLID_MCP_AUTH: 'oauth' })
    assert.strictEqual(result.status, 0, result.stderr)
    const args = proxyArgs(fixture)
    assert.strictEqual(args[0], 'https://nsolid.example.test/mcp')
    assert.ok(indexOfSequence(args, PLUGIN_CLIENT_INFO) > 0, args.join(' '))
  })

  it('sends no client id with an API token: the server takes the token, not a sign-in', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_API_TOKEN: 'synthetic-token' })
    assert.strictEqual(result.status, 0, result.stderr)
    assert.ok(!proxyArgs(fixture).includes('--static-oauth-client-info'))
  })

  it('sends the token over plain http only to this machine', () => {
    const fixture = createFixture()
    const remote = runNsolid(fixture, { NSOLID_MCP_URL: 'http://nsolid.example.test/mcp', NSOLID_API_TOKEN: 't' })
    assert.notStrictEqual(remote.status, 0)
    assert.match(remote.stderr, /must use https/)
    const local = runNsolid(fixture, { NSOLID_MCP_URL: 'http://localhost:47091/mcp', NSOLID_API_TOKEN: 't' })
    assert.strictEqual(local.status, 0, local.stderr)
    assert.strictEqual(proxyArgs(fixture)[0], 'http://localhost:47091/mcp')
  })

  const writeSettings = (fixture: Fixture, settings: unknown) =>
    writeFileSync(join(fixture.home, '.agents', '.nsolid-auth.json'), JSON.stringify(settings))

  it('"mcpAuth": "oauth" sends no token although the file keeps one for the skills', () => {
    const fixture = createFixture()
    writeSettings(fixture, { mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    const result = runNsolid(fixture)
    assert.strictEqual(result.status, 0, result.stderr)
    const args = proxyArgs(fixture)
    assert.strictEqual(args[0], 'https://nsolid.example.test/mcp')
    assert.ok(!args.includes('--header'), args.join(' '))
    assert.ok(!args.join(' ').includes('synthetic-token'))
  })

  it('NSOLID_MCP_AUTH wins over "mcpAuth" and is case-insensitive', () => {
    const fixture = createFixture()
    writeSettings(fixture, { mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'token' })
    assert.strictEqual(runNsolid(fixture, { NSOLID_MCP_AUTH: ' OAUTH ' }).status, 0)
    assert.ok(!proxyArgs(fixture).includes('--header'))
    writeSettings(fixture, { mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    assert.strictEqual(runNsolid(fixture, { NSOLID_MCP_AUTH: 'token' }).status, 0)
    assert.deepEqual(proxyArgs(fixture).slice(1, 3), ['--header', 'Authorization:Bearer synthetic-token'])
    // An empty variable counts as unset: the file decides.
    assert.strictEqual(runNsolid(fixture, { NSOLID_MCP_AUTH: '' }).status, 0)
    assert.ok(!proxyArgs(fixture).includes('--header'))
  })

  it('NSOLID_MCP_AUTH=oauth drops a token from the environment too', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_API_TOKEN: 'synthetic-token', NSOLID_MCP_AUTH: 'oauth' })
    assert.strictEqual(result.status, 0, result.stderr)
    assert.ok(!proxyArgs(fixture).includes('--header'))
  })

  it('fails closed on an invalid mode, without echoing it', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_API_TOKEN: 'synthetic-token', NSOLID_MCP_AUTH: 'synthetic-secret-looking-value' })
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /NSOLID_MCP_AUTH must be "oauth" or "token"/)
    assert.ok(!result.stderr.includes('synthetic-secret-looking-value'))
    assert.ok(!result.stderr.includes('synthetic-token'))
    assert.ok(!existsSync(fixture.output), 'mcp-remote never starts')

    writeSettings(fixture, { mcpUrl: 'https://nsolid.example.test/mcp', token: 'synthetic-token', mcpAuth: ['token'] })
    const fromFile = runNsolid(fixture)
    assert.notStrictEqual(fromFile.status, 0)
    assert.match(fromFile.stderr, /"mcpAuth" must be "oauth" or "token"/)
    assert.ok(!existsSync(fixture.output))
  })

  it('"token" mode without a token fails instead of falling back to OAuth', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp', NSOLID_MCP_AUTH: 'token' })
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /NSOLID_MCP_AUTH is "token" but no N\|Solid API token is set/)
    assert.ok(!existsSync(fixture.output))
  })

  it('rejects settings that are not a JSON object', () => {
    const fixture = createFixture()
    writeSettings(fixture, ['https://nsolid.example.test/mcp'])
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp' })
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /must be a JSON object/)
  })
})

describe('readNsolidSettings', () => {
  // Every case reads an isolated settings path: never the real home's file.
  const settingsFile = (content?: unknown): string => {
    const directory = mkdtempSync(join(tmpdir(), 'nsolid-settings-'))
    temporaryPaths.push(directory)
    const file = join(directory, '.nsolid-auth.json')
    if (content !== undefined) writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    return file
  }

  it('needs the MCP URL; the token is for servers that take one', () => {
    const none = settingsFile()
    assert.deepEqual(readNsolidSettings({ NSOLID_MCP_URL: 'https://s.test/mcp', NSOLID_API_TOKEN: 'x' }, none), {
      mcpUrl: 'https://s.test/mcp',
      token: 'x',
      mcpAuth: 'token',
    })
    // A server in OAuth mode: the URL alone.
    assert.deepEqual(readNsolidSettings({ NSOLID_MCP_URL: 'https://s.test/mcp' }, none), { mcpUrl: 'https://s.test/mcp', token: undefined, mcpAuth: 'oauth' })
    assert.strictEqual(readNsolidSettings({}, none), null)
  })

  it('keeps the token for the skills when MCP uses OAuth', () => {
    const file = settingsFile({ mcpUrl: 'https://s.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
    assert.deepEqual(readNsolidSettings({}, file), { mcpUrl: 'https://s.test/mcp', token: 'synthetic-token', mcpAuth: 'oauth' })
  })

  it('takes NSOLID_MCP_AUTH over "mcpAuth"; only an empty variable is unset', () => {
    const file = settingsFile({ mcpUrl: 'https://s.test/mcp', token: 't', mcpAuth: 'oauth' })
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: 'Token' }, file)?.mcpAuth, 'token')
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: '' }, file)?.mcpAuth, 'oauth')
    // Whitespace is a value, and not a valid one.
    assert.throws(() => readNsolidSettings({ NSOLID_MCP_AUTH: '  ' }, file), /NSOLID_MCP_AUTH must be/)
  })

  it('throws, without the value, on an invalid or unusable mode', () => {
    const file = settingsFile({ mcpUrl: 'https://s.test/mcp', mcpAuth: 42 })
    assert.throws(() => readNsolidSettings({}, file), (err: unknown) => err instanceof NsolidSettingsError && /"mcpAuth" must be/.test(err.message))
    assert.throws(() => readNsolidSettings({ NSOLID_MCP_AUTH: 'bearer-synthetic', NSOLID_MCP_URL: 'https://s.test/mcp' }, settingsFile()),
      (err: unknown) => err instanceof NsolidSettingsError && !err.message.includes('bearer-synthetic'))
    assert.throws(() => readNsolidSettings({ NSOLID_MCP_AUTH: 'token', NSOLID_MCP_URL: 'https://s.test/mcp' }, settingsFile()), /no N\|Solid API token/)
  })

  it('an explicit "mcpAuth" of null or "" fails closed; only an absent one falls back', () => {
    for (const mcpAuth of [null, '', '  ', false, 0, {}]) {
      const file = settingsFile({ mcpUrl: 'https://s.test/mcp', token: 'synthetic-token', mcpAuth })
      assert.throws(() => readNsolidSettings({}, file), /"mcpAuth" must be "oauth" or "token"/, JSON.stringify(mcpAuth))
    }
    const absent = settingsFile({ mcpUrl: 'https://s.test/mcp', token: 'synthetic-token' })
    assert.strictEqual(readNsolidSettings({}, absent)?.mcpAuth, 'token')
    // The environment still wins over an invalid file value.
    const nullFile = settingsFile({ mcpUrl: 'https://s.test/mcp', token: 'synthetic-token', mcpAuth: null })
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: 'oauth' }, nullFile)?.mcpAuth, 'oauth')
  })

  it('an invalid mode does not matter while N|Solid has no MCP URL', () => {
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: 'nope' }, settingsFile()), null)
  })

  it('rejects an unreadable or non-object file even when the environment sets everything, without quoting it', () => {
    const env = { NSOLID_MCP_URL: 'https://s.test/mcp', NSOLID_API_TOKEN: 't', NSOLID_MCP_AUTH: 'token' }
    const broken = settingsFile('{"token": "synthetic-secret-in-broken-json"')
    assert.throws(() => readNsolidSettings(env, broken),
      (err: unknown) => err instanceof NsolidSettingsError && /is not valid JSON/.test(err.message) && !err.message.includes('synthetic-secret'))
    for (const content of ['null', '[]', '"text"', '42']) {
      assert.throws(() => readNsolidSettings(env, settingsFile(content)), /must be a JSON object/, content)
    }
  })
})

// The wrapper (plugins) and readNsolidSettings (direct installs) implement the
// same rules twice; the same inputs must give the same outcome.
describe('wrapper and direct install agree on N|Solid settings', () => {
  type Outcome = { kind: 'error', message: string } | { kind: 'unconfigured' } | { kind: 'ok', authorization: string | null }
  const URL_ = 'https://nsolid.example.test/mcp'
  const cases: Array<{ name: string, env?: Record<string, string>, file?: string }> = [
    { name: 'nothing set' },
    { name: 'legacy with token', file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token' }) },
    { name: 'legacy without token', env: { NSOLID_MCP_URL: URL_ } },
    { name: 'file oauth with token', file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: 'oauth' }) },
    { name: 'file token', file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: 'TOKEN' }) },
    { name: 'env over file', env: { NSOLID_MCP_AUTH: 'oauth' }, file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: 'token' }) },
    { name: 'empty env falls to file', env: { NSOLID_MCP_AUTH: '' }, file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: 'oauth' }) },
    { name: 'whitespace env', env: { NSOLID_MCP_AUTH: ' ' }, file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token' }) },
    { name: 'file null', file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: null }) },
    { name: 'file empty', file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: '' }) },
    { name: 'file number', file: JSON.stringify({ mcpUrl: URL_, token: 'synthetic-token', mcpAuth: 1 }) },
    { name: 'token without token', env: { NSOLID_MCP_URL: URL_, NSOLID_MCP_AUTH: 'token' } },
    { name: 'broken JSON with env set', env: { NSOLID_MCP_URL: URL_, NSOLID_API_TOKEN: 't' }, file: '{"token": "synthetic-secret' },
    { name: 'array file with env set', env: { NSOLID_MCP_URL: URL_, NSOLID_API_TOKEN: 't' }, file: '[]' },
    { name: 'null file', file: 'null' },
  ]

  const viaCore = (fixture: Fixture, env: Record<string, string>): Outcome => {
    try {
      const settings = readNsolidSettings(env, join(fixture.home, '.agents', '.nsolid-auth.json'))
      if (!settings) return { kind: 'unconfigured' }
      return { kind: 'ok', authorization: settings.mcpAuth === 'token' ? `Bearer ${settings.token}` : null }
    } catch (err) {
      assert.ok(err instanceof NsolidSettingsError, String(err))
      return { kind: 'error', message: err.message }
    }
  }

  for (const testCase of cases) {
    it(testCase.name, () => {
      const fixture = createFixture()
      if (testCase.file !== undefined) writeFileSync(join(fixture.home, '.agents', '.nsolid-auth.json'), testCase.file)
      const env = testCase.env ?? {}
      const core = viaCore(fixture, env)
      const result = runNsolid(fixture, env)
      if (core.kind === 'ok') {
        assert.strictEqual(result.status, 0, result.stderr)
        const args = proxyArgs(fixture)
        const header = args[args.indexOf('--header') + 1]
        assert.strictEqual(args.includes('--header') ? header : null, core.authorization === null ? null : `Authorization:${core.authorization}`)
      } else {
        assert.notStrictEqual(result.status, 0)
        assert.ok(!existsSync(fixture.output), 'mcp-remote never starts')
        if (core.kind === 'unconfigured') assert.match(result.stderr, /N\|Solid is not configured/)
        else assert.ok(result.stderr.includes(core.message), `${result.stderr} should include ${core.message}`)
        assert.ok(!result.stderr.includes('synthetic-secret') && !result.stderr.includes('synthetic-token'))
      }
    })
  }
})
