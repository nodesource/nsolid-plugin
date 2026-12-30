import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const coreRoot = join(import.meta.dirname, '..', '..')
const cliEntry = join(coreRoot, 'src', 'cli.ts')
const tsx = import.meta.resolve('tsx/esm')
const current = JSON.parse(readFileSync(join(coreRoot, 'package.json'), 'utf8')).version as string

let root: string
let home: string
let cwd: string
let fetchLog: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nsolid-cli-update-'))
  home = join(root, 'home')
  cwd = join(root, 'cwd')
  fetchLog = join(root, 'fetch.log')
  mkdirSync(home)
  mkdirSync(cwd)
  // Unrelated manifests in the working directory must not affect the version.
  writeFileSync(join(cwd, 'package.json'), '{"name":"nsolid-plugin","version":"9.9.9"}')
  writeFileSync(join(cwd, 'bundle.json'), '{"name":"nsolid-plugin","version":"9.9.9"}')
  writeFileSync(join(root, 'stub-fetch.mjs'), `
    import { appendFileSync } from 'node:fs'
    globalThis.fetch = async (url) => {
      appendFileSync(${JSON.stringify(fetchLog)}, url + '\\n')
      if (String(url) !== 'https://registry.npmjs.org/nsolid-plugin/latest') throw new Error('Unexpected fetch: ' + url)
      return Response.json({ name: 'nsolid-plugin', version: process.env.STUB_LATEST })
    }
  `)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function run (args: string[], latest = '99.0.0') {
  return spawnSync(process.execPath, [
    '--import', tsx, '--import', pathToFileURL(join(root, 'stub-fetch.mjs')).href, cliEntry, ...args,
  ], {
    cwd,
    // Built from scratch so no credentials, npm settings or NODE_OPTIONS are inherited.
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      // tsx writes its cache to the temp directory; keep it out of home, which must stay empty.
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      // Windows needs SystemRoot to start processes.
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
      STUB_LATEST: latest,
    },
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function assertHomeUntouched (): void {
  assert.deepEqual(readdirSync(home), [])
}

describe('nsolid-plugin update --check', () => {
  it('prints only the JSON result, for the running package, and exits 0', () => {
    const result = run(['update', '--check', '--json'])
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { currentVersion: current, latestVersion: '99.0.0', updateAvailable: true })
    assert.equal(readFileSync(fetchLog, 'utf8'), 'https://registry.npmjs.org/nsolid-plugin/latest\n')
    assertHomeUntouched()
  })

  it('prints text without --json', () => {
    const result = run(['update', '--check'], current)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, `nsolid-plugin ${current} is up to date.\n`)
    assertHomeUntouched()
  })

  it('reports a failed check on stderr with a nonzero exit', () => {
    const result = run(['update', '--check', '--json'], 'not-a-version')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /does not describe a valid nsolid-plugin version/)
  })

  const usageErrors: Array<[string[], RegExp]> = [
    [['update'], /update requires --check/],
    [['update', '--json'], /update requires --check/],
    [['update', '--check', '--bundle', 'bundle.json'], /does not support: --bundle/],
    [['update', '--check', '--harness', 'opencode', '--yes'], /does not support: --harness, --yes/],
    [['update', '--check', 'opencode'], /does not support: opencode/],
    [['update', '--check', '--unknown'], /Unknown option '--unknown'/],
    ...['setup', 'install', 'uninstall', 'logout', 'switch-org', 'doctor', 'restore'].map((command): [string[], RegExp] =>
      [[command, '--harness', 'opencode', '--yes', '--check'], /--check is only supported by the update command/]),
  ]
  for (const [args, message] of usageErrors) {
    it(`rejects "${args.join(' ')}" without network access or changes`, () => {
      const result = run(args)
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, message)
      assert.equal(existsSync(fetchLog), false)
      assertHomeUntouched()
    })
  }
})
