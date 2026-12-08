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

  it('says how to configure the N|Solid server when nothing is set', () => {
    const result = runNsolid(createFixture())
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /N\|Solid is not configured: set NSOLID_MCP_URL \(and NSOLID_API_TOKEN/)
  })

  it('leaves sign-in to OAuth without a token: no Authorization header', () => {
    const fixture = createFixture()
    const result = runNsolid(fixture, { NSOLID_MCP_URL: 'https://nsolid.example.test/mcp' })
    assert.strictEqual(result.status, 0, result.stderr)
    const args = proxyArgs(fixture)
    assert.strictEqual(args[0], 'https://nsolid.example.test/mcp')
    assert.ok(!args.includes('--header'), args.join(' '))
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

  it('takes NSOLID_MCP_AUTH over "mcpAuth"; an empty variable is unset', () => {
    const file = settingsFile({ mcpUrl: 'https://s.test/mcp', token: 't', mcpAuth: 'oauth' })
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: 'Token' }, file)?.mcpAuth, 'token')
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: '  ' }, file)?.mcpAuth, 'oauth')
  })

  it('throws, without the value, on an invalid or unusable mode', () => {
    const file = settingsFile({ mcpUrl: 'https://s.test/mcp', mcpAuth: 42 })
    assert.throws(() => readNsolidSettings({}, file), (err: unknown) => err instanceof NsolidSettingsError && /"mcpAuth" must be/.test(err.message))
    assert.throws(() => readNsolidSettings({ NSOLID_MCP_AUTH: 'bearer-synthetic', NSOLID_MCP_URL: 'https://s.test/mcp' }, settingsFile()),
      (err: unknown) => err instanceof NsolidSettingsError && !err.message.includes('bearer-synthetic'))
    assert.throws(() => readNsolidSettings({ NSOLID_MCP_AUTH: 'token', NSOLID_MCP_URL: 'https://s.test/mcp' }, settingsFile()), /no N\|Solid API token/)
  })

  it('an invalid mode does not matter while N|Solid has no MCP URL', () => {
    assert.strictEqual(readNsolidSettings({ NSOLID_MCP_AUTH: 'nope' }, settingsFile()), null)
  })

  it('treats unreadable or non-object settings as not configured', () => {
    assert.strictEqual(readNsolidSettings({}, settingsFile('{not json')), null)
    assert.strictEqual(readNsolidSettings({}, settingsFile('null')), null)
    assert.strictEqual(readNsolidSettings({}, settingsFile(['x'])), null)
  })
})
